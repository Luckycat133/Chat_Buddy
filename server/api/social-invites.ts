import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { contactInvites, worldEvents } from '../../db/schema.js';
import { requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { newId } from '../../shared/contracts/ids.js';
import { requireHumanActor } from './social-identity.js';
import {
  acceptRelationship, lockContactActors, requireActiveContact,
  retirePendingRequests, singleRelationship,
} from '../services/contact-relationships.js';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateInviteCode(length = 8): string {
  let code = '';
  for (let i = 0; i < length; i += 1) code += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  return code;
}

export function registerSocialInviteRoutes(app: FastifyInstance): void {
  app.post('/v1/invites', { preHandler: requireAuth }, async (request, reply) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    // Retry actual code collisions rather than aborting the entire request.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = newId<string>();
      const code = generateInviteCode();
      const [created] = await db.insert(contactInvites).values({
        id, socialGraphId: ctx.socialGraphId, code, createdByActorId: ctx.actorId,
        status: 'pending', expiresAt,
      }).onConflictDoNothing({ target: contactInvites.code }).returning({ id: contactInvites.id });
      if (created) {
        reply.code(201);
        return { id, code, inviteUrl: `/invite/${code}`, expiresAt: expiresAt.toISOString() };
      }
    }
    throw new ApiError(ApiErrorCodes.Conflict, 'Invite code unavailable; retry creation');
  });

  app.get('/v1/invites', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const items = await db.select().from(contactInvites)
      .where(eq(contactInvites.createdByActorId, ctx.actorId))
      .orderBy(desc(contactInvites.createdAt), desc(contactInvites.id)).limit(50);
    const now = new Date();
    return { items: items.map(row => ({ ...row, expired: row.expiresAt <= now })) };
  });

  app.delete('/v1/invites/:id', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ id: z.guid() }).parse(request.params);
    const [updated] = await db.update(contactInvites).set({ status: 'revoked' })
      .where(and(eq(contactInvites.id, params.id), eq(contactInvites.createdByActorId, ctx.actorId), eq(contactInvites.status, 'pending')))
      .returning({ id: contactInvites.id });
    if (!updated) throw new ApiError(ApiErrorCodes.NotFound, 'Invite not found or not revocable');
    return { ok: true };
  });

  app.post('/v1/invites/redeem', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const body = z.object({ code: z.string().min(4).max(32).refine(v => !v.includes('\u0000')) }).parse(request.body);
    const [hint] = await db.select({ id: contactInvites.id, creatorId: contactInvites.createdByActorId })
      .from(contactInvites).where(eq(contactInvites.code, body.code.trim().toUpperCase()));
    if (!hint) throw new ApiError(ApiErrorCodes.NotFound, 'Invite code not found');
    if (hint.creatorId === ctx.actorId) throw new ApiError(ApiErrorCodes.ValidationFailed, 'Cannot redeem your own invite code');

    return db.transaction(async tx => {
      // Ordered actor locks serialize two codes for one pair and interactions
      // with block/request/decision. Then lock this one invite to serialize
      // revocation and genuinely different redeemers. Always read after locks.
      const locked = await lockContactActors(tx, [hint.creatorId, ctx.actorId]);
      const [current] = await tx.select().from(contactInvites).where(eq(contactInvites.id, hint.id)).for('update');
      if (!current) throw new ApiError(ApiErrorCodes.NotFound, 'Invite code not found');
      if (current.status === 'accepted') {
        if (current.acceptedByActorId === ctx.actorId) {
          return { relationshipId: current.relationshipId, idempotent: true };
        }
        throw new ApiError(ApiErrorCodes.Conflict, 'Invite code already used');
      }
      const now = new Date();
      if (current.status !== 'pending' || current.expiresAt <= now) {
        throw new ApiError(ApiErrorCodes.Conflict, 'Invite code is not redeemable');
      }
      requireActiveContact(locked.get(hint.creatorId));
      requireActiveContact(locked.get(ctx.actorId));
      if (locked.get(hint.creatorId)?.type !== 'human' || locked.get(ctx.actorId)?.type !== 'human') {
        throw new ApiError(ApiErrorCodes.Forbidden, 'Only human actors may redeem contact invites');
      }
      const existing = await singleRelationship(tx, hint.creatorId, ctx.actorId);
      const result = await acceptRelationship(tx, {
        a: hint.creatorId, b: ctx.actorId, initiatedBy: hint.creatorId,
        graphId: current.socialGraphId, now,
      }, existing);
      const [claimed] = await tx.update(contactInvites).set({
        status: 'accepted', acceptedByActorId: ctx.actorId, relationshipId: result.relationshipId,
      }).where(and(eq(contactInvites.id, current.id), eq(contactInvites.status, 'pending')))
        .returning({ id: contactInvites.id });
      if (!claimed) throw new ApiError(ApiErrorCodes.Conflict, 'Invite code is not redeemable');

      await retirePendingRequests(tx, hint.creatorId, ctx.actorId, now);
      if (result.changed) {
        const participants = [hint.creatorId, ctx.actorId];
        await tx.insert(worldEvents).values([
          {
            id: newId<string>(), socialGraphId: current.socialGraphId,
            type: 'friendship_requested', actorId: ctx.actorId,
            subjectActorIds: participants, payload: { inviteId: current.id, via: 'invite_code' },
            visibilityPolicy: { participants }, occurredAt: now,
            idempotencyKey: `friend_requested:invite:${current.id}`,
          },
          {
            id: newId<string>(), socialGraphId: current.socialGraphId,
            type: 'friendship_accepted', actorId: hint.creatorId,
            subjectActorIds: participants, payload: { inviteId: current.id, via: 'invite_code' },
            visibilityPolicy: { participants }, occurredAt: now,
            idempotencyKey: `friend_accepted:invite:${current.id}`,
          },
        ]);
      }
      return { relationshipId: result.relationshipId, idempotent: !result.changed };
    }, { isolationLevel: 'read committed' });
  });
}
