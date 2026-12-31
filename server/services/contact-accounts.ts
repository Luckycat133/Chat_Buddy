import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { accounts, actors, relationshipPreferences } from '../../db/schema.js';

type Reader = Pick<Database, 'select'>;

/** Account deletion/suspension revokes contact even while actor rows remain
 * active for retention. Accountless character actors are intentional. */
export async function contactAccountsActive(
  db: Reader,
  actorIds: string[],
  lock = false,
): Promise<boolean> {
  const ids = [...new Set(actorIds)];
  if (ids.length !== actorIds.length || !ids.length) return false;
  const participants = await db.select({
    id: actors.id, type: actors.type, accountId: actors.accountId, status: actors.status,
  }).from(actors).where(inArray(actors.id, ids));
  if (participants.length !== ids.length || participants.some(actor =>
    actor.status !== 'active' || (actor.type === 'human' && !actor.accountId))) return false;
  const accountIds = [...new Set(participants.flatMap(actor => actor.accountId ? [actor.accountId] : []))];
  if (!accountIds.length) return true;

  const query = db.select({ id: accounts.id, status: accounts.status }).from(accounts)
    .where(inArray(accounts.id, accountIds)).orderBy(asc(accounts.id));
  // Acquire account locks BEFORE actor/contact locks throughout delivery.
  // SHARE prevents a concurrent account status revocation from committing
  // between the final check and database write, without locking sessions.
  const rows = lock ? await query.for('share') : await query;
  return rows.length === accountIds.length && rows.every(row => row.status === 'active');
}

export async function readContactPreference(db: Reader, relationshipId: string, ownerActorId: string) {
  const [row] = await db.select({
    allowDirectMessage: relationshipPreferences.allowDirectMessage,
    allowProactiveMessage: relationshipPreferences.allowProactiveMessage,
    notificationLevel: relationshipPreferences.notificationLevel,
    mutedUntil: relationshipPreferences.mutedUntil,
  }).from(relationshipPreferences).where(
    // The primary key is directional: never borrow the peer's settings.
    // Keep both predicates in the same statement.
    and(eq(relationshipPreferences.relationshipId, relationshipId), eq(relationshipPreferences.ownerActorId, ownerActorId)),
  );
  return row;
}
