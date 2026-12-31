import { and, desc, eq, lte, or } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { friendRequests, worldEvents } from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { ApiError, ApiErrorCodes, isApiError } from '../errors.js';
import {
  acceptRelationship,
  lockContactActors,
  requestPair,
  requireActiveContact,
  retirePendingRequests,
  singleRelationship,
} from './contact-relationships.js';

type RequestRow = typeof friendRequests.$inferSelect;
export type FriendDecision = 'accepted' | 'declined' | 'ignored' | 'cancelled';

export const CHARACTER_INVITATION_EVENT_SOURCE = 'character_invitation_worker';

/** Terminal requests are history, not a permanent ban on new requests. */
export async function createFriendRequest(
  db: Database,
  senderId: string,
  input: { recipientActorId: string; note?: string; introductionEventId?: string },
): Promise<{ id: string; deduped: boolean }> {
  const recipientId = input.recipientActorId;
  if (senderId === recipientId) throw new ApiError(ApiErrorCodes.ValidationFailed, 'Cannot send a friend request to yourself');

  return db.transaction(async tx => {
    const lockedActors = await lockContactActors(tx, [senderId, recipientId]);
    requireActiveContact(lockedActors.get(senderId));
    requireActiveContact(lockedActors.get(recipientId));
    const existing = await singleRelationship(tx, senderId, recipientId);
    if (existing?.state === 'blocked') throw new ApiError(ApiErrorCodes.ActorBlocked, 'A blocked relationship prevents contact');
    const now = new Date();
    const pair = requestPair(senderId, recipientId);
    await tx.update(friendRequests).set({ status: 'expired', decidedAt: now })
      .where(and(pair, eq(friendRequests.status, 'pending'), lte(friendRequests.expiresAt, now)));
    const [prior] = await tx.select({ id: friendRequests.id }).from(friendRequests)
      .where(and(pair, or(eq(friendRequests.status, 'pending'), existing?.state === 'accepted' ? eq(friendRequests.status, 'accepted') : undefined)))
      .orderBy(desc(friendRequests.createdAt), desc(friendRequests.id)).limit(1);
    if (prior) return { id: prior.id, deduped: true };
    if (existing?.state === 'accepted') throw new ApiError(ApiErrorCodes.Conflict, 'Friendship already accepted');

    const id = newId<string>();
    await tx.insert(friendRequests).values({
      id, senderActorId: senderId, recipientActorId: recipientId,
      note: input.note ?? null, introductionEventId: input.introductionEventId ?? null,
      status: 'pending', createdAt: now,
    });
    await tx.insert(worldEvents).values({
      id: newId<string>(), socialGraphId: lockedActors.get(senderId)!.socialGraphId,
      type: 'friendship_requested', actorId: senderId, subjectActorIds: [recipientId],
      payload: { requestId: id, note: input.note ?? null },
      visibilityPolicy: { participants: [senderId, recipientId] },
      occurredAt: now,
      idempotencyKey: `friend_requested:${id}`,
    });
    return { id, deduped: false };
  }, { isolationLevel: 'read committed' });
}

type WorkerDecision = { reasonCode: string; source: 'deterministic' | 'model'; clockFloor: Date };

function assertDecisionAuthority(row: RequestRow, actorId: string, decision: FriendDecision) {
  if (decision === 'cancelled' ? row.senderActorId !== actorId : row.recipientActorId !== actorId) {
    throw new ApiError(ApiErrorCodes.Forbidden, decision === 'cancelled' ? 'Only the sender can cancel' : 'Only the recipient can accept/decline/ignore');
  }
}

/** Every manual and worker decision commits through the same guarded
 * transaction. Model output is a proposal, never permission to bypass a
 * block, expiration, cancellation or another device's earlier decision.
 */
export async function decideFriendRequest(
  db: Database,
  input: { id: string; actorId: string; decision: FriendDecision; worker?: WorkerDecision },
): Promise<{ id: string; status: string; idempotent?: true } | null> {
  const [hint] = await db.select().from(friendRequests).where(eq(friendRequests.id, input.id));
  if (!hint) {
    if (input.worker) return null;
    throw new ApiError(ApiErrorCodes.NotFound, 'Friend request not found');
  }
  assertDecisionAuthority(hint, input.actorId, input.decision);
  return db.transaction(async tx => {
    let pair: Awaited<ReturnType<typeof lockContactActors>>;
    try {
      pair = await lockContactActors(tx, [hint.senderActorId, hint.recipientActorId]);
    } catch (error) {
      if (input.worker && isApiError(error) && error.code === ApiErrorCodes.NotFound) return null;
      throw error;
    }
    const [request] = await tx.select().from(friendRequests).where(eq(friendRequests.id, input.id))
      .for('update');
    if (!request) {
      if (input.worker) return null;
      throw new ApiError(ApiErrorCodes.NotFound, 'Friend request not found');
    }
    assertDecisionAuthority(request, input.actorId, input.decision);
    if (request.status !== 'pending') return { id: request.id, status: request.status, idempotent: true as const };

    const now = new Date(Math.max(Date.now(), input.worker?.clockFloor.getTime() ?? 0));
    let decision: FriendDecision | 'expired' = input.decision;
    let worker = input.worker;
    if (request.expiresAt && request.expiresAt <= now) decision = 'expired';

    let existing: Awaited<ReturnType<typeof singleRelationship>> = undefined;
    if (decision === 'accepted') {
      existing = await singleRelationship(tx, request.senderActorId, request.recipientActorId);
      const unavailable = pair.get(request.recipientActorId)?.status !== 'active' ? 'character_unavailable'
        : pair.get(request.senderActorId)?.status !== 'active' ? 'sender_unavailable'
          : null;
      const reason = existing?.state === 'blocked' ? 'blocked' : unavailable;
      if (reason) {
        if (!worker) {
          throw new ApiError(reason === 'blocked' ? ApiErrorCodes.ActorBlocked : ApiErrorCodes.Forbidden,
            reason === 'blocked' ? 'A blocked relationship prevents contact' : 'Actor unavailable');
        }
        decision = 'declined';
        worker = { ...worker, reasonCode: reason, source: 'deterministic' };
      } else if (worker?.source === 'deterministic' && worker.reasonCode === 'already_related' && existing?.state !== 'accepted') {
        // The deterministic fast path observed an earlier friendship, not
        // fresh consent to resurrect a relationship deleted in the meantime.
        return null;
      }
    }

    const [updated] = await tx.update(friendRequests).set({ status: decision, decidedAt: now })
      .where(and(eq(friendRequests.id, request.id), eq(friendRequests.status, 'pending')))
      .returning({ id: friendRequests.id });
    if (!updated) {
      const [current] = await tx.select().from(friendRequests).where(eq(friendRequests.id, request.id));
      return current ? { id: current.id, status: current.status, idempotent: true as const } : null;
    }

    if (decision === 'accepted') {
      await acceptRelationship(tx, {
        a: request.senderActorId, b: request.recipientActorId, initiatedBy: request.senderActorId,
        graphId: pair.get(request.senderActorId)!.socialGraphId, now,
      }, existing);
      // Legacy databases may contain several simultaneous pending requests.
      // They must not accidentally revive a later unfriended relationship.
      await retirePendingRequests(tx, request.senderActorId, request.recipientActorId, now);
    }
    if (decision !== 'expired') {
      const eventType = decision === 'accepted' ? 'friendship_accepted'
        : decision === 'ignored' ? 'friend_request_ignored' : 'friendship_declined';
      await tx.insert(worldEvents).values({
        id: newId<string>(),
        socialGraphId: pair.get(input.actorId)!.socialGraphId,
        type: eventType,
        actorId: input.actorId,
        subjectActorIds: [request.senderActorId, request.recipientActorId],
        payload: {
          requestId: request.id, decision,
          ...(worker ? {
            reasonCode: worker.reasonCode, decisionSource: worker.source,
            source: CHARACTER_INVITATION_EVENT_SOURCE,
          } : {}),
        },
        visibilityPolicy: { participants: [request.senderActorId, request.recipientActorId] },
        occurredAt: now,
        idempotencyKey: `${eventType}:${request.id}`,
      });
    }
    return { id: request.id, status: decision };
  }, { isolationLevel: 'read committed' });
}
