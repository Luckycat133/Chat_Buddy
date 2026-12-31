import { sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { messages, worldEvents } from '../../db/schema.js';
import { messageReceiptMatches, messageVisibleSinceAdmission } from './message-history.js';

/** Older friend request receipts used sender/recipient instead of
 * participants. Both forms are explicit audience restrictions. */
function legacyParticipant(actorId: string) {
  return sql`(
    jsonb_typeof(${worldEvents.visibilityPolicy}->'sender') = 'string'
    AND jsonb_typeof(${worldEvents.visibilityPolicy}->'recipient') = 'string'
    AND ${actorId} IN (
      ${worldEvents.visibilityPolicy}->>'sender',
      ${worldEvents.visibilityPolicy}->>'recipient'
    )
  )`;
}

/** Older proactive creation events used an empty policy. Derive their
 * audience from the actual durable intent, never from its graph. */
export function proactiveIntentEventParticipant(actorId: string) {
  return sql`(
    ${worldEvents.type} = 'proactive_intent_created'
    AND EXISTS (
      SELECT 1 FROM proactive_intents event_intent
      WHERE event_intent.id::text = ${worldEvents.payload}->>'intentId'
        AND event_intent.source_actor_id = ${worldEvents.actorId}
        AND ${actorId}::uuid IN (event_intent.source_actor_id, event_intent.target_actor_id)
    )
  )`;
}

export function eventParticipantsVisible(actorId: string) {
  return sql`(
    (
      NOT (${worldEvents.visibilityPolicy} ? 'participants')
      OR (
        jsonb_typeof(${worldEvents.visibilityPolicy}->'participants') = 'array'
        AND ${worldEvents.visibilityPolicy}->'participants' ? ${actorId}
      )
    )
    AND (
      NOT (${worldEvents.visibilityPolicy} ? 'sender' OR ${worldEvents.visibilityPolicy} ? 'recipient')
      OR ${legacyParticipant(actorId)}
    )
    AND (${worldEvents.type} <> 'proactive_intent_created' OR ${proactiveIntentEventParticipant(actorId)})
  )`;
}

/** Contact receipts follow their explicitly addressed actors across graphs;
 * graph-wide public events still require the caller's graph. */
export function contactEventParticipant(actorId: string) {
  return sql`(
    ${worldEvents.type} IN ('friendship_requested', 'friendship_accepted',
      'friendship_declined', 'friend_request_ignored', 'friendship_deleted',
      'actor_blocked', 'relationship_changed')
    AND (
      (jsonb_typeof(${worldEvents.visibilityPolicy}->'participants') = 'array'
        AND ${worldEvents.visibilityPolicy}->'participants' ? ${actorId})
      OR (${worldEvents.type} = 'friendship_requested' AND ${legacyParticipant(actorId)})
    )
  )`;
}

const eventMessage = alias(messages, 'event_message');
const eventAdmission = {
  joinedAt: sql`cm.joined_at`,
  historyAfterSequence: sql`cm.history_after_sequence`,
};
const eventGraph = sql`event_conv.social_graph_id`;

/** Cast only a structurally valid UUID. A primary-key lookup must not turn
 * malformed durable JSON into a PostgreSQL error. */
function receiptUuid(key: 'messageId' | 'burstId') {
  return sql`CASE
    WHEN ${worldEvents.payload}->>(${key}::text) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (${worldEvents.payload}->>(${key}::text))::uuid
  END`;
}

/** A group message or burst cannot be routed into an unrelated direct
 * conversation or the graph-wide event stream by contradictory metadata.
 * Unbound legacy non-group events retain their existing projection. */
function misroutedGroupReceipt() {
  return sql`CASE
    WHEN ${worldEvents.type} IN ('message_sent', 'proactive_message_sent') THEN EXISTS (
      SELECT 1 FROM messages referenced_message
      JOIN conversations referenced_conversation ON referenced_message.conversation_id = referenced_conversation.id
      WHERE referenced_message.id = ${receiptUuid('messageId')}
        AND referenced_conversation.type = 'group'
        AND ${worldEvents.conversationId} IS DISTINCT FROM referenced_conversation.id
    )
    WHEN ${worldEvents.type} = 'message_burst_closed' THEN EXISTS (
      SELECT 1 FROM message_bursts referenced_burst
      JOIN conversations referenced_conversation ON referenced_burst.conversation_id = referenced_conversation.id
      WHERE referenced_burst.id = ${receiptUuid('burstId')}
        AND referenced_conversation.type = 'group'
        AND ${worldEvents.conversationId} IS DISTINCT FROM referenced_conversation.id
    )
    ELSE false
  END`;
}

/** Message/burst receipts share the actual group history boundary. A later
 * timestamp or forged sequence is not entitlement to an earlier message.
 * Direct conversation and non-message event rules remain unchanged. */
function groupEventHistory() {
  const visibleMessage = messageVisibleSinceAdmission(eventMessage, eventAdmission, eventGraph);
  const actualGraph = sql`${worldEvents.socialGraphId} = ${eventGraph}`;
  // For old groups preserve their existing event-time gate too. New groups
  // have an exact sequence boundary, even when a transaction had to wait.
  const legacyEventTime = sql`(cm.history_after_sequence IS NOT NULL OR cm.joined_at <= ${worldEvents.occurredAt})`;
  return sql`CASE
    WHEN ${worldEvents.type} IN ('message_sent', 'proactive_message_sent') THEN
      ${actualGraph} AND ${legacyEventTime}
      AND EXISTS (
        SELECT 1 FROM messages event_message
        WHERE ${eventMessage.id} = ${receiptUuid('messageId')}
          AND ${messageReceiptMatches(eventMessage)}
          AND ${eventMessage.deletedAt} IS NULL
          AND ${visibleMessage}
      )
    WHEN ${worldEvents.type} = 'message_burst_closed' THEN
      ${actualGraph} AND ${legacyEventTime}
      AND EXISTS (
        SELECT 1 FROM message_bursts event_burst
        JOIN messages event_message ON event_message.burst_id = event_burst.id
          AND event_message.conversation_id = event_burst.conversation_id
          AND event_message.sender_actor_id = event_burst.sender_actor_id
        WHERE event_burst.id = ${receiptUuid('burstId')}
          AND event_burst.id::text = ${worldEvents.payload}->>'burstId'
          AND event_burst.conversation_id = event_conv.id
          AND event_burst.sender_actor_id = ${worldEvents.actorId}
          AND event_burst.closed_at IS NOT NULL
          AND (NOT (${worldEvents.payload} ? 'reason') OR ${worldEvents.payload}->>'reason' = event_burst.closed_reason::text)
          AND ${eventMessage.deletedAt} IS NULL
          AND ${visibleMessage}
      )
    ELSE cm.joined_at <= ${worldEvents.occurredAt}
  END`;
}

/**
 * A conversation-bound event never inherits graph-wide visibility. The
 * only pre-admission exceptions are the proposal sent to an actual
 * invitee and their own invitation / decision. Those expose no message
 * history. Missing, hidden, and inactive conversations are denied.
 *
 * Correlate against the current membership and invitation rows in the
 * same snapshot as the event projection. The event log itself remains
 * immutable; existing invitation receipts continue to be replayable.
 */
export function conversationEventVisible(actorId: string) {
  const activeHistory = (groupHistory = sql`cm.joined_at <= ${worldEvents.occurredAt}`) => sql`EXISTS (
    SELECT 1 FROM conversation_members cm
    WHERE cm.conversation_id = event_conv.id
      AND cm.actor_id = ${actorId}
      AND cm.status = 'active'
      AND (event_conv.type <> 'group' OR ${groupHistory})
  )`;

  const invitationParticipant = sql`EXISTS (
    SELECT 1 FROM conversation_members cm
    WHERE cm.conversation_id = event_conv.id
      AND cm.actor_id = ${actorId}
      AND cm.status IN ('active', 'invited', 'declined')
  )`;

  return sql`CASE WHEN ${misroutedGroupReceipt()} THEN false
    WHEN ${worldEvents.conversationId} IS NULL THEN
      NOT (${worldEvents.visibilityPolicy} ? 'conversation' OR ${worldEvents.visibilityPolicy} ? 'invited')
    ELSE EXISTS (
      SELECT 1 FROM conversations event_conv
      WHERE event_conv.id = ${worldEvents.conversationId}
        AND event_conv.status = 'active'
        AND event_conv.type <> 'hidden_ai_direct'
        AND (
          NOT (${worldEvents.visibilityPolicy} ? 'conversation')
          OR event_conv.id::text = lower(${worldEvents.visibilityPolicy}->>'conversation')
        )
        AND CASE
          WHEN ${worldEvents.type} = 'group_proposed' THEN
            ${invitationParticipant}
            AND event_conv.created_by_actor_id = ${worldEvents.actorId}
            AND (
              event_conv.created_by_actor_id = ${actorId}
              OR (
                EXISTS (
                  SELECT 1 FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(${worldEvents.visibilityPolicy}->'invited') = 'array'
                      THEN ${worldEvents.visibilityPolicy}->'invited'
                      ELSE '[]'::jsonb END
                  ) AS proposed_invitee(value)
                  WHERE lower(proposed_invitee.value) = ${actorId}
                )
                AND (
                  -- Accepted direct-chat friends join immediately without
                  -- a pending invitation row; still verify their membership.
                  (event_conv.type = 'direct' AND ${activeHistory()})
                  OR EXISTS (
                    SELECT 1 FROM group_invitations gi
                    WHERE gi.conversation_id = event_conv.id
                      AND gi.invitee_actor_id = ${actorId}
                      AND gi.inviter_actor_id = ${worldEvents.actorId}
                  )
                )
              )
            )
          WHEN ${worldEvents.type} IN ('group_invited', 'group_invitation_sent', 'group_invitation_decided') THEN
            EXISTS (
              SELECT 1 FROM group_invitations gi
              WHERE gi.conversation_id = event_conv.id
                AND gi.id = CASE
                  WHEN ${worldEvents.payload}->>'invitationId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN (${worldEvents.payload}->>'invitationId')::uuid END
                AND (CASE WHEN ${worldEvents.type} = 'group_invitation_decided'
                  THEN gi.invitee_actor_id ELSE gi.inviter_actor_id END) = ${worldEvents.actorId}
                AND (
                  ${activeHistory()}
                  OR (
                    ${invitationParticipant}
                    AND ${actorId}::uuid IN (gi.inviter_actor_id, gi.invitee_actor_id)
                  )
                )
            )
          ELSE NOT (${worldEvents.visibilityPolicy} ? 'invited') AND ${activeHistory(groupEventHistory())}
        END
    ) END`;
}
