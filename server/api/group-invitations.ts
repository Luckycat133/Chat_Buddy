import { revokeOrdinaryConversationReplies } from '../services/reply-turn-registry.js';
import type { FastifyInstance } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import {
  actors,
  conversationMembers,
  conversations,
  groupInvitations,
  worldEvents,
} from '../../db/schema.js';
import { requireActorId, requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { ensureSameTemplateIdentityLink } from './social-identity.js';
import { findRelationship, lockContactActors, requireActiveContact } from '../services/contact-relationships.js';
import { newId } from '../../shared/contracts/ids.js';
import { groupAdmissionBoundary, withConversationWrite } from '../services/conversation-writes.js';
import { InvitationStatus } from '../../shared/contracts/enums.js';

/**
 * Group invitation endpoints per WEB_IMPLEMENTATION §17 + DOMAIN_ARCHITECTURE §4.13.
 *
 * Decisions can be 'accepted' or 'declined'. On accept, the member row is
 * promoted to `active` and its admission boundary is captured under the
 * conversation lock; on decline, the row
 * moves to `declined` and the world event records the decision code.
 *
 * Same-template identity resolution: once a group holds two active
 * character actors instantiated from the same template, an active identity
 * link is ensured (deterministic canonical = earliest-created actor) so
 * public projections show one identity. Private relationships are never
 * copied or merged by the link.
 */
export function registerGroupInvitationRoutes(app: FastifyInstance): void {
  app.post(
    '/v1/conversations/:conversationId/invitations',
    { preHandler: requireAuth },
    async (request, reply) => {
      const params = z
        .object({ conversationId: z.guid() })
        .parse(request.params);
      const body = z
        .object({ inviteeActorId: z.guid().transform(id => id.toLowerCase()) })
        .parse(request.body);

      const db = request.server.db as Database;
      const actorId = requireActorId(request);
      if (body.inviteeActorId === actorId) {
        throw new ApiError(
          ApiErrorCodes.ValidationFailed,
          'Cannot invite yourself',
        );
      }

      // All membership and pending checks must see the same committed state as
      // the write. Reuse the per-conversation lock used by message persistence.
      const result = await withConversationWrite(db, params.conversationId, async (tx, conv) => {
        if (!conv || conv.status !== 'active' || conv.type !== 'group') {
          throw new ApiError(ApiErrorCodes.NotFound, 'Group conversation not found');
        }

        const [callerMember] = await tx
          .select()
          .from(conversationMembers)
          .where(
            and(
              eq(conversationMembers.conversationId, conv.id),
              eq(conversationMembers.actorId, actorId),
              eq(conversationMembers.status, 'active'),
            ),
          )
          .limit(1);
        if (!callerMember) {
          throw new ApiError(
            ApiErrorCodes.Forbidden,
            'Only active group members may invite',
          );
        }

        const locked = await lockContactActors(tx, [actorId, body.inviteeActorId]);
        requireActiveContact(locked.get(actorId));
        requireActiveContact(locked.get(body.inviteeActorId));

        const rel = await findRelationship(tx, actorId, body.inviteeActorId);
        if (rel?.state === 'blocked') {
          throw new ApiError(ApiErrorCodes.ActorBlocked, 'Contact is blocked');
        }

        const [existingPending] = await tx
          .select({ id: groupInvitations.id })
          .from(groupInvitations)
          .where(
            and(
              eq(groupInvitations.conversationId, conv.id),
              eq(groupInvitations.inviteeActorId, body.inviteeActorId),
              eq(groupInvitations.status, InvitationStatus.Pending),
            ),
          )
          .limit(1);
        if (existingPending) {
          return { id: existingPending.id, idempotent: true };
        }

        const [existingMember] = await tx
          .select()
          .from(conversationMembers)
          .where(
            and(
              eq(conversationMembers.conversationId, conv.id),
              eq(conversationMembers.actorId, body.inviteeActorId),
            ),
          )
          .limit(1);
        if (existingMember?.status === 'active') {
          throw new ApiError(
            ApiErrorCodes.Conflict,
            'Actor is already an active member',
          );
        }

        const activeMembers = await tx
          .select({ actorId: conversationMembers.actorId })
          .from(conversationMembers)
          .where(
            and(
              eq(conversationMembers.conversationId, conv.id),
              eq(conversationMembers.status, 'active'),
            ),
          );
        const snapshot = Array.from(
          new Set([...activeMembers.map((m) => m.actorId), body.inviteeActorId]),
        );

        const invitationId = newId<string>();
        await tx
          .insert(conversationMembers)
          .values({
            conversationId: conv.id,
            actorId: body.inviteeActorId,
            status: 'invited',
            role: 'member',
            invitedByActorId: actorId,
          })
          .onConflictDoUpdate({
            target: [
              conversationMembers.conversationId,
              conversationMembers.actorId,
            ],
            set: {
              status: 'invited',
              invitedByActorId: actorId,
              leftAt: null,
              joinedAt: null,
              historyAfterSequence: null,
            },
          });
        await tx.insert(groupInvitations).values({
          id: invitationId,
          conversationId: conv.id,
          inviterActorId: actorId,
          inviteeActorId: body.inviteeActorId,
          visibleMemberSnapshot: snapshot,
          purpose: conv.publicName ?? 'group chat',
          status: InvitationStatus.Pending,
        });
        await tx.insert(worldEvents).values({
          id: newId<string>(),
          socialGraphId: conv.socialGraphId,
          type: 'group_invitation_sent',
          actorId,
          subjectActorIds: [actorId, body.inviteeActorId],
          conversationId: conv.id,
          payload: {
            invitationId,
            inviteeActorId: body.inviteeActorId,
          },
          visibilityPolicy: { conversation: conv.id },
          idempotencyKey: `invite_sent:${invitationId}`,
          occurredAt: sql`clock_timestamp()`,
        });
        return { id: invitationId, idempotent: false };
      });
      if (!result.idempotent) reply.code(201);
      return result;
    },
  );

  app.post(
    '/v1/invitations/:id/decision',
    { preHandler: requireAuth },
    async (request) => {
      const params = z
        .object({ id: z.guid() })
        .parse(request.params);
      const body = z
        .object({
          decision: z.enum(['accepted', 'declined']),
          reasonCode: z.string().max(64).optional(),
        })
        .parse(request.body);

      const db = request.server.db as Database;
      const actorId = requireActorId(request);

      // Resolve the lock key without relying on the read for decision state.
      // The pending status is read again after acquiring the same lock as
      // invitation creation and message writes.
      const [target] = await db
        .select({ conversationId: groupInvitations.conversationId, inviteeActorId: groupInvitations.inviteeActorId })
        .from(groupInvitations)
        .where(eq(groupInvitations.id, params.id))
        .limit(1);
      if (!target) throw new ApiError(ApiErrorCodes.NotFound, 'Invitation not found');
      if (target.inviteeActorId !== actorId) {
        throw new ApiError(ApiErrorCodes.Forbidden, 'Only the invitee may decide');
      }
      const decided = await withConversationWrite(db, target.conversationId, async (tx, conversation) => {
        const [inv] = await tx
          .select()
          .from(groupInvitations)
          .where(eq(groupInvitations.id, params.id))
          .limit(1);
        if (!inv) {
          throw new ApiError(
            ApiErrorCodes.NotFound,
            'Invitation not found',
          );
        }
        if (inv.inviteeActorId !== actorId) {
          throw new ApiError(
            ApiErrorCodes.Forbidden,
            'Only the invitee may decide',
          );
        }
        if (inv.status !== InvitationStatus.Pending) {
          return {
            id: inv.id,
            status: inv.status,
            idempotent: true,
            conversationId: inv.conversationId,
          };
        }

        // A pending invitation is not authorization to revive an inactive
        // conversation or overwrite a withdrawn membership. The receipt for
        // an already-decided invitation above remains replayable.
        if (!conversation || conversation.status !== 'active' || conversation.type === 'hidden_ai_direct') {
          throw new ApiError(ApiErrorCodes.Conflict, 'Invitation conversation unavailable');
        }
        if (body.decision === 'accepted') {
          const locked = await lockContactActors(tx, [inv.inviterActorId, actorId]);
          requireActiveContact(locked.get(actorId));
          requireActiveContact(locked.get(inv.inviterActorId));
          const rel = await findRelationship(tx, inv.inviterActorId, actorId);
          if (rel?.state === 'blocked') throw new ApiError(ApiErrorCodes.ActorBlocked, 'Contact is blocked');
        }
        const memberWhere = and(
          eq(conversationMembers.conversationId, inv.conversationId),
          eq(conversationMembers.actorId, actorId),
          eq(conversationMembers.status, 'invited'),
        );
        const [eventActor] = await tx
          .select({ socialGraphId: actors.socialGraphId, status: actors.status })
          .from(conversationMembers)
          .innerJoin(actors, eq(actors.id, conversationMembers.actorId))
          .where(memberWhere)
          .for('update', { of: conversationMembers });
        if (!eventActor) {
          throw new ApiError(ApiErrorCodes.Conflict, 'Invitation membership unavailable');
        }

        const newStatus =
          body.decision === 'accepted'
            ? InvitationStatus.Accepted
            : InvitationStatus.Declined;
        // Capture the maximum allocated message sequence while admission and
        // every append are serialized. Never derive this from display dates
        // or lastReadSequence (which a reader can change).
        const historyAfterSequence = body.decision === 'accepted' && conversation.type === 'group'
          ? await groupAdmissionBoundary(tx, conversation.id)
          : null;
        await tx
          .update(groupInvitations)
          .set({
            status: newStatus,
            decidedAt: sql`clock_timestamp()`,
            decisionReasonCode: body.reasonCode ?? null,
          })
          .where(eq(groupInvitations.id, params.id));

        const [updatedMember] = await tx
          .update(conversationMembers)
          .set(body.decision === 'accepted'
            ? { status: 'active', joinedAt: sql`clock_timestamp()`, historyAfterSequence }
            : { status: 'declined' })
          .where(memberWhere)
          .returning({ actorId: conversationMembers.actorId });
        if (!updatedMember) throw new ApiError(ApiErrorCodes.Conflict, 'Invitation membership unavailable');

        const eventGraphId = eventActor.socialGraphId;
        await tx.insert(worldEvents).values({
          id: newId<string>(),
          socialGraphId: eventGraphId,
          type: 'group_invitation_decided',
          actorId,
          subjectActorIds: [inv.inviterActorId, actorId],
          conversationId: inv.conversationId,
          payload: {
            invitationId: inv.id,
            decision: body.decision,
            reasonCode: body.reasonCode ?? null,
          },
          visibilityPolicy: { conversation: inv.conversationId },
          idempotencyKey: `invite_decided:${inv.id}:${body.decision}`,
          occurredAt: sql`clock_timestamp()`,
        });

        return {
          id: inv.id,
          status: newStatus,
          idempotent: false,
          conversationId: inv.conversationId,
        };
      });

      // Identity resolution runs after the decision commits so its own
      // transaction never nests inside the decision tx.
      if (decided.status === InvitationStatus.Accepted && body.decision === 'accepted') {
        if (!decided.idempotent) revokeOrdinaryConversationReplies(db, decided.conversationId);
        await linkSameTemplateGroupMembers(db, decided.conversationId);
      }

      return decided;
    },
  );
}

/**
 * After an acceptance, ensure identity links for every active same-template
 * character pair in the group. Idempotent; runs outside the decision
 * transaction so its own tx never nests.
 */
async function linkSameTemplateGroupMembers(
  db: Database,
  conversationId: string,
): Promise<void> {
  const [conv] = await db
    .select({ id: conversations.id, socialGraphId: conversations.socialGraphId })
    .from(conversations)
    .where(and(
      eq(conversations.id, conversationId),
      eq(conversations.status, 'active'),
      eq(conversations.type, 'group'),
    ))
    .limit(1);
  if (!conv) return;

  const members = await db
    .select({
      actorId: conversationMembers.actorId,
      type: actors.type,
      templateId: actors.templateId,
    })
    .from(conversationMembers)
    .innerJoin(actors, eq(actors.id, conversationMembers.actorId))
    .where(
      and(
        eq(conversationMembers.conversationId, conv.id),
        eq(conversationMembers.status, 'active'),
      ),
    );

  const characters = members.filter((m) => m.type === 'character' && m.templateId);
  for (let i = 0; i < characters.length; i += 1) {
    for (let j = i + 1; j < characters.length; j += 1) {
      const a = characters[i]!;
      const b = characters[j]!;
      if (a.templateId !== b.templateId) continue;
      await ensureSameTemplateIdentityLink(
        db,
        conv.socialGraphId,
        a.actorId,
        b.actorId,
      );
    }
  }
}
