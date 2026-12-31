import type { FastifyInstance } from 'fastify';
import { and, desc, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { actorReports, actors, proactiveIntents, relationshipPreferences, relationships } from '../../db/schema.js';
import { requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { newId } from '../../shared/contracts/ids.js';
import { requireHumanActor } from './social-identity.js';
import { changeRelationship, lockContactActors } from '../services/contact-relationships.js';
import { cancelOutstandingProactive } from '../services/proactive-control.js';
import { revokeOrdinaryContactReplies } from '../services/reply-turn-registry.js';
import { registerSocialInviteRoutes } from './social-invites.js';

export {
  ensureSameTemplateIdentityLink,
  findRelationship,
  orderedPair,
  requireHumanActor,
  resolveCanonicalActorId,
} from './social-identity.js';

export function registerSocialRoutes(app: FastifyInstance): void {
  registerSocialInviteRoutes(app);

  app.get('/v1/relationships', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const actorId = request.requestContext.actorId;
    if (!actorId) throw new ApiError(ApiErrorCodes.Forbidden, 'No actor bound to session');
    const items = await db.select().from(relationships)
      .where(or(eq(relationships.actorAId, actorId), eq(relationships.actorBId, actorId)))
      .orderBy(desc(relationships.updatedAt), desc(relationships.id)).limit(200);
    return { items };
  });

  app.post('/v1/relationships/:id/decision', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ id: z.guid() }).parse(request.params);
    const body = z.object({ action: z.enum(['delete', 'block', 'unblock']) }).parse(request.body);
    return changeRelationship(db, { actorId: ctx.actorId, relationshipId: params.id, action: body.action });
  });

  app.patch('/v1/relationships/:id/preference', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ id: z.guid() }).parse(request.params);
    const body = z.object({
      privateRemark: z.string().max(80).refine(v => !v.includes('\u0000')).optional(),
      allowDirectMessage: z.boolean().optional(),
      allowProactiveMessage: z.boolean().optional(),
    }).refine(values => Object.values(values).some(v => v !== undefined), 'A preference is required').parse(request.body);
    const [hint] = await db.select().from(relationships).where(eq(relationships.id, params.id));
    if (!hint || (hint.actorAId !== ctx.actorId && hint.actorBId !== ctx.actorId)) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Relationship not found');
    }
    const peerId = hint.actorAId === ctx.actorId ? hint.actorBId : hint.actorAId;
    const result = await db.transaction(async tx => {
      await lockContactActors(tx, [ctx.actorId, peerId]);
      const [existing] = await tx.select().from(relationships).where(eq(relationships.id, hint.id));
      if (!existing) throw new ApiError(ApiErrorCodes.NotFound, 'Relationship not found');
      await tx.insert(relationshipPreferences).values({
        relationshipId: existing.id, ownerActorId: ctx.actorId, ...body,
      }).onConflictDoUpdate({
        target: [relationshipPreferences.relationshipId, relationshipPreferences.ownerActorId],
        set: body,
      });
      if (body.allowDirectMessage === false || body.allowProactiveMessage === false) {
        await cancelOutstandingProactive(tx, and(
          eq(proactiveIntents.sourceActorId, peerId), eq(proactiveIntents.targetActorId, ctx.actorId),
        ));
      }
      return { id: existing.id, ...body };
    }, { isolationLevel: 'read committed' });
    if (body.allowDirectMessage === false) revokeOrdinaryContactReplies(db, ctx.actorId, peerId, true);
    return result;
  });

  app.post('/v1/actors/:actorId/block', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ actorId: z.guid().transform(id => id.toLowerCase()) }).parse(request.params);
    await changeRelationship(db, { actorId: ctx.actorId, peerId: params.actorId, action: 'block' });
    return { ok: true, blockedActorId: params.actorId };
  });

  app.delete('/v1/actors/:actorId/block', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ actorId: z.guid().transform(id => id.toLowerCase()) }).parse(request.params);
    const result = await changeRelationship(db, { actorId: ctx.actorId, peerId: params.actorId, action: 'unblock' });
    return { ok: true, idempotent: result.idempotent };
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
      socialGraphId: ctx.socialGraphId,
      reporterActorId: ctx.actorId,
      reportedActorId: params.actorId,
      reason: body.reason,
      details: body.details ?? null,
    });
    reply.code(201);
    return { ok: true };
  });

  app.delete('/v1/actors/:actorId/friend', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const ctx = await requireHumanActor(db, request.requestContext.actorId);
    const params = z.object({ actorId: z.guid().transform(id => id.toLowerCase()) }).parse(request.params);
    const result = await changeRelationship(db, { actorId: ctx.actorId, peerId: params.actorId, action: 'delete' });
    return { ok: true, state: result.state, idempotent: result.idempotent };
  });
}
