import type { FastifyInstance } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { worldEvents, syncCursor } from '../../db/schema.js';
import { decodeCursor, encodeCursor, INITIAL_SYNC_CURSOR } from '../services/sync-cursor.js';
import { requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';

/**
 * Delta sync endpoint per DOMAIN_ARCHITECTURE §13.
 *
 * The server returns a monotonically ordered envelope of upserts and
 * tombstones; the client advances its cursor only after a successful
 * commit to its local IndexedDB cache.
 *
 * Cursor format: opaque base64url-encoded JSON `{ "eventId": "uuid",
 * "occurredAt": "iso" }`. Sorting by `occurred_at ASC, id ASC` is
 * total even across clock skew and DST gaps; the JSON envelope keeps
 * the cursor opaque so future changes do not break older clients.
 */
export function registerSyncRoutes(app: FastifyInstance): void {
  app.get(
    '/v1/sync',
    { preHandler: requireAuth },
    async (request) => {
      const db = request.server.db as Database;
      const accountId = request.requestContext.accountId;
      const actorId = request.requestContext.actorId;
      const graphId = request.requestContext.socialGraphId;
      if (!accountId || !actorId || !graphId) {
        throw new ApiError(
          ApiErrorCodes.Forbidden,
          'No social graph bound to actor',
        );
      }

      // H4: query params are validated (aligned with the moments routes):
      // garbage cursors and out-of-range limits must fail with 422 instead
      // of silently producing a broken predicate or a 500 deep in the DB
      // layer.
      const query = z
        .object({
          cursor: z
            .string()
            .max(512)
            .regex(/^[A-Za-z0-9_-]+$/, 'cursor must be base64url')
            .optional(),
          limit: z.coerce.number().int().min(1).max(500).default(500),
        })
        .parse(request.query ?? {});
      const queryCursorState = query.cursor ? decodeCursor(query.cursor) : null;
      if (query.cursor && !queryCursorState) {
        throw new ApiError(
          ApiErrorCodes.ValidationFailed,
          'cursor is not a valid sync cursor',
        );
      }

      const rows = await db
        .select({ cursor: syncCursor.cursor })
        .from(syncCursor)
        .where(eq(syncCursor.accountId, accountId))
        .limit(1);
      const previousCursor = query.cursor ?? rows[0]?.cursor;
      const since = queryCursorState ?? decodeCursor(previousCursor);

      // C1 fix: bind the cursor as an ISO-8601 string with an explicit
      // ::timestamptz cast. Handing a JS `Date` instance to the raw sql
      // template bypasses Drizzle's column mappers, and the resulting
      // driver bind failure poisons the connection-level prepared
      // statement cache — the first /v1/sync call succeeds but every
      // later one on that connection fails. String + cast never hits
      // that path and keeps the comparison server-side.
      const baseWhere = since && previousCursor !== INITIAL_SYNC_CURSOR
        ? sql`(${worldEvents.occurredAt}, ${worldEvents.id}) > (${since.occurredAt}::timestamptz, ${since.eventId}::uuid)`
        : sql`TRUE`;

      // Hidden AI conversations are invisible to human sync: events bound to
      // one are dropped entirely (payload included) so no enumeration
      // identifier survives in the envelope.
      const notHiddenConversation = sql`(
        ${worldEvents.conversationId} IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM conversations hidden_conv
          WHERE hidden_conv.id = ${worldEvents.conversationId}
            AND (hidden_conv.type = 'hidden_ai_direct' OR hidden_conv.status <> 'active')
        )
      )`;

      // Participant-restricted events are private to the listed actors even
      // when those actors share a social graph. Graph-scoped/public events
      // keep the existing projection behavior.
      const visibleToActor = sql`(
        NOT (${worldEvents.visibilityPolicy} ? 'participants')
        OR ${worldEvents.visibilityPolicy}->'participants' ? ${actorId}
      )`;

      // Conversation events belong to the conversation's graph. An active
      // participant may have joined from another graph; unrelated actors in
      // the owning graph have no basis for receiving that event.
      const inAuthorizedScope = sql`(
        CASE WHEN ${worldEvents.visibilityPolicy} ? 'conversation' THEN EXISTS (
          SELECT 1 FROM conversations event_conv
          JOIN conversation_members cm ON cm.conversation_id = event_conv.id
          WHERE event_conv.id = ${worldEvents.conversationId}
            AND event_conv.id::text = ${worldEvents.visibilityPolicy}->>'conversation'
            AND event_conv.status = 'active'
            AND cm.actor_id = ${actorId}
            AND cm.status = 'active'
            AND (event_conv.type <> 'group' OR cm.joined_at <= ${worldEvents.occurredAt})
        ) ELSE ${worldEvents.socialGraphId} = ${graphId} END
      )`;

      const events = await db
        .select({
          id: worldEvents.id,
          socialGraphId: worldEvents.socialGraphId,
          type: worldEvents.type,
          actorId: worldEvents.actorId,
          subjectActorIds: worldEvents.subjectActorIds,
          conversationId: worldEvents.conversationId,
          momentId: worldEvents.momentId,
          payload: worldEvents.payload,
          visibilityPolicy: worldEvents.visibilityPolicy,
          // JS Date loses the last three digits of a PostgreSQL timestamp.
          // Keep the exact sort key for paging, not for the public event payload.
          occurredAt: sql<string>`to_char(${worldEvents.occurredAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          causedByEventId: worldEvents.causedByEventId,
          idempotencyKey: worldEvents.idempotencyKey,
        })
        .from(worldEvents)
        .where(
          and(
            baseWhere,
            notHiddenConversation,
            visibleToActor,
            inAuthorizedScope,
          ),
        )
        .orderBy(worldEvents.occurredAt, worldEvents.id)
        .limit(query.limit);

      const upserts = events.map((e) => ({
        table: 'world_events',
        id: e.id,
        payload: { ...e, occurredAt: new Date(e.occurredAt).toISOString() },
      }));

      const tombstones = events
        .filter((e) => isTombstone(e.type))
        .map((e) => ({
          table: 'world_events',
          id: e.id,
          deletedAt: new Date(e.occurredAt).toISOString(),
        }));

      const lastEvent = events.at(-1);
      const nextCursor = lastEvent
        ? encodeCursor(lastEvent.id, lastEvent.occurredAt)
        : (since && previousCursor ? previousCursor : INITIAL_SYNC_CURSOR);

      if (lastEvent) {
        try {
          await db
            .insert(syncCursor)
            .values({ accountId, cursor: nextCursor })
            .onConflictDoUpdate({
              target: syncCursor.accountId,
              set: { cursor: nextCursor, updatedAt: new Date() },
            });
        } catch (err) {
          request.log.warn({ err }, 'failed to persist sync cursor');
        }
      }

      return {
        cursor: nextCursor,
        upserts,
        tombstones,
        serverTime: new Date().toISOString(),
        hasMore: events.length === query.limit,
      };
    },
  );

}

function isTombstone(eventType: string): boolean {
  return (
    eventType === 'friendship_deleted' ||
    eventType === 'actor_blocked' ||
    eventType === 'group_left'
  );
}
