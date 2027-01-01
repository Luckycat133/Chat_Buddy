import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { actors, conversations, conversationMembers, messages } from '../../db/schema.js';
import { MIRA_WELCOME_MESSAGE_KEY } from '../../shared/contracts/message.js';
import { groupMessageHistoryVisible } from './message-history.js';
import { loadOnboardingConversation } from './onboarding-contact.js';

const CursorSchema = z.object({
  version: z.literal(1),
  // PostgreSQL timestamps have microsecond precision. Serializing a JS Date
  // would truncate the key and skip or repeat chats that share milliseconds.
  activityAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    .refine(value => Number.isFinite(Date.parse(value))),
  id: z.guid(),
}).strict();
type Cursor = z.infer<typeof CursorSchema>;
const CatalogCursorSchema = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/)
  .transform((value, ctx) => {
    try {
      const bytes = Buffer.from(value, 'base64url');
      if (bytes.toString('base64url') !== value) throw new Error('Noncanonical cursor');
      return CursorSchema.parse(JSON.parse(bytes.toString('utf8')));
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid conversation catalog cursor' });
      return z.NEVER;
    }
  });

export const ConversationCatalogQuerySchema = z.object({
  catalog: z.literal('1'),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  cursor: CatalogCursorSchema.optional(),
  ids: z.never().optional(),
});
type Query = z.infer<typeof ConversationCatalogQuerySchema>;

function encodeCursor(row: { activityAt: string; id: string }): string {
  const cursor: Cursor = { version: 1, activityAt: row.activityAt, id: row.id };
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

/**
 * A bounded projection of the current active, visible chat catalog. A
 * laterally joined message is selected by authoritative conversation
 * sequence and the same admission predicate used by message history.
 * Hidden/invited/deleted conversations never contribute a preview or
 * cursor. The first contact and its existing welcome receipt are resolved
 * in the same read-only snapshot, outside the ordinary page limit.
 */
export function readConversationCatalog(db: Database, actorId: string, query: Query) {
  return db.transaction(async tx => {
    const retained = await loadOnboardingConversation(tx, actorId, true);
    const [actor] = await tx.select({ type: actors.type, status: actors.status }).from(actors)
      .where(eq(actors.id, actorId)).limit(1);

    const visible = and(eq(conversationMembers.actorId, actorId),
      eq(conversationMembers.status, 'active'), eq(conversations.status, 'active'),
      ne(conversations.type, 'hidden_ai_direct'));

    const latest = tx.select({
      sequence: messages.sequence,
      kind: messages.kind,
      status: messages.status,
      createdAt: messages.createdAt,
      // Never inline image data or structured attachment payloads into the
      // list. Only bounded text is needed for a preview.
      preview: sql<string | null>`CASE WHEN ${messages.kind} = 'text'
        THEN left(${messages.content}, 160) ELSE NULL END`.as('preview'),
    }).from(messages).where(and(
      eq(messages.conversationId, conversations.id),
      isNull(messages.deletedAt),
      groupMessageHistoryVisible(),
    )).orderBy(desc(messages.sequence)).limit(1).as('latest_message');

    const activity = sql`greatest(${conversations.createdAt}, coalesce(${latest.createdAt}, ${conversations.createdAt}))`;
    const base = () => tx.select({
      id: conversations.id,
      type: conversations.type,
      // Onboarding facts occupy a legacy storage field, not a display title.
      publicName: sql<string | null>`CASE WHEN ${conversations.publicName} LIKE 'onboarding:%'
        THEN NULL ELSE left(${conversations.publicName}, 120) END`,
      avatarAssetId: conversations.avatarAssetId,
      createdAt: conversations.createdAt,
      activityAt: sql<string>`to_char(${activity} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      memberStatus: conversationMembers.status,
      lastReadSequence: conversationMembers.lastReadSequence,
      latest: {
        sequence: latest.sequence,
        kind: latest.kind,
        status: latest.status,
        createdAt: latest.createdAt,
        preview: latest.preview,
      },
    }).from(conversationMembers)
      .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
      .leftJoinLateral(latest, sql`true`);

    const first = retained ? (await base().where(and(visible, eq(conversations.id, retained.id))).limit(1))[0] : undefined;
    const firstContact = first ? {
      ...first,
      welcomeUnread: (await tx.select({ id: messages.id }).from(messages).where(and(
        eq(messages.conversationId, first.id), eq(messages.clientIdempotencyKey, MIRA_WELCOME_MESSAGE_KEY),
        isNull(messages.deletedAt), gt(messages.sequence, first.lastReadSequence),
      )).limit(1)).length > 0,
    } : null;
    const onboarding = firstContact ? 'active' :
      retained || actor?.type !== 'human' || actor.status !== 'active' ? 'unavailable' : 'missing';

    const anchor = query.cursor;
    const rows = await base().where(and(
      visible,
      firstContact ? ne(conversations.id, firstContact.id) : undefined,
      anchor ? sql`(${activity}, ${conversations.id}) < (${anchor.activityAt}::timestamptz, ${anchor.id}::uuid)` : undefined,
    )).orderBy(desc(activity), desc(conversations.id)).limit(query.limit + 1);
    const items = rows.slice(0, query.limit);
    return {
      items,
      catalog: {
        firstContact,
        onboarding,
        nextCursor: rows.length > query.limit ? encodeCursor(items.at(-1)!) : null,
      },
    };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
