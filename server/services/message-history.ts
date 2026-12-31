import { lte, ne, or, sql } from 'drizzle-orm';
import { conversationMembers, conversations, messages } from '../../db/schema.js';

/** No implicit pre-admission group history, including unknown admission times. */
export function groupMessageHistoryVisible() {
  return or(
    ne(conversations.type, 'group'),
    lte(conversationMembers.joinedAt, messages.createdAt),
  );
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
