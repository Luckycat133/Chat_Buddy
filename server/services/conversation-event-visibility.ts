import { sql } from 'drizzle-orm';
import { worldEvents } from '../../db/schema.js';

/** Explicit participant policies restrict every projection, even within a graph. */
export function eventParticipantsVisible(actorId: string) {
  return sql`(
    NOT (${worldEvents.visibilityPolicy} ? 'participants')
    OR (
      jsonb_typeof(${worldEvents.visibilityPolicy}->'participants') = 'array'
      AND ${worldEvents.visibilityPolicy}->'participants' ? ${actorId}
    )
  )`;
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
  const activeHistory = sql`EXISTS (
    SELECT 1 FROM conversation_members cm
    WHERE cm.conversation_id = event_conv.id
      AND cm.actor_id = ${actorId}
      AND cm.status = 'active'
      AND (event_conv.type <> 'group' OR cm.joined_at <= ${worldEvents.occurredAt})
  )`;

  const invitationParticipant = sql`EXISTS (
    SELECT 1 FROM conversation_members cm
    WHERE cm.conversation_id = event_conv.id
      AND cm.actor_id = ${actorId}
      AND cm.status IN ('active', 'invited', 'declined')
  )`;

  return sql`CASE WHEN ${worldEvents.conversationId} IS NULL THEN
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
                  (event_conv.type = 'direct' AND ${activeHistory})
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
                  ${activeHistory}
                  OR (
                    ${invitationParticipant}
                    AND ${actorId}::uuid IN (gi.inviter_actor_id, gi.invitee_actor_id)
                  )
                )
            )
          ELSE NOT (${worldEvents.visibilityPolicy} ? 'invited') AND ${activeHistory}
        END
    ) END`;
}
