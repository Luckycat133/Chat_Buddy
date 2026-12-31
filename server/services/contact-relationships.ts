import { and, asc, desc, eq, inArray, lte, or, sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { actors, conversationMembers, friendRequests, relationshipBlocks, relationships, worldEvents } from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { cancelOutstandingProactive, proactivePair } from './proactive-control.js';
import { revokeOrdinaryContactReplies } from './reply-turn-registry.js';

export type ContactTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Relationship = typeof relationships.$inferSelect;
type Actor = typeof actors.$inferSelect;
type RelationshipAction = 'block' | 'unblock' | 'delete';

/** All contact mutations take stable actor locks before reading mutable state.
 * The order matches same-template identity linking. A lock exists even before
 * the pair has a relationship/request; NO KEY UPDATE permits unrelated FK
 * references. If a conversation lock is needed, acquire that one first.
 */
export async function lockContactActors(
  tx: Pick<Database, 'select'>,
  actorIds: string[],
): Promise<Map<string, Actor>> {
  const ids = [...new Set(actorIds.map(id => id.toLowerCase()))];
  if (ids.length === 0) return new Map();
  const rows = await tx.select().from(actors)
    .where(inArray(actors.id, ids))
    .orderBy(asc(actors.id))
    .for('no key update');
  if (rows.length !== ids.length) throw new ApiError(ApiErrorCodes.NotFound, 'Actor not found');
  return new Map(rows.map(row => [row.id, row]));
}

/** Caller already holds the per-conversation write lock. This closes the
 * gap between the final runtime authorization read and actual message write. */
export async function lockActiveConversationContacts(tx: ContactTransaction, conversationId: string) {
  const members = await tx.select({ id: conversationMembers.actorId }).from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.status, 'active')));
  await lockContactActors(tx, members.map(member => member.id));
}

export function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function relationshipPair(a: string, b: string) {
  return or(
    and(eq(relationships.actorAId, a), eq(relationships.actorBId, b)),
    and(eq(relationships.actorAId, b), eq(relationships.actorBId, a)),
  );
}

export function requestPair(a: string, b: string) {
  return or(
    and(eq(friendRequests.senderActorId, a), eq(friendRequests.recipientActorId, b)),
    and(eq(friendRequests.senderActorId, b), eq(friendRequests.recipientActorId, a)),
  );
}

/** Read legacy reversed pairs too. A conflicting legacy row may never hide a block. */
export async function findRelationship(
  db: Pick<Database, 'select'>,
  a: string,
  b: string,
): Promise<{ id: string; state: string } | null> {
  const [row] = await db.select({ id: relationships.id, state: relationships.state })
    .from(relationships).where(relationshipPair(a, b))
    .orderBy(sql`(${relationships.state} = 'blocked') DESC`, desc(relationships.updatedAt), asc(relationships.id))
    .limit(1);
  return row ?? null;
}

/** Inside the actor-pair lock, keep retained relationship IDs (and memories).
 * Never silently merge contradictory legacy rows with independent history.
 */
export async function singleRelationship(tx: ContactTransaction, a: string, b: string): Promise<Relationship | undefined> {
  const rows = await tx.select().from(relationships).where(relationshipPair(a, b)).limit(2);
  if (rows.length > 1) {
    if (rows.some(row => row.state === 'blocked')) {
      throw new ApiError(ApiErrorCodes.ActorBlocked, 'Contact is blocked');
    }
    throw new ApiError(ApiErrorCodes.Conflict, 'Conflicting retained relationships require reconciliation');
  }
  return rows[0];
}

export function requireActiveContact(actor: Actor | undefined) {
  if (!actor || actor.status !== 'active') throw new ApiError(ApiErrorCodes.Forbidden, 'Actor unavailable');
}

/** Return true only for a new accepted transition; keep the original row on re-friending. */
export async function acceptRelationship(
  tx: ContactTransaction,
  input: { a: string; b: string; initiatedBy: string; graphId: string; now: Date },
  existing: Relationship | undefined,
): Promise<{ relationshipId: string; changed: boolean }> {
  if (existing?.state === 'blocked') throw new ApiError(ApiErrorCodes.ActorBlocked, 'Contact is blocked');
  if (existing?.state === 'accepted') return { relationshipId: existing.id, changed: false };
  // Older deployments admitted intents even without accepted friendship.
  // Re-establishing contact is fresh consent, not authorization to revive
  // any pending/claimed work carried across that relationship boundary.
  await cancelOutstandingProactive(tx, proactivePair(input.a, input.b));
  if (existing) {
    await tx.update(relationships).set({ state: 'accepted', initiatedBy: input.initiatedBy, updatedAt: input.now })
      .where(eq(relationships.id, existing.id));
    return { relationshipId: existing.id, changed: true };
  }
  const [actorAId, actorBId] = orderedPair(input.a, input.b);
  const relationshipId = newId<string>();
  await tx.insert(relationships).values({
    id: relationshipId, socialGraphId: input.graphId, actorAId, actorBId,
    state: 'accepted', initiatedBy: input.initiatedBy, updatedAt: input.now,
  });
  return { relationshipId, changed: true };
}

/** A terminal contact transition retires outstanding requests, not history. */
export async function retirePendingRequests(tx: ContactTransaction, a: string, b: string, now: Date) {
  const pendingPair = and(requestPair(a, b), eq(friendRequests.status, 'pending'));
  await tx.update(friendRequests).set({ status: 'expired', decidedAt: now })
    .where(and(pendingPair, lte(friendRequests.expiresAt, now)));
  await tx.update(friendRequests).set({ status: 'cancelled', decidedAt: now }).where(pendingPair);
}

async function blockOwners(tx: ContactTransaction, relationship: Relationship) {
  const rows = await tx.select().from(relationshipBlocks)
    .where(eq(relationshipBlocks.relationshipId, relationship.id));
  const owners = rows.map(row => row.ownerActorId)
    .filter(id => id === relationship.actorAId || id === relationship.actorBId);
  if (owners.length || relationship.state !== 'blocked') return owners;

  // Fail closed for blocked rows that lack ownership evidence (for example
  // a legacy out-of-band write after migration). Each side must release its
  // own possible block; neither may silently release the other's.
  const possible = [relationship.actorAId, relationship.actorBId];
  await tx.insert(relationshipBlocks).values(possible.map(ownerActorId => ({
    relationshipId: relationship.id, ownerActorId,
  }))).onConflictDoNothing();
  return possible;
}

/** One implementation for actor routes and relationship-ID routes. The
 * original graph is storage metadata, not authorization: either actual
 * participant in a cross-graph relationship may manage their own state.
 */
export async function changeRelationship(
  db: Database,
  input: { actorId: string; peerId?: string; relationshipId?: string; action: RelationshipAction },
): Promise<{ id: string | null; state: Relationship['state'] | null; idempotent: boolean }> {
  const { actorId, action } = input;
  let peerId = input.peerId;
  if (input.relationshipId) {
    const [row] = await db.select().from(relationships).where(eq(relationships.id, input.relationshipId));
    if (!row || (row.actorAId !== actorId && row.actorBId !== actorId)) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Relationship not found');
    }
    peerId = row.actorAId === actorId ? row.actorBId : row.actorAId;
  }
  if (!peerId || peerId === actorId) throw new ApiError(ApiErrorCodes.ValidationFailed, 'Cannot manage contact with yourself');
  const other = peerId;
  if (action === 'unblock' && !input.relationshipId) {
    const [peer] = await db.select({ id: actors.id }).from(actors).where(eq(actors.id, other));
    if (!peer) return { id: null, state: null, idempotent: true };
  }
  const result = await db.transaction(async tx => {
    const lockedActors = await lockContactActors(tx, [actorId, other]);
    const graphId = lockedActors.get(actorId)!.socialGraphId;
    const existing = await singleRelationship(tx, actorId, other);
    // Swift UUID.uuidString may use uppercase; PostgreSQL returns canonical lowercase.
    if (input.relationshipId && existing?.id !== input.relationshipId.toLowerCase()) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Relationship not found');
    }

    const now = new Date();
    const emit = async (
      type: 'actor_blocked' | 'relationship_changed' | 'friendship_deleted',
      payload: Record<string, unknown>,
      participants: string[],
    ) => {
      const id = newId<string>();
      await tx.insert(worldEvents).values({
        id, socialGraphId: graphId, actorId, type, subjectActorIds: [actorId, other],
        payload, visibilityPolicy: { participants }, occurredAt: now,
        idempotencyKey: `${type}:${id}`,
      });
    };
    const current = existing ? { id: existing.id, state: existing.state, idempotent: true } : { id: null, state: null, idempotent: true };

    if (action === 'block') {
      let relationshipId: string;
      if (existing) {
        relationshipId = existing.id;
        if (existing.state === 'blocked' && (await blockOwners(tx, existing)).includes(actorId)) {
          await cancelOutstandingProactive(tx, proactivePair(actorId, other));
          return current;
        }
        await tx.update(relationships).set({ state: 'blocked', updatedAt: now }).where(eq(relationships.id, existing.id));
      } else {
        relationshipId = newId<string>();
        const [actorAId, actorBId] = orderedPair(actorId, other);
        await tx.insert(relationships).values({
          id: relationshipId, socialGraphId: graphId, actorAId, actorBId,
          state: 'blocked', initiatedBy: actorId, updatedAt: now,
        });
      }
      await tx.insert(relationshipBlocks).values({ relationshipId, ownerActorId: actorId }).onConflictDoNothing();
      await retirePendingRequests(tx, actorId, other, now);
      await cancelOutstandingProactive(tx, proactivePair(actorId, other));
      await emit('actor_blocked', { blockedActorId: other }, [actorId]);
      return { id: relationshipId, state: 'blocked' as const, idempotent: false };
    }

    if (action === 'unblock') {
      if (existing?.state !== 'blocked') return current;
      const owners = await blockOwners(tx, existing);
      if (!owners.includes(actorId)) return current;
      // Old deployments could leave pending requests behind a block. Make
      // removal of the block require fresh contact consent as well.
      await retirePendingRequests(tx, actorId, other, now);
      await cancelOutstandingProactive(tx, proactivePair(actorId, other));
      await tx.delete(relationshipBlocks).where(and(
        eq(relationshipBlocks.relationshipId, existing.id), eq(relationshipBlocks.ownerActorId, actorId),
      ));
      const state: Relationship['state'] = owners.some(id => id !== actorId) ? 'blocked' : 'deleted';
      await tx.update(relationships).set({ state, updatedAt: now }).where(eq(relationships.id, existing.id));
      await emit('relationship_changed', { from: 'blocked', to: state }, [actorId]);
      return { id: existing.id, state, idempotent: false };
    }

    if (!existing) throw new ApiError(ApiErrorCodes.NotFound, 'Friendship not found');
    if (existing.state === 'deleted') return current;
    if (existing.state === 'blocked') {
      throw new ApiError(ApiErrorCodes.ValidationFailed, 'Unblock before unfriending; blocking is a separate action');
    }
    await tx.update(relationships).set({ state: 'deleted', updatedAt: now }).where(eq(relationships.id, existing.id));
    await retirePendingRequests(tx, actorId, other, now);
    await cancelOutstandingProactive(tx, proactivePair(actorId, other));
    await emit('friendship_deleted', { formerState: existing.state }, [actorId, other]);
    return { id: existing.id, state: 'deleted' as const, idempotent: false };
  }, { isolationLevel: 'read committed' });
  if (result.state === 'blocked') revokeOrdinaryContactReplies(db, actorId, other);
  else if (result.state === 'deleted') revokeOrdinaryContactReplies(db, actorId, other, true);
  return result;
}
