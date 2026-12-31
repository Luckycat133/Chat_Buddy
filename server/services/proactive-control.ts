import { and, eq, inArray, or, type SQL } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { actors, proactiveIntents } from '../../db/schema.js';
import { ProactiveStatus } from '../../shared/contracts/enums.js';

type Writer = Pick<Database, 'update' | 'select'>;
export const clearedClaim = { claimToken: null, claimExpiresAt: null } as const;

export function proactivePair(a: string, b: string) {
  return or(
    and(eq(proactiveIntents.sourceActorId, a), eq(proactiveIntents.targetActorId, b)),
    and(eq(proactiveIntents.sourceActorId, b), eq(proactiveIntents.targetActorId, a)),
  );
}

/** Revocation is terminal for unsent work. The claim token is removed in
 * the same update, so a returning generator cannot revive the intent. */
export async function cancelOutstandingProactive(db: Writer, scope: SQL | undefined) {
  if (!scope) throw new Error('Proactive cancellation requires an explicit scope');
  await db.update(proactiveIntents).set({ status: ProactiveStatus.Cancelled, ...clearedClaim })
    .where(and(scope, inArray(proactiveIntents.status, [ProactiveStatus.Pending, ProactiveStatus.Claimed])));
}

export async function cancelAccountProactive(db: Writer, accountId: string) {
  const owned = db.select({ id: actors.id }).from(actors).where(eq(actors.accountId, accountId));
  await cancelOutstandingProactive(db, or(inArray(proactiveIntents.targetActorId, owned),
    inArray(proactiveIntents.sourceActorId, owned)));
}
