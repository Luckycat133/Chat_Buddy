import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { contactInvites, relationships, worldEvents } from '../../db/schema.js';
import { requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { newId } from '../../shared/contracts/ids.js';
import { findRelationship, orderedPair, requireHumanActor } from './social-identity.js';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateInviteCode(length = 8): string {
  let code = '';
  for (let i = 0; i < length; i += 1) {
    code += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  }
  return code;
}

export function registerSocialInviteRoutes(app: FastifyInstance): void {
  app.post('/v1/invites', { preHandler: requireAuth }, async (request, reply) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const id = newId<string>();
    const code = generateInviteCode();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    await db.insert(contactInvites).values({
      id,
      socialGraphId: ctx.socialGraphId,
      code,
      createdByActorId: ctx.actorId,
      status: 'pending',
      expiresAt,
    });
    reply.code(201);
    return { id, code, inviteUrl: `/invite/${code}`, expiresAt: expiresAt.toISOString() };
  });

  app.get('/v1/invites', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const items = await db
      .select()
      .from(contactInvites)
      .where(eq(contactInvites.createdByActorId, ctx.actorId))
      .orderBy(desc(contactInvites.createdAt))
      .limit(50);
    return {
      items: items.map((row) => ({
        ...row,
        expired: row.expiresAt.getTime() < Date.now(),
      })),
    };
  });

  app.delete('/v1/invites/:id', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ id: z.guid() }).parse(request.params);
    const updated = await db
      .update(contactInvites)
      .set({ status: 'revoked' })
      .where(
        and(
          eq(contactInvites.id, params.id),
          eq(contactInvites.createdByActorId, ctx.actorId),
          eq(contactInvites.status, 'pending'),
        ),
      )
      .returning({ id: contactInvites.id });
    if (updated.length === 0) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Invite not found or not revocable');
    }
    return { ok: true };
  });

  app.post('/v1/invites/redeem', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const body = z.object({ code: z.string().min(4).max(32) }).parse(request.body);

    const [invite] = await db
      .select()
      .from(contactInvites)
      .where(eq(contactInvites.code, body.code.trim().toUpperCase()))
      .limit(1);
    if (!invite) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Invite code not found');
    }
    if (invite.createdByActorId === ctx.actorId) {
      throw new ApiError(
        ApiErrorCodes.ValidationFailed,
        'Cannot redeem your own invite code',
      );
    }
    if (invite.status === 'accepted') {
      if (invite.acceptedByActorId === ctx.actorId) {
        // Idempotent re-redeem by the same human.
        return { relationshipId: invite.relationshipId, idempotent: true };
      }
      throw new ApiError(ApiErrorCodes.Conflict, 'Invite code already used');
    }
    if (invite.status !== 'pending' || invite.expiresAt.getTime() < Date.now()) {
      throw new ApiError(ApiErrorCodes.Conflict, 'Invite code is not redeemable');
    }

    const existing = await findRelationship(
      db,
      invite.createdByActorId,
      ctx.actorId,
    );
    if (existing && existing.state === 'accepted') {
      await db
        .update(contactInvites)
        .set({ status: 'accepted', acceptedByActorId: ctx.actorId, relationshipId: existing.id })
        .where(eq(contactInvites.id, invite.id));
      return { relationshipId: existing.id, idempotent: true };
    }
    if (existing && existing.state === 'blocked') {
      throw new ApiError(ApiErrorCodes.Forbidden, 'Contact is blocked');
    }

    const [actorAId, actorBId] = orderedPair(invite.createdByActorId, ctx.actorId);
    const relationshipId = newId<string>();
    const requestedEventId = newId<string>();
    await db.transaction(async (tx) => {
      await tx.insert(relationships).values({
        id: relationshipId,
        socialGraphId: invite.socialGraphId,
        actorAId,
        actorBId,
        state: 'accepted',
        initiatedBy: invite.createdByActorId,
      });
      await tx.insert(worldEvents).values([
        {
          id: requestedEventId,
          socialGraphId: invite.socialGraphId,
          type: 'friendship_requested',
          actorId: ctx.actorId,
          subjectActorIds: [invite.createdByActorId, ctx.actorId],
          payload: { inviteId: invite.id, via: 'invite_code' },
          visibilityPolicy: {
            participants: [invite.createdByActorId, ctx.actorId],
          },
          idempotencyKey: `friend_requested:invite:${invite.id}`,
        },
        {
          id: newId<string>(),
          socialGraphId: invite.socialGraphId,
          type: 'friendship_accepted',
          actorId: invite.createdByActorId,
          subjectActorIds: [invite.createdByActorId, ctx.actorId],
          payload: { inviteId: invite.id, via: 'invite_code' },
          visibilityPolicy: {
            participants: [invite.createdByActorId, ctx.actorId],
          },
          idempotencyKey: `friend_accepted:invite:${invite.id}`,
        },
      ]);
      await tx
        .update(contactInvites)
        .set({
          status: 'accepted',
          acceptedByActorId: ctx.actorId,
          relationshipId,
        })
        .where(eq(contactInvites.id, invite.id));
    });
    return { relationshipId, idempotent: false };
  });
}
