import { and, eq, isNull, lt, lte, ne, or, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { conversationMembers, conversations, messages } from '../../db/schema.js';

/** No implicit pre-admission group history, including unknown admission times. */
export function groupMessageHistoryVisible(createdAt: SQLWrapper = messages.createdAt) {
  return or(
    ne(conversations.type, 'group'),
    lte(conversationMembers.joinedAt, createdAt),
  );
}

// A reply may be visible even when its target is not. Join the target by
// primary key in the same snapshot, independently of the current page.
export const replyTarget = alias(messages, 'reply_target');
export function sameThreadReplyTarget() {
  return and(
    eq(replyTarget.id, messages.replyToMessageId),
    eq(replyTarget.conversationId, messages.conversationId),
    lt(replyTarget.sequence, messages.sequence),
    isNull(replyTarget.deletedAt),
  );
}

export function visibleReplyTarget() {
  return and(sameThreadReplyTarget(), groupMessageHistoryVisible(replyTarget.createdAt));
}

/** Hidden conversations require an active character, not just a membership row.
 * Correlates to the outer conversations query; does not expose hidden ids.
 */
export function activeCharacterMember(actorId: string) {
  return sql`EXISTS (
    SELECT 1 FROM conversation_members cm
    JOIN actors a ON a.id = cm.actor_id
    WHERE cm.conversation_id = ${conversations.id}
      AND cm.actor_id = ${actorId}::uuid
      AND cm.status = 'active'
      AND a.type = 'character'
      AND a.status = 'active'
  )`;
}
