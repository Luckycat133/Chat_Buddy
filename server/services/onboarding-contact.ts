import { and, desc, eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { conversations } from '../../db/schema.js';

/** A retained onboarding conversation, including a deleted/withdrawn one,
 * prevents an implicit second first contact. All callers use the same owner,
 * direct-conversation and marker lookup. */
export async function loadOnboardingConversation(
  db: Pick<Database, 'select'>,
  actorId: string,
  includeUnavailable = false,
): Promise<typeof conversations.$inferSelect | null> {
  const rows = await db.select().from(conversations).where(and(
    includeUnavailable ? undefined : eq(conversations.status, 'active'),
    eq(conversations.type, 'direct'), eq(conversations.createdByActorId, actorId),
    sql`${conversations.publicName} LIKE 'onboarding:%'`,
    includeUnavailable ? undefined : sql`EXISTS (
      SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = ${conversations.id}
        AND cm.actor_id = ${actorId} AND cm.status = 'active'
    )`,
  )).orderBy(desc(conversations.createdAt), desc(conversations.id)).limit(1);
  return rows[0] ?? null;
}

