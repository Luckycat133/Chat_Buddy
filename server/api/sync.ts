import type { FastifyInstance } from 'fastify';
import { and, desc, eq, gt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { worldEventPublications, worldEventPublicationState, worldEvents } from '../../db/schema.js';
import { decodeCursor, encodePublishedCursor, INITIAL_SYNC_CURSOR, openPublishedPosition } from '../services/sync-cursor.js';
import { publishSyncEvents, syncEventScope } from '../services/sync-publication.js';
import { serverEnv } from '../config.js';
import { requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';

/**
 * Delta sync per DOMAIN_ARCHITECTURE §13. Only committed events receive a
 * monotonically allocated publication position. Display/occurrence time is
 * unchanged, but a late commit can never appear behind a published cursor.
 * The client advances only after its own successful cache commit.
 *
 * Legacy event-time cursors keep their exact pre-cutover boundary; no
 * implicit replay, cache reset or account-wide server cursor is introduced.
 * Subsequent nonempty pages return an opaque, account-bound position.
 */
export function registerSyncRoutes(app: FastifyInstance): void {
  app.get(
    '/v1/sync',
    { preHandler: requireAuth },
    async (request) => {
      const db = request.server.db as Database;
      const { accountId, actorId, socialGraphId: graphId } = request.requestContext;
      if (!accountId || !actorId || !graphId) {
        throw new ApiError(
          ApiErrorCodes.Forbidden,
          'No social graph bound to actor',
        );
      }

      const query = z.object({
        cursor: z.string().max(512).regex(/^[A-Za-z0-9_-]+$/, 'cursor must be base64url').optional(),
        limit: z.coerce.number().int().min(1).max(500).default(500),
      }).parse(request.query ?? {});
      const since = decodeCursor(query.cursor);
      if (query.cursor && !since) throw invalidCursor();

      const [state] = await db.select().from(worldEventPublicationState)
        .where(eq(worldEventPublicationState.id, 1));
      if (!state) throw new Error('Sync publication state unavailable');
      const owner = { accountId, actorId, graphId, epoch: state.epoch };
      const secret = serverEnv().SESSION_SIGNING_KEY;
      let position = 0n;
      if (since?.version === 2) {
        const decoded = openPublishedPosition(since, owner, secret);
        if (decoded === null || decoded > state.lastPosition) throw invalidCursor();
        position = decoded;
      }

      // Internal delivery metadata is safely assigned before the projection.
      // This transaction never holds client/auth locks or waits on a writer
      // to commit an event. Other publishers cannot overtake each other.
      await publishSyncEvents(db, actorId, graphId, query.limit);
      const scope = syncEventScope(actorId, graphId);
      const page = await db.transaction(async tx => {
        let after = position;
        if (since?.version === 1 && query.cursor !== INITIAL_SYNC_CURSOR) {
          // Backfill is ordered exactly as the old API, including PostgreSQL
          // microseconds. Post-upgrade rows all lie above this fixed boundary
          // even when their occurred_at is older than the legacy cursor.
          const [legacy] = await tx.select({ position: worldEventPublications.position })
            .from(worldEventPublications)
            .where(and(
              lte(worldEventPublications.position, state.legacyCutoverPosition),
              sql`(${worldEventPublications.occurredAt}, ${worldEventPublications.eventId}) <= (${since.occurredAt}::timestamptz, ${since.eventId}::uuid)`,
            ))
            .orderBy(desc(worldEventPublications.occurredAt), desc(worldEventPublications.eventId))
            .limit(1);
          after = legacy?.position ?? 0n;
        }
        return tx.select({
          position: worldEventPublications.position,
          id: worldEvents.id,
          socialGraphId: worldEvents.socialGraphId,
          type: worldEvents.type,
          actorId: worldEvents.actorId,
          subjectActorIds: worldEvents.subjectActorIds,
          conversationId: worldEvents.conversationId,
          momentId: worldEvents.momentId,
          payload: worldEvents.payload,
          visibilityPolicy: worldEvents.visibilityPolicy,
          // Keep exact timestamp precision in the cursor while preserving
          // the existing millisecond public event representation.
          occurredAt: sql<string>`to_char(${worldEvents.occurredAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          causedByEventId: worldEvents.causedByEventId,
          idempotencyKey: worldEvents.idempotencyKey,
        }).from(worldEventPublications)
          .innerJoin(worldEvents, eq(worldEvents.id, worldEventPublications.eventId))
          .where(and(gt(worldEventPublications.position, after), scope))
          .orderBy(worldEventPublications.position)
          .limit(query.limit + 1);
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

      const events = page.slice(0, query.limit);
      const upserts = events.map(({ position: _internalPosition, ...event }) => ({
        table: 'world_events',
        id: event.id,
        payload: { ...event, occurredAt: new Date(event.occurredAt).toISOString() },
      }));

      const tombstones = events.filter(e => isTombstone(e.type)).map(e => ({
        table: 'world_events',
        id: e.id,
        deletedAt: new Date(e.occurredAt).toISOString(),
      }));

      const last = events.at(-1);
      let cursor = query.cursor ?? INITIAL_SYNC_CURSOR;
      if (last) {
        if (last.position === null) throw new Error('Unpublished sync event');
        cursor = encodePublishedCursor({ eventId: last.id, occurredAt: last.occurredAt }, last.position, owner, secret);
      }

      return {
        cursor,
        upserts,
        tombstones,
        serverTime: new Date().toISOString(),
        hasMore: page.length > query.limit,
      };
    },
  );
}

function invalidCursor() {
  return new ApiError(ApiErrorCodes.ValidationFailed,
    'Invalid or expired sync cursor; restart explicitly without a cursor');
}

function isTombstone(eventType: string): boolean {
  return eventType === 'friendship_deleted' || eventType === 'actor_blocked' || eventType === 'group_left';
}
