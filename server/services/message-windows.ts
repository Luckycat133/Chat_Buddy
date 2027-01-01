import { and, asc, desc, eq, getTableColumns, gt, gte, isNull, lt, lte, ne, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { conversations, conversationMembers, messages } from '../../db/schema.js';
import { MessageWindowModeSchema } from '../../shared/contracts/message.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { activeCharacterMember, groupMessageHistoryVisible, replyTarget, visibleReplyTarget } from './message-history.js';

export const MessageHistoryQuerySchema = z.object({
  // Preserve the legacy ascending inclusive cursor.
  cursor: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  window: MessageWindowModeSchema.optional(),
  anchor: z.string().regex(/^(0|[1-9]\d*)$/).transform(Number)
    .pipe(z.number().int().min(0).max(2147483647)).optional(),
}).superRefine((query, ctx) => {
  if (query.window && query.cursor !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['cursor'], message: 'A window cannot be combined with the legacy cursor' });
  }
  const needsAnchor = query.window !== undefined && query.window !== 'latest';
  if (needsAnchor !== (query.anchor !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['anchor'], message: 'An anchor is required only for older, newer and through windows' });
  }
});
type Query = z.infer<typeof MessageHistoryQuerySchema>;

/**
 * The page, membership, admission boundary, redacted reply targets and both
 * navigation flags come from one read-only snapshot. No global sequence is
 * advertised: a hidden/deleted row never counts as an available page.
 */
export function readMessageHistory(db: Database, conversationId: string, actorId: string, query: Query) {
  return db.transaction(async tx => {
    const visibility = and(eq(conversations.id, conversationId),
      eq(conversations.status, 'active'), eq(conversationMembers.actorId, actorId),
      eq(conversationMembers.status, 'active'),
      or(ne(conversations.type, 'hidden_ai_direct'), activeCharacterMember(actorId)));
    const [member] = await tx.select({ id: conversations.id }).from(conversations)
      .innerJoin(conversationMembers, eq(conversationMembers.conversationId, conversations.id))
      .where(visibility).limit(1);
    if (!member) throw new ApiError(ApiErrorCodes.Forbidden, 'Conversation unavailable');

    const visibleRows = and(visibility, isNull(messages.deletedAt), groupMessageHistoryVisible());
    const anchor = query.anchor!;
    const ascending = !query.window || query.window === 'newer';
    const boundary = query.window === 'older' ? lt(messages.sequence, anchor) :
      query.window === 'newer' ? gt(messages.sequence, anchor) :
      query.window === 'through' ? lte(messages.sequence, anchor) :
      query.cursor === undefined ? undefined : gte(messages.sequence, query.cursor);

    const rows = await tx.select({
      ...getTableColumns(messages),
      replyToMessageId: replyTarget.id,
    }).from(conversations)
      .innerJoin(conversationMembers, eq(conversationMembers.conversationId, conversations.id))
      .innerJoin(messages, eq(messages.conversationId, conversations.id))
      .leftJoin(replyTarget, visibleReplyTarget())
      .where(and(visibleRows, boundary))
      .orderBy(ascending ? asc(messages.sequence) : desc(messages.sequence))
      .limit(query.limit + (query.window ? 1 : 0));

    if (!query.window) return { items: rows };

    // Read one extra visible row to determine the continuation in the
    // requested direction, not the sequence gap or the physical row count.
    const overflow = rows.length > query.limit;
    const items = rows.slice(0, query.limit);
    if (!ascending) items.reverse();

    const otherSide = query.window === 'older' ? gte(messages.sequence, anchor) :
      query.window === 'through' ? gt(messages.sequence, anchor) :
      query.window === 'newer' ? lte(messages.sequence, anchor) : undefined;
    const opposite = otherSide === undefined ? false : (await tx.select({ id: messages.id })
      .from(conversations)
      .innerJoin(conversationMembers, eq(conversationMembers.conversationId, conversations.id))
      .innerJoin(messages, eq(messages.conversationId, conversations.id))
      .where(and(visibleRows, otherSide)).limit(1)).length > 0;

    return {
      items,
      page: {
        window: query.window,
        ...(query.anchor !== undefined ? { anchor: query.anchor } : {}),
        hasOlder: ascending ? opposite : overflow,
        hasNewer: ascending ? overflow : opposite,
      },
    };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
