import type { FastifyInstance } from 'fastify';
import { and, desc, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import {
  actorReports,
  actors,
  relationshipPreferences,
  relationships,
  worldEvents,
} from '../../db/schema.js';
import { requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { newId } from '../../shared/contracts/ids.js';
import {
  ensureSameTemplateIdentityLink,
  findRelationship,
  orderedPair,
  requireHumanActor,
  resolveCanonicalActorId,
} from './social-identity.js';
import { registerSocialInviteRoutes } from './social-invites.js';

export { ensureSameTemplateIdentityLink, findRelationship, orderedPair, requireHumanActor, resolveCanonicalActorId };
export { generateInviteCode, INVITE_TTL_MS } from './social-invites.js';

/**
 * P1 human friend completeness endpoints (WEB_IMPLEMENTATION §23 P1,
 * DEMO_EXPERIENCE §6):
 *   - invite links/codes: create, list, revoke, redeem (single-use,
 *     expiring; redemption creates an accepted human friendship);
 *   - block/unblock: distinct from unfriend — block severs and prevents
 *     re-contact; unfriend only ends the friendship;
 *   - report: moderation-internal record, never a public event;
 *   - same-template identity link resolution for public projections.
 */

const DEFAULT_GRAPH_ID = '00000000-0000-0000-0000-000000000001';

export function registerSocialRoutes(app: FastifyInstance): void {
  /* ----------------------------- relationships ---------------------------- */

  app.get('/v1/relationships', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const actorId = request.requestContext.actorId;
    const graphId = request.requestContext.socialGraphId;
    if (!actorId || !graphId) {
      throw new ApiError(ApiErrorCodes.Forbidden, 'No social graph bound to actor');
    }
    const items = await db
      .select()
      .from(relationships)
      .where(
        and(
          eq(relationships.socialGraphId, graphId),
          or(
            eq(relationships.actorAId, actorId),
            eq(relationships.actorBId, actorId),
          ),
        ),
      )
      .orderBy(desc(relationships.updatedAt))
      .limit(200);
    return { items };
  });

  app.post(
    '/v1/relationships/:id/decision',
    { preHandler: requireAuth },
    async (request) => {
      const db = request.server.db as Database;
      const ctx = await requireHumanActor(db, request.requestContext.actorId);
      const params = z.object({ id: z.guid() }).parse(request.params);
      const body = z
        .object({ action: z.enum(['delete', 'block', 'unblock']) })
        .parse(request.body);

      const [existing] = await db
        .select()
        .from(relationships)
        .where(eq(relationships.id, params.id))
        .limit(1);
      if (
        !existing ||
        existing.socialGraphId !== ctx.socialGraphId ||
        (existing.actorAId !== ctx.actorId && existing.actorBId !== ctx.actorId)
      ) {
        throw new ApiError(ApiErrorCodes.NotFound, 'Relationship not found');
      }
      const peerId =
        existing.actorAId === ctx.actorId ? existing.actorBId : existing.actorAId;
      const now = new Date();

      if (body.action === 'block') {
        if (existing.state === 'blocked') {
          return { id: existing.id, state: 'blocked', idempotent: true };
        }
        await db.transaction(async (tx) => {
          await tx
            .update(relationships)
            .set({ state: 'blocked', updatedAt: now })
            .where(eq(relationships.id, existing.id));
          await tx.insert(worldEvents).values({
            id: newId<string>(),
            socialGraphId: ctx.socialGraphId || DEFAULT_GRAPH_ID,
            type: 'actor_blocked',
            actorId: ctx.actorId,
            subjectActorIds: [ctx.actorId, peerId],
            payload: { blockedActorId: peerId },
            visibilityPolicy: { participants: [ctx.actorId] },
            idempotencyKey: `actor_blocked:${ctx.actorId}:${peerId}:${now.getTime()}`,
          });
        });
        return { id: existing.id, state: 'blocked', idempotent: false };
      }

      if (body.action === 'unblock') {
        if (existing.state !== 'blocked') {
          return { id: existing.id, state: existing.state, idempotent: true };
        }
        await db.transaction(async (tx) => {
          await tx
            .update(relationships)
            .set({ state: 'deleted', updatedAt: now })
            .where(eq(relationships.id, existing.id));
          await tx.insert(worldEvents).values({
            id: newId<string>(),
            socialGraphId: ctx.socialGraphId || DEFAULT_GRAPH_ID,
            type: 'relationship_changed',
            actorId: ctx.actorId,
            subjectActorIds: [ctx.actorId, peerId],
            payload: { from: 'blocked', to: 'deleted' },
            visibilityPolicy: { participants: [ctx.actorId] },
            idempotencyKey: `actor_unblocked:${ctx.actorId}:${peerId}:${now.getTime()}`,
          });
        });
        return { id: existing.id, state: 'deleted', idempotent: false };
      }

      // action === 'delete'
      if (existing.state === 'deleted') {
        return { id: existing.id, state: 'deleted', idempotent: true };
      }
      if (existing.state === 'blocked') {
        throw new ApiError(
          ApiErrorCodes.ValidationFailed,
          'Unblock before unfriending; blocking is a separate action',
        );
      }
      await db.transaction(async (tx) => {
        await tx
          .update(relationships)
          .set({ state: 'deleted', updatedAt: now })
          .where(eq(relationships.id, existing.id));
        await tx.insert(worldEvents).values({
          id: newId<string>(),
          socialGraphId: ctx.socialGraphId || DEFAULT_GRAPH_ID,
          type: 'friendship_deleted',
          actorId: ctx.actorId,
          subjectActorIds: [ctx.actorId, peerId],
          payload: { formerState: existing.state },
          visibilityPolicy: { participants: [ctx.actorId, peerId] },
          idempotencyKey: `friendship_deleted:${ctx.actorId}:${peerId}:${now.getTime()}`,
        });
      });
      return { id: existing.id, state: 'deleted', idempotent: false };
    },
  );

  app.patch(
    '/v1/relationships/:id/preference',
    { preHandler: requireAuth },
    async (request) => {
      const db = request.server.db as Database;
      const ctx = await requireHumanActor(db, request.requestContext.actorId);
      const params = z.object({ id: z.guid() }).parse(request.params);
      const body = z
        .object({ privateRemark: z.string().max(80) })
        .parse(request.body);

      const [existing] = await db
        .select()
        .from(relationships)
        .where(eq(relationships.id, params.id))
        .limit(1);
      if (
        !existing ||
        existing.socialGraphId !== ctx.socialGraphId ||
        (existing.actorAId !== ctx.actorId && existing.actorBId !== ctx.actorId)
      ) {
        throw new ApiError(ApiErrorCodes.NotFound, 'Relationship not found');
      }

      await db
        .insert(relationshipPreferences)
        .values({
          relationshipId: existing.id,
          ownerActorId: ctx.actorId,
          privateRemark: body.privateRemark,
        })
        .onConflictDoUpdate({
          target: relationshipPreferences.relationshipId,
          set: {
            ownerActorId: ctx.actorId,
            privateRemark: body.privateRemark,
          },
        });
      return { id: existing.id, privateRemark: body.privateRemark };
    },
  );

  /* ------------------------------ invite links ----------------------------- */

  registerSocialInviteRoutes(app);

  /* --------------------------- block / report ------------------------------ */

  app.post('/v1/actors/:actorId/block', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ actorId: z.guid() }).parse(request.params);
    if (params.actorId === ctx.actorId) {
      throw new ApiError(ApiErrorCodes.ValidationFailed, 'Cannot block yourself');
    }
    const [target] = await db
      .select({ id: actors.id })
      .from(actors)
      .where(eq(actors.id, params.actorId))
      .limit(1);
    if (!target) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Actor not found');
    }
    const [actorAId, actorBId] = orderedPair(ctx.actorId, params.actorId);
    const now = new Date();
    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: relationships.id, state: relationships.state })
        .from(relationships)
        .where(
          and(
            eq(relationships.actorAId, actorAId),
            eq(relationships.actorBId, actorBId),
          ),
        )
        .limit(1);
      if (existing) {
        if (existing.state === 'blocked') {
          return;
        }
        await tx
          .update(relationships)
          .set({ state: 'blocked', updatedAt: now })
          .where(eq(relationships.id, existing.id));
      } else {
        await tx.insert(relationships).values({
          id: newId<string>(),
          socialGraphId: ctx.socialGraphId || DEFAULT_GRAPH_ID,
          actorAId,
          actorBId,
          state: 'blocked',
          initiatedBy: ctx.actorId,
        });
      }
      await tx.insert(worldEvents).values({
        id: newId<string>(),
        socialGraphId: ctx.socialGraphId || DEFAULT_GRAPH_ID,
        type: 'actor_blocked',
        actorId: ctx.actorId,
        subjectActorIds: [ctx.actorId, params.actorId],
        payload: { blockedActorId: params.actorId },
        visibilityPolicy: { participants: [ctx.actorId] },
        idempotencyKey: `actor_blocked:${ctx.actorId}:${params.actorId}:${now.getTime()}`,
      });
    });
    return { ok: true, blockedActorId: params.actorId };
  });

  app.delete('/v1/actors/:actorId/block', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ actorId: z.guid() }).parse(request.params);
    const [actorAId, actorBId] = orderedPair(ctx.actorId, params.actorId);
    const [existing] = await db
      .select({ id: relationships.id, state: relationships.state })
      .from(relationships)
      .where(
        and(
          eq(relationships.actorAId, actorAId),
          eq(relationships.actorBId, actorBId),
        ),
      )
      .limit(1);
    if (!existing || existing.state !== 'blocked') {
      return { ok: true, idempotent: true };
    }
    // Unblock severs the friendship (state deleted); re-request is allowed.
    const now = new Date();
    await db.transaction(async (tx) => {
      await tx
        .update(relationships)
        .set({ state: 'deleted', updatedAt: now })
        .where(eq(relationships.id, existing.id));
      await tx.insert(worldEvents).values({
        id: newId<string>(),
        socialGraphId: ctx.socialGraphId || DEFAULT_GRAPH_ID,
        type: 'relationship_changed',
        actorId: ctx.actorId,
        subjectActorIds: [ctx.actorId, params.actorId],
        payload: { from: 'blocked', to: 'deleted' },
        visibilityPolicy: { participants: [ctx.actorId] },
        idempotencyKey: `actor_unblocked:${ctx.actorId}:${params.actorId}`,
      });
    });
    return { ok: true, idempotent: false };
  });

  app.post('/v1/actors/:actorId/report', { preHandler: requireAuth }, async (request, reply) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ actorId: z.guid() }).parse(request.params);
    const body = z
      .object({
        reason: z.enum(['spam', 'harassment', 'inappropriate', 'other']),
        details: z.string().max(1000).optional(),
      })
      .parse(request.body);
    if (params.actorId === ctx.actorId) {
      throw new ApiError(ApiErrorCodes.ValidationFailed, 'Cannot report yourself');
    }
    const [target] = await db
      .select({ id: actors.id })
      .from(actors)
      .where(eq(actors.id, params.actorId))
      .limit(1);
    if (!target) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Actor not found');
    }
    await db.insert(actorReports).values({
      id: newId<string>(),
      socialGraphId: ctx.socialGraphId || DEFAULT_GRAPH_ID,
      reporterActorId: ctx.actorId,
      reportedActorId: params.actorId,
      reason: body.reason,
      details: body.details ?? null,
    });
    reply.code(201);
    return { ok: true };
  });

  /* ------------------------------- unfriend -------------------------------- */

  app.delete('/v1/actors/:actorId/friend', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ actorId: z.guid() }).parse(request.params);
    const [actorAId, actorBId] = orderedPair(ctx.actorId, params.actorId);
    const [existing] = await db
      .select({ id: relationships.id, state: relationships.state })
      .from(relationships)
      .where(
        and(
          eq(relationships.actorAId, actorAId),
          eq(relationships.actorBId, actorBId),
        ),
      )
      .limit(1);
    if (!existing) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Friendship not found');
    }
    if (existing.state === 'deleted') {
      return { ok: true, state: 'deleted', idempotent: true };
    }
    if (existing.state === 'blocked') {
      throw new ApiError(
        ApiErrorCodes.ValidationFailed,
        'Unblock before unfriending; blocking is a separate action',
      );
    }
    await db
      .update(relationships)
      .set({ state: 'deleted', updatedAt: new Date() })
      .where(eq(relationships.id, existing.id));
    await db.insert(worldEvents).values({
      id: newId<string>(),
      socialGraphId: ctx.socialGraphId || DEFAULT_GRAPH_ID,
      type: 'friendship_deleted',
      actorId: ctx.actorId,
      subjectActorIds: [ctx.actorId, params.actorId],
      payload: { formerState: existing.state },
      visibilityPolicy: { participants: [ctx.actorId, params.actorId] },
      idempotencyKey: `friendship_deleted:${ctx.actorId}:${params.actorId}:${Date.now()}`,
    });
    return { ok: true, state: 'deleted', idempotent: false };
  });
}
