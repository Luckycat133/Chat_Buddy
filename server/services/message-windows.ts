import { and, asc, desc, eq, getTableColumns, gt, gte, isNull, lt, lte, ne, or, sql, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { conversations, conversationMembers, messages } from '../../db/schema.js';
import { MessageWindowModeSchema, type MessageQuotePreview } from '../../shared/contracts/message.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { activeCharacterMember, groupMessageHistoryVisible, replyTarget, visibleReplyTarget } from './message-history.js';

export const MessageHistoryQuerySchema = z.object({
  // Preserve the legacy ascending inclusive cursor.
  cursor: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  window: MessageWindowModeSchema.optional(),
  anchor: z.string().regex(/^(0|[1-9]\d*)$/).transform(Number)
    .pipe(z.number().int().min(0).max(2147483647)).optional(),
  replyPreviews: z.literal('1').optional(),
  quoteId: z.guid().optional(),
}).superRefine((query, ctx) => {
  if (query.window && query.cursor !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['cursor'], message: 'A window cannot be combined with the legacy cursor' });
  }
  if (query.quoteId !== undefined && !query.replyPreviews) {
    ctx.addIssue({ code: 'custom', path: ['quoteId'], message: 'A selected quote requires replyPreviews=1' });
  }
  const needsAnchor = query.window !== undefined && query.window !== 'latest';
  if (needsAnchor !== (query.anchor !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['anchor'], message: 'An anchor is required only for older, newer and through windows' });
  }
});
type Query = z.infer<typeof MessageHistoryQuerySchema>;

function boundedQuoteText(message: { kind: SQLWrapper; content: SQLWrapper }) {
  // PostgreSQL left() counts characters, not UTF-16 halves or bytes.
  return sql<string | null>`CASE WHEN ${message.kind} = 'text' THEN left(${message.content}, 160) ELSE NULL END`;
}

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
      ...(query.replyPreviews ? {
        quoteSequence: replyTarget.sequence,
        quoteKind: replyTarget.kind,
        quoteText: boundedQuoteText(replyTarget),
      } : {}),
    }).from(conversations)
      .innerJoin(conversationMembers, eq(conversationMembers.conversationId, conversations.id))
      .innerJoin(messages, eq(messages.conversationId, conversations.id))
      .leftJoin(replyTarget, visibleReplyTarget())
      .where(and(visibleRows, boundary))
      .orderBy(ascending ? asc(messages.sequence) : desc(messages.sequence))
      .limit(query.limit + (query.window ? 1 : 0));

    // Read one extra visible row to determine the continuation in the
    // requested direction, not the sequence gap or the physical row count.
    const overflow = rows.length > query.limit;
    const pageRows = rows.slice(0, query.limit);
    if (!ascending) pageRows.reverse();

    // Do not inspect or return the extra navigation sentinel. Projection
    // of reply targets uses only the authorized joined row, never the raw
    // foreign key (which may refer to hidden history).
    const previews = new Map<string, MessageQuotePreview>();
    const items = pageRows.map(({ quoteSequence, quoteKind, quoteText, ...row }) => {
      if (query.replyPreviews && row.replyToMessageId !== null &&
        quoteSequence !== null && quoteSequence !== undefined && quoteKind != null) {
        previews.set(row.replyToMessageId, {
          id: row.replyToMessageId, sequence: quoteSequence,
          kind: quoteKind, preview: quoteText ?? null,
        });
      }
      return row;
    });
    let quoteTarget: MessageQuotePreview | null = null;
    if (query.quoteId !== undefined) {
      // A single explicitly selected draft target, scoped to this exact
      // active conversation and its current visible history. Unknown,
      // deleted, pre-admission and unrelated IDs all project to null.
      const [target] = await tx.select({
        id: messages.id, sequence: messages.sequence,
        kind: messages.kind, preview: boundedQuoteText(messages),
      }).from(conversations)
        .innerJoin(conversationMembers, eq(conversationMembers.conversationId, conversations.id))
        .innerJoin(messages, eq(messages.conversationId, conversations.id))
        .where(and(visibleRows, eq(messages.id, query.quoteId))).limit(1);
      quoteTarget = target ?? null;
    }
    const quoteMetadata = query.replyPreviews ? {
      replyPreviews: [...previews.values()],
      ...(query.quoteId !== undefined ? { quoteTarget } : {}),
    } : {};
    if (!query.window) return { items, ...quoteMetadata };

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
      ...quoteMetadata,
    };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
