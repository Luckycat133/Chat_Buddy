import type { FastifyInstance } from 'fastify';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { proactiveIntents, worldEvents } from '../../db/schema.js';
import { requireActorId, requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { newId } from '../../shared/contracts/ids.js';
import { ProactiveStatus } from '../../shared/contracts/enums.js';
import { parseQuietHoursPolicy, shiftOutOfQuietHours } from '../workers/quiet-hours.js';
import { lockContactActors, requireActiveContact, singleRelationship } from '../services/contact-relationships.js';
import { contactAccountsActive, readContactPreference } from '../services/contact-accounts.js';
import { clearedClaim } from '../services/proactive-control.js';

const publicIntent = {
  id: proactiveIntents.id,
  sourceActorId: proactiveIntents.sourceActorId,
  targetActorId: proactiveIntents.targetActorId,
  status: proactiveIntents.status,
  reason: proactiveIntents.reason,
  desiredEffect: proactiveIntents.desiredEffect,
  notBefore: proactiveIntents.notBefore,
  expiresAt: proactiveIntents.expiresAt,
  createdAt: proactiveIntents.createdAt,
};

/** No privateContext, dedupe token, or worker-lease metadata in public projections. */
export function registerProactiveRoutes(app: FastifyInstance): void {
  app.post('/v1/proactive-intents', { preHandler: requireAuth }, async (request, reply) => {
    const body = z.object({
      targetActorId: z.guid().transform(id => id.toLowerCase()),
      sourceEventId: z.guid(),
      reason: z.string().min(1).max(800).refine(s => !s.includes('\u0000')),
      desiredEffect: z.string().max(800).refine(s => !s.includes('\u0000')),
      notBefore: z.string().datetime(),
      expiresAt: z.string().datetime(),
      priority: z.number().int().min(0).max(100).default(50),
      dedupeKey: z.string().min(8).max(128).refine(s => !s.includes('\u0000')),
      quietHoursPolicy: z.record(z.string(), z.unknown()).optional(),
      privateContext: z.record(z.string(), z.unknown()).optional(),
    }).parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    if (actorId === body.targetActorId) throw new ApiError(ApiErrorCodes.ValidationFailed, 'Cannot schedule contact with yourself');
    const expiry = new Date(body.expiresAt);
    if (expiry <= new Date(body.notBefore)) throw new ApiError(ApiErrorCodes.ValidationFailed, 'expiresAt must be after notBefore');

    const result = await db.transaction(async tx => {
      const pair = and(eq(proactiveIntents.sourceActorId, actorId),
        eq(proactiveIntents.targetActorId, body.targetActorId), eq(proactiveIntents.dedupeKey, body.dedupeKey));
      const [prior] = await tx.select({ id: proactiveIntents.id }).from(proactiveIntents).where(pair);
      if (prior) return { id: prior.id, deduped: true }; // A receipt, not fresh contact.

      if (!(await contactAccountsActive(tx, [actorId, body.targetActorId], true))) {
        throw new ApiError(ApiErrorCodes.Forbidden, 'Actor unavailable');
      }
      const locked = await lockContactActors(tx, [actorId, body.targetActorId]);
      requireActiveContact(locked.get(actorId));
      requireActiveContact(locked.get(body.targetActorId));
      const [raced] = await tx.select({ id: proactiveIntents.id }).from(proactiveIntents).where(pair);
      if (raced) return { id: raced.id, deduped: true };
      const relationship = await singleRelationship(tx, actorId, body.targetActorId);
      if (relationship?.state === 'blocked') throw new ApiError(ApiErrorCodes.ActorBlocked, 'Contact is blocked');
      if (relationship?.state !== 'accepted') throw new ApiError(ApiErrorCodes.Forbidden, 'Accepted friendship required');
      const preference = await readContactPreference(tx, relationship.id, body.targetActorId);
      if (preference?.allowDirectMessage === false || preference?.allowProactiveMessage === false) {
        throw new ApiError(ApiErrorCodes.Forbidden, 'Proactive contact disabled');
      }
      const due = shiftOutOfQuietHours(new Date(body.notBefore), parseQuietHoursPolicy(body.quietHoursPolicy));
      if (!due || due >= expiry) throw new ApiError(ApiErrorCodes.ValidationFailed, 'No sendable time before expiration');

      const id = newId<string>();
      const [inserted] = await tx.insert(proactiveIntents).values({
        id, sourceActorId: actorId, targetActorId: body.targetActorId, sourceEventId: body.sourceEventId,
        reason: body.reason, desiredEffect: body.desiredEffect, notBefore: due, expiresAt: expiry,
        priority: body.priority, dedupeKey: body.dedupeKey, quietHoursPolicy: body.quietHoursPolicy ?? {},
        privateContext: body.privateContext ?? {}, status: ProactiveStatus.Pending,
      }).onConflictDoNothing({
        target: [proactiveIntents.sourceActorId, proactiveIntents.targetActorId, proactiveIntents.dedupeKey],
      }).returning({ id: proactiveIntents.id });
      if (!inserted) {
        const [existing] = await tx.select({ id: proactiveIntents.id }).from(proactiveIntents).where(pair);
        if (!existing) throw new ApiError(ApiErrorCodes.Conflict, 'Intent changed; retry');
        return { id: existing.id, deduped: true };
      }
      await tx.insert(worldEvents).values({
        id: newId<string>(), socialGraphId: locked.get(actorId)!.socialGraphId,
        type: 'proactive_intent_created', actorId,
        subjectActorIds: [body.targetActorId],
        payload: { intentId: id, dedupeKey: body.dedupeKey },
        visibilityPolicy: { participants: [actorId, body.targetActorId] },
        occurredAt: new Date(), idempotencyKey: `proactive_intent_created:${id}`,
      });
      return { id, deduped: false };
    }, { isolationLevel: 'read committed' });
    reply.code(result.deduped ? 200 : 201);
    return result;
  });

  app.get('/v1/proactive-intents/:id', { preHandler: requireAuth }, async request => {
    const db = request.server.db as Database;
    const params = z.object({ id: z.guid() }).parse(request.params);
    const actorId = requireActorId(request);
    const [row] = await db.select(publicIntent).from(proactiveIntents).where(eq(proactiveIntents.id, params.id));
    if (!row) throw new ApiError(ApiErrorCodes.NotFound, 'Intent not found');
    if (row.sourceActorId !== actorId && row.targetActorId !== actorId) throw new ApiError(ApiErrorCodes.Forbidden, 'Only source or target may inspect the intent');
    const { sourceActorId: _source, targetActorId: _target, ...receipt } = row;
    return receipt;
  });

  app.get('/v1/proactive-intents/due', { preHandler: requireAuth }, async request => {
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    const items = await db.select(publicIntent).from(proactiveIntents).where(and(
      eq(proactiveIntents.targetActorId, actorId), eq(proactiveIntents.status, ProactiveStatus.Pending),
      sql`${proactiveIntents.notBefore} <= now()`, sql`${proactiveIntents.expiresAt} > now()`,
    )).orderBy(asc(proactiveIntents.notBefore), asc(proactiveIntents.id)).limit(50);
    return { items };
  });

  app.post('/v1/proactive-intents/:id/cancel', { preHandler: requireAuth }, async request => {
    const db = request.server.db as Database;
    const params = z.object({ id: z.guid() }).parse(request.params);
    const actorId = requireActorId(request);
    return db.transaction(async tx => {
      const [intent] = await tx.select({
        id: proactiveIntents.id, status: proactiveIntents.status,
        sourceActorId: proactiveIntents.sourceActorId, targetActorId: proactiveIntents.targetActorId,
      }).from(proactiveIntents).where(eq(proactiveIntents.id, params.id)).for('update');
      if (!intent) throw new ApiError(ApiErrorCodes.NotFound, 'Intent not found');
      if (intent.sourceActorId !== actorId && intent.targetActorId !== actorId) {
        throw new ApiError(ApiErrorCodes.Forbidden, 'Only source or target may cancel');
      }
      if (intent.status !== ProactiveStatus.Pending && intent.status !== ProactiveStatus.Claimed) {
        return { id: intent.id, status: intent.status, idempotent: true };
      }
      const [cancelled] = await tx.update(proactiveIntents).set({ status: ProactiveStatus.Cancelled, ...clearedClaim }).where(and(
        eq(proactiveIntents.id, intent.id), inArray(proactiveIntents.status, [ProactiveStatus.Pending, ProactiveStatus.Claimed]),
        or(eq(proactiveIntents.sourceActorId, actorId), eq(proactiveIntents.targetActorId, actorId)),
      )).returning({ status: proactiveIntents.status });
      return { id: intent.id, status: cancelled!.status };
    }, { isolationLevel: 'read committed' });
  });
}
