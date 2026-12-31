import type { FastifyInstance } from 'fastify';
import { and, eq, ne, or } from 'drizzle-orm';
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
 * Account data-rights endpoints for JSON snapshot export and account deletion.
 *
 * Export returns a bounded JSON snapshot of the caller's account, conversations,
 * friend requests, relationships, moments, and memories, with truncation
 * metadata when any capped query hits its limit.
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
      const EXPORT_SECTION_LIMIT = 500;
      const actorId = request.requestContext.actorId;
      const [visibleConversations, friendReqs, rels, myMoments, myMems] =
        await Promise.all([
          actorId
            ? db
                .select({ membership: conversationMembers, conversation: conversations })
                .from(conversationMembers)
                .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
                .where(and(
                  eq(conversationMembers.actorId, actorId),
                  ne(conversations.type, 'hidden_ai_direct'),
                ))
                .limit(EXPORT_SECTION_LIMIT)
            : Promise.resolve([]),
          actorId
            ? db
                .select()
                .from(friendRequests)
                .where(or(eq(friendRequests.senderActorId, actorId), eq(friendRequests.recipientActorId, actorId)))
                .limit(EXPORT_SECTION_LIMIT)
            : Promise.resolve([]),
          actorId
            ? db
                .select()
                .from(relationships)
                .where(or(eq(relationships.actorAId, actorId), eq(relationships.actorBId, actorId)))
                .limit(EXPORT_SECTION_LIMIT)
            : Promise.resolve([]),
          actorId
            ? db
                .select()
                .from(moments)
                .where(eq(moments.actorId, actorId))
                .limit(EXPORT_SECTION_LIMIT)
            : Promise.resolve([]),
          actorId
            ? db
                .select()
                .from(memoryItems)
                .where(eq(memoryItems.ownerActorId, actorId))
                .limit(EXPORT_SECTION_LIMIT)
            : Promise.resolve([]),
        ]);
      // Keep both legacy sections in the same read snapshot. A stale or
      // malformed human membership must not reveal hidden AI identifiers.
      const convoMemberships = visibleConversations.map(row => row.membership);
      const conversationsMeta = visibleConversations.map(row => row.conversation);
      const truncated = {
        conversations:
          convoMemberships.length >= EXPORT_SECTION_LIMIT ||
          conversationsMeta.length >= EXPORT_SECTION_LIMIT,
        conversationMemberships: convoMemberships.length >= EXPORT_SECTION_LIMIT,
        conversationMetadata: conversationsMeta.length >= EXPORT_SECTION_LIMIT,
        friendRequests: friendReqs.length >= EXPORT_SECTION_LIMIT,
        relationships: rels.length >= EXPORT_SECTION_LIMIT,
        moments: myMoments.length >= EXPORT_SECTION_LIMIT,
        memories: myMems.length >= EXPORT_SECTION_LIMIT,
      };
      const hasMore = Object.values(truncated).some(Boolean);
      return {
        account: { ...account, primaryEmail: null, appleSubject: null },
        conversations: convoMemberships,
        conversationsMeta,
        friendRequests: friendReqs,
        relationships: rels,
        moments: myMoments,
        memories: myMems,
        exportMeta: {
          limit: EXPORT_SECTION_LIMIT,
          hasMore,
          truncated,
        },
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
