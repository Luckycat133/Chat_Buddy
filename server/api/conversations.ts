import type { FastifyInstance } from 'fastify';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import {
  conversationMembers,
  conversations,
  groupInvitations,
  worldEvents,
} from '../../db/schema.js';
import { requireActorId, requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { newId } from '../../shared/contracts/ids.js';
import { ConversationCatalogQuerySchema, readConversationCatalog } from '../services/conversation-catalog.js';
import { findRelationship, lockContactActors, requireActiveContact } from '../services/contact-relationships.js';
import {
  ConversationMemberStatus,
  InvitationStatus,
} from '../../shared/contracts/enums.js';

/**
 * Conversations endpoints per WEB_IMPLEMENTATION §17 + DOMAIN_ARCHITECTURE §4.11.
 *
 * Authorization invariants:
 *   - GET /v1/conversations: only returns conversations the actor is a member of.
 *   - POST /v1/conversations: human actor may create; AIs cannot self-create.
 *   - POST /v1/conversations/:id/invitations: only `active` members of group can invite.
 *   - Hidden AI direct conversations never appear in human listings.
 */
export function registerConversationRoutes(app: FastifyInstance): void {
  app.get(
    '/v1/conversations',
    { preHandler: requireAuth },
    async (request) => {
      const db = request.server.db as Database;
      const actorId = requireActorId(request);
      if (request.query && typeof request.query === 'object' && 'catalog' in request.query) {
        const query = ConversationCatalogQuerySchema.parse(request.query);
        return readConversationCatalog(db, actorId, query);
      }
      // Repair receipts may refer to older conversations excluded from the
      // default newest-200 list. Narrow, never broaden, the same permissions.
      const { ids } = z.object({
        ids: z.string().max(3699).transform(value => value.split(',')).pipe(z.array(z.guid()).min(1).max(100)).optional(),
      }).parse(request.query);
      const rows = await db
        .select({
          id: conversations.id,
          type: conversations.type,
          // A legacy direct owner may still parse the original onboarding
          // marker. Other members (or invalid group markers) must not
          // receive the creator's internally serialized facts as a title.
          publicName: sql<string | null>`CASE WHEN ${conversations.publicName} LIKE 'onboarding:%'
            AND (${conversations.createdByActorId} <> ${actorId}::uuid OR ${conversations.type} <> 'direct')
            THEN NULL ELSE ${conversations.publicName} END`,
          avatarAssetId: conversations.avatarAssetId,
          createdAt: conversations.createdAt,
          lastReadSequence: conversationMembers.lastReadSequence,
          memberStatus: conversationMembers.status,
        })
        .from(conversationMembers)
        .innerJoin(
          conversations,
          eq(conversationMembers.conversationId, conversations.id),
        )
        .where(
          and(
            eq(conversationMembers.actorId, actorId),
            eq(conversations.status, 'active'),
            ids ? inArray(conversations.id, ids) : undefined,
            inArray(conversationMembers.status, [
              ConversationMemberStatus.Active,
              ConversationMemberStatus.Invited,
            ]),
            // Hidden AI conversations are not enumerable by humans.
            ne(conversations.type, 'hidden_ai_direct'),
          ),
        )
        .orderBy(desc(conversations.createdAt))
        .limit(200);

      // Post-filter: drop hidden_ai_direct.
      const visible = rows.filter((r) => r.type !== 'hidden_ai_direct');
      return { items: visible };
    },
  );

  app.post(
    '/v1/conversations',
    { preHandler: requireAuth },
    async (request, reply) => {
      const db = request.server.db as Database;
      const actorId = requireActorId(request);
      const body = z
        .object({
          type: z.enum(['direct', 'group']),
          publicName: z.string().min(1).max(120).optional(),
          inviteeActorIds: z.array(z.guid().transform(id => id.toLowerCase())).min(1).max(64),
        })
        .parse(request.body);

      const id = newId<string>();
      await db.transaction(async (tx) => {
        // Admission and block changes observe the same ordered actor locks.
        // No invite may be created off a stale pre-transaction relationship.
        const locked = await lockContactActors(tx, [actorId, ...body.inviteeActorIds]);
        requireActiveContact(locked.get(actorId));
        const graphId = locked.get(actorId)!.socialGraphId;
        const relationships = new Map<string, Awaited<ReturnType<typeof findRelationship>>>();
        for (const inviteeId of body.inviteeActorIds) {
          if (inviteeId === actorId) continue;
          requireActiveContact(locked.get(inviteeId));
          const rel = await findRelationship(tx, actorId, inviteeId);
          if (rel?.state === 'blocked') throw new ApiError(ApiErrorCodes.ActorBlocked, 'Contact is blocked');
          relationships.set(inviteeId, rel);
        }
        await tx.insert(conversations).values({
          id,
          socialGraphId: graphId,
          type: body.type,
          publicName: body.publicName ?? null,
          createdByActorId: actorId,
        });
        await tx.insert(conversationMembers).values({
          conversationId: id,
          actorId,
          status: 'active',
          role: 'moderator',
          joinedAt: body.type === 'group' ? sql`clock_timestamp()` : new Date(),
          historyAfterSequence: body.type === 'group' ? -1 : null,
        });
        for (const inviteeId of body.inviteeActorIds) {
          if (inviteeId === actorId) continue;
          const relState = relationships.get(inviteeId)?.state;
          // Accepted friends join a direct conversation immediately (both
          // members active, no invitation hop); everyone else goes through
          // the invitation-confirm path.
          const autoActive = body.type === 'direct' && relState === 'accepted';
          await tx.insert(conversationMembers).values({
            conversationId: id,
            actorId: inviteeId,
            status: autoActive ? 'active' : 'invited',
            role: 'member',
            ...(autoActive ? { joinedAt: new Date() } : {}),
            invitedByActorId: actorId,
          });
          if (!autoActive) {
            await tx.insert(groupInvitations).values({
              id: newId<string>(),
              conversationId: id,
              inviterActorId: actorId,
              inviteeActorId: inviteeId,
              visibleMemberSnapshot: [actorId, ...body.inviteeActorIds],
              purpose: body.publicName ?? 'group chat',
              status: 'pending',
            });
          }
        }
        await tx.insert(worldEvents).values({
          id: newId<string>(),
          socialGraphId: graphId,
          type: 'group_proposed',
          actorId,
          subjectActorIds: body.inviteeActorIds,
          conversationId: id,
          payload: { type: body.type, publicName: body.publicName ?? null },
          visibilityPolicy: { invited: body.inviteeActorIds },
          idempotencyKey: `group_proposed:${id}`,
          occurredAt: sql`clock_timestamp()`,
        });
      });

      reply.code(201);
      return { id };
    },
  );
}
