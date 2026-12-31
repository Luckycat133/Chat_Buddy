import type { FastifyInstance } from 'fastify';
import { desc, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { friendRequests } from '../../db/schema.js';
import { requireActorId, requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { createFriendRequest, decideFriendRequest } from '../services/friend-requests.js';

/** Friend requests use the same transition service as the character runtime. */
export function registerFriendRequestRoutes(app: FastifyInstance): void {
  app.post('/v1/friend-requests', { preHandler: requireAuth }, async (request, reply) => {
    const body = z.object({
      recipientActorId: z.guid().transform(v => v.toLowerCase()),
      note: z.string().max(800).refine(v => !v.includes('\u0000')).optional(),
      introductionEventId: z.guid().optional(),
    }).parse(request.body);
    const db = request.server.db as Database;
    const result = await createFriendRequest(db, requireActorId(request), body);
    reply.code(result.deduped ? 200 : 201);
    return result;
  });

  app.post('/v1/friend-requests/:id/decision', { preHandler: requireAuth }, async (request) => {
    const params = z.object({ id: z.guid() }).parse(request.params);
    const body = z.object({ decision: z.enum(['accepted', 'declined', 'ignored', 'cancelled']) }).parse(request.body);
    const db = request.server.db as Database;
    const result = await decideFriendRequest(db, { id: params.id, actorId: requireActorId(request), decision: body.decision });
    if (!result) throw new ApiError(ApiErrorCodes.Conflict, 'Request decision not applied');
    return result;
  });

  app.get('/v1/friend-requests', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    const rows = await db.select().from(friendRequests)
      .where(or(eq(friendRequests.senderActorId, actorId), eq(friendRequests.recipientActorId, actorId)))
      .orderBy(desc(friendRequests.createdAt), desc(friendRequests.id)).limit(200);
    const now = new Date();
    // A deadline is authoritative even before the next write/tick persists
    // the expired state. GET remains read-only.
    return { items: rows.map(row => row.status === 'pending' && row.expiresAt && row.expiresAt <= now
      ? { ...row, status: 'expired' } : row) };
  });
}
