import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, desc, eq, gt } from 'drizzle-orm';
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
        expired: row.expiresAt.getTime() <= Date.now(),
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

    const normalizedCode = body.code.trim().toUpperCase();
    const requestedEventId = newId<string>();
    const acceptedEventId = newId<string>();

    return db.transaction(async (tx) => {
      const now = new Date();
      const [current] = await tx
        .select()
        .from(contactInvites)
        .where(eq(contactInvites.code, normalizedCode))
        .limit(1);
      if (!current) {
        throw new ApiError(ApiErrorCodes.NotFound, 'Invite code not found');
      }
      if (current.createdByActorId === ctx.actorId) {
        throw new ApiError(
          ApiErrorCodes.ValidationFailed,
          'Cannot redeem your own invite code',
        );
      }
      if (current.status === 'accepted') {
        if (current.acceptedByActorId === ctx.actorId) {
          // Idempotent re-redeem by the same human.
          return { relationshipId: current.relationshipId, idempotent: true };
        }
        throw new ApiError(ApiErrorCodes.Conflict, 'Invite code already used');
      }
      if (current.status !== 'pending' || current.expiresAt.getTime() <= now.getTime()) {
        throw new ApiError(ApiErrorCodes.Conflict, 'Invite code is not redeemable');
      }

      const existing = await findRelationship(
        tx as unknown as Database,
        current.createdByActorId,
        ctx.actorId,
      );
      if (existing && existing.state === 'blocked') {
        throw new ApiError(ApiErrorCodes.Forbidden, 'Contact is blocked');
      }

      const claimInvite = async (
        relationshipId: string | null,
      ): Promise<{ id: string } | null> => {
        const [claimed] = await tx
          .update(contactInvites)
          .set({
            status: 'accepted',
            acceptedByActorId: ctx.actorId,
            ...(relationshipId ? { relationshipId } : {}),
          })
          .where(
            and(
              eq(contactInvites.id, current.id),
              eq(contactInvites.status, 'pending'),
              gt(contactInvites.expiresAt, now),
            ),
          )
          .returning({ id: contactInvites.id });
        return claimed ?? null;
      };

      const emitInviteWorldEvents = async (): Promise<void> => {
        await tx
          .insert(worldEvents)
          .values([
            {
              id: requestedEventId,
              socialGraphId: current.socialGraphId,
              type: 'friendship_requested',
              actorId: ctx.actorId,
              subjectActorIds: [current.createdByActorId, ctx.actorId],
              payload: { inviteId: current.id, via: 'invite_code' },
              visibilityPolicy: {
                participants: [current.createdByActorId, ctx.actorId],
              },
              idempotencyKey: `friend_requested:invite:${current.id}`,
            },
            {
              id: acceptedEventId,
              socialGraphId: current.socialGraphId,
              type: 'friendship_accepted',
              actorId: current.createdByActorId,
              subjectActorIds: [current.createdByActorId, ctx.actorId],
              payload: { inviteId: current.id, via: 'invite_code' },
              visibilityPolicy: {
                participants: [current.createdByActorId, ctx.actorId],
              },
              idempotencyKey: `friend_accepted:invite:${current.id}`,
            },
          ])
          .onConflictDoNothing();
      };

      if (existing && existing.state === 'accepted') {
        const claimed = await claimInvite(existing.id);
        if (!claimed) {
          const [raced] = await tx
            .select()
            .from(contactInvites)
            .where(eq(contactInvites.id, current.id))
            .limit(1);
          if (raced?.status === 'accepted' && raced.acceptedByActorId === ctx.actorId) {
            return { relationshipId: raced.relationshipId, idempotent: true };
          }
          throw new ApiError(ApiErrorCodes.Conflict, 'Invite code is not redeemable');
        }
        await emitInviteWorldEvents();
        return { relationshipId: existing.id, idempotent: true };
      }

      // Claim the pending invite via atomic CAS before mutating/inserting relationships
      // so concurrent losers never alter relationship state.
      const claimed = await claimInvite(null);
      if (!claimed) {
        const [raced] = await tx
          .select()
          .from(contactInvites)
          .where(eq(contactInvites.id, current.id))
          .limit(1);
        if (raced?.status === 'accepted' && raced.acceptedByActorId === ctx.actorId) {
          return { relationshipId: raced.relationshipId, idempotent: true };
        }
        throw new ApiError(ApiErrorCodes.Conflict, 'Invite code is not redeemable');
      }

      // Re-check relationship state inside the transaction after winning the CAS claim.
      const latestRel = await findRelationship(
        tx as unknown as Database,
        current.createdByActorId,
        ctx.actorId,
      );
      if (latestRel && latestRel.state === 'blocked') {
        throw new ApiError(ApiErrorCodes.Forbidden, 'Contact is blocked');
      }

      const [actorAId, actorBId] = orderedPair(current.createdByActorId, ctx.actorId);
      let relationshipId: string;
      if (latestRel) {
        relationshipId = latestRel.id;
        await tx
          .update(relationships)
          .set({
            state: 'accepted',
            initiatedBy: current.createdByActorId,
            updatedAt: now,
          })
          .where(eq(relationships.id, latestRel.id));
      } else {
        relationshipId = newId<string>();
        await tx.insert(relationships).values({
          id: relationshipId,
          socialGraphId: current.socialGraphId,
          actorAId,
          actorBId,
          state: 'accepted',
          initiatedBy: current.createdByActorId,
        });
      }

      await tx
        .update(contactInvites)
        .set({ relationshipId })
        .where(eq(contactInvites.id, current.id));

      await emitInviteWorldEvents();

      return { relationshipId, idempotent: false };
    });
  });
}
