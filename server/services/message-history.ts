import { and, eq, isNull, lt, ne, or, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { conversationMembers, conversations, messages, worldEvents } from '../../db/schema.js';

type MessageHistoryRow = Record<'id' | 'conversationId' | 'senderActorId' | 'sequence' | 'createdAt' | 'burstId', SQLWrapper>;
type Admission = Record<'joinedAt' | 'historyAfterSequence', SQLWrapper>;
type MessageReceipt = Record<'conversationId' | 'actorId' | 'payload', SQLWrapper>;

/** Receipts can corroborate an actual message, never invent its identity,
 * sequence or burst. The bounded prefix enables the legacy lookup index;
 * the complete value must also match. Older receipts may omit metadata. */
export function messageReceiptMatches(message: MessageHistoryRow, receipt: MessageReceipt = worldEvents) {
  return sql`(
    ${receipt.conversationId} = ${message.conversationId}
    AND ${receipt.actorId} = ${message.senderActorId}
    AND left(${receipt.payload}->>'messageId', 36) = ${message.id}::text
    AND ${receipt.payload}->>'messageId' = ${message.id}::text
    AND (NOT (${receipt.payload} ? 'sequence') OR ${receipt.payload}->'sequence' = to_jsonb(${message.sequence}))
    AND (NOT (${receipt.payload} ? 'burstId') OR ${receipt.payload}->'burstId' = coalesce(to_jsonb(${message.burstId}), 'null'::jsonb))
  )`;
}

const admissionReceipt = alias(worldEvents, 'admission_receipt');

/**
 * New group admission captures an exclusive high-water mark of all messages
 * under the same write lock that allocates sequences. Display timestamps
 * can lie in the future (generated bubbles) and are not write ordering.
 *
 * Old memberships have no provable sequence boundary. Preserve their
 * inclusive timestamp eligibility unless an actual earlier receipt conflicts.
 * An absent timestamp still cannot authorize group history.
 */
export function messageVisibleSinceAdmission(
  message: MessageHistoryRow,
  member: Admission,
  graphId: SQLWrapper,
) {
  return sql`(
    ${member.joinedAt} IS NOT NULL
    AND CASE WHEN ${member.historyAfterSequence} IS NOT NULL
      THEN ${message.sequence} > ${member.historyAfterSequence}
      ELSE ${message.createdAt} >= ${member.joinedAt}
        AND NOT EXISTS (
          SELECT 1 FROM world_events admission_receipt
          WHERE ${admissionReceipt.type} IN ('message_sent', 'proactive_message_sent')
            AND ${admissionReceipt.socialGraphId} = ${graphId}
            AND ${messageReceiptMatches(message, admissionReceipt)}
            AND ${admissionReceipt.occurredAt} < ${member.joinedAt}
        )
    END
  )`;
}

/** Correlates to the current caller's active membership. */
export function groupMessageHistoryVisible(message: MessageHistoryRow = messages) {
  return or(
    ne(conversations.type, 'group'),
    messageVisibleSinceAdmission(message, conversationMembers, conversations.socialGraphId),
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
  return and(sameThreadReplyTarget(), groupMessageHistoryVisible(replyTarget));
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
