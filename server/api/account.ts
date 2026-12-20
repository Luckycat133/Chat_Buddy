import type { FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import {
  accounts,
  conversations,
  conversationMembers,
  friendRequests,
  memoryItems,
  moments,
  relationships,
} from '../../db/schema.js';
import type { AccountDeletionReceipt } from '../../shared/contracts/account.js';
import { requireAuth, requireBearerToken } from '../auth/middleware.js';
import { requestAccountDeletion } from '../auth/session.js';
import { ApiError, ApiErrorCodes } from '../errors.js';

/**
 * Account data-rights endpoints per WEB_IMPLEMENTATION §20 (legacy import)
 * and DOMAIN_ARCHITECTURE §15 (privacy) and A25 (account deletion).
 *
 * Export returns an idempotent JSON snapshot of the caller's account,
 * actors, conversations, messages, moments, and memories.
 *
 * Delete starts account deletion and revokes access and push delivery.
 */
export function registerAccountRoutes(app: FastifyInstance): void {
  app.get(
    '/v1/account/export',
    { preHandler: requireAuth },
    async (request) => {
      const db = request.server.db as Database;
      const accountId = request.requestContext.accountId;
      if (!accountId) {
        throw new ApiError(
          ApiErrorCodes.Unauthorized,
          'No account bound to session',
        );
      }
      const [account] = await db
        .select()
        .from(accounts)
        .where(eq(accounts.id, accountId))
        .limit(1);
      if (!account) {
        throw new ApiError(ApiErrorCodes.NotFound, 'Account not found');
      }
      const actorId = request.requestContext.actorId;
      const [convoMemberships, friendReqs, rels, myMoments, myMems] =
        await Promise.all([
          actorId
            ? db
                .select()
                .from(conversationMembers)
                .where(eq(conversationMembers.actorId, actorId))
                .limit(500)
            : Promise.resolve([]),
          actorId
            ? db
                .select()
                .from(friendRequests)
                .where(eq(friendRequests.senderActorId, actorId))
                .limit(500)
            : Promise.resolve([]),
          actorId
            ? db
                .select()
                .from(relationships)
                .where(eq(relationships.actorAId, actorId))
                .limit(500)
            : Promise.resolve([]),
          actorId
            ? db
                .select()
                .from(moments)
                .where(eq(moments.actorId, actorId))
                .limit(500)
            : Promise.resolve([]),
          actorId
            ? db
                .select()
                .from(memoryItems)
                .where(eq(memoryItems.ownerActorId, actorId))
                .limit(500)
            : Promise.resolve([]),
        ]);
      const conversationIds = Array.from(
        new Set(convoMemberships.map((m) => m.conversationId)),
      );
      const conversationsMeta =
        conversationIds.length > 0
          ? await db
              .select()
              .from(conversations)
              .where(inArray(conversations.id, conversationIds))
              .limit(conversationIds.length)
          : [];
      return {
        account: { ...account, primaryEmail: null, appleSubject: null },
        conversations: convoMemberships,
        conversationsMeta,
        friendRequests: friendReqs,
        relationships: rels,
        moments: myMoments,
        memories: myMems,
      };
    },
  );

  app.post(
    '/v1/account/delete',
    async (request): Promise<AccountDeletionReceipt> => {
      const token = requireBearerToken(request);
      z
        .object({ confirmation: z.literal('delete my account') })
        .strict()
        .parse(request.body);
      const db = request.server.db as Database;
      const startedAt = await requestAccountDeletion(db, token);
      return { ok: true, status: 'deleting', deletionStartedAt: startedAt.toISOString() };
    },
  );
}
