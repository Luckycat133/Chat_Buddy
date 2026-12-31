import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import {
  actors,
  characterActors,
  conversationMembers,
  conversations,
  messages,
  personaTemplates,
  worldEvents,
} from '../../db/schema.js';
import { requireActorId, requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { newId } from '../../shared/contracts/ids.js';
import { withConversationWrite, type ConversationWriteTransaction } from '../services/conversation-writes.js';
import { acceptRelationship, lockContactActors, requireActiveContact, singleRelationship } from '../services/contact-relationships.js';
import { contactAccountsActive, readContactPreference } from '../services/contact-accounts.js';
import { MIRA_WELCOME_MESSAGE_KEY } from '../../shared/contracts/message.js';

/**
 * Mira onboarding state machine per DEMO_EXPERIENCE §4.
 *
 * The state machine lives server-side but is expressed through normal
 * messages — no fixed script. Each state accepts the user-supplied facts
 * and persists them as memories with provenance from this conversation.
 */
const ONBOARDING_STATES = [
  'welcome',
  'learn_name',
  'learn_need',
  'learn_quiet_hours',
  'learn_social_preference',
  'learn_open_thread',
  'recommend_characters',
  'friend_requests',
  'propose_group',
  'introduce_moments',
  'complete',
] as const;
type OnboardingState = (typeof ONBOARDING_STATES)[number];

const WELCOME_COPY = 'Hi, I’m Mira. What would you like me to call you?';

interface OnboardingSnapshot {
  state: OnboardingState;
  facts: Record<string, string>;
}

export function registerOnboardingRoutes(app: FastifyInstance): void {
  app.get(
    '/v1/onboarding',
    { preHandler: requireAuth },
    async (request) => {
      const db = request.server.db as Database;
      const actorId = requireActorId(request);
      const convo = await loadOnboardingConversation(db, actorId);
      if (!convo) return { state: 'welcome' as OnboardingState, facts: {} };
      return parseSnapshot(convo);
    },
  );

  app.post(
    '/v1/onboarding/bootstrap',
    { preHandler: requireAuth },
    async (request) => {
      const db = request.server.db as Database;
      const actorId = requireActorId(request);
      const convo = await ensureOnboardingConversation(db, actorId);
      return withConversationWrite(db, convo.id, async (tx, current) => {
        const member = await requireOnboardingMember(tx, current, actorId);
        const [welcome] = await tx.select({ content: messages.content, sequence: messages.sequence })
          .from(messages).where(and(eq(messages.conversationId, convo.id),
            eq(messages.clientIdempotencyKey, MIRA_WELCOME_MESSAGE_KEY), isNull(messages.deletedAt))).limit(1);
        return {
          conversationId: convo.id,
          preview: welcome?.content ?? null,
          unread: welcome != null && welcome.sequence > member.lastReadSequence,
        };
      });
    },
  );

  app.post(
    '/v1/onboarding/read',
    { preHandler: requireAuth },
    async (request) => {
      const actorId = requireActorId(request);
      const { conversationId, messageId } = z.object({
        conversationId: z.guid().transform(id => id.toLowerCase()),
        messageId: z.guid().transform(id => id.toLowerCase()),
      }).parse(request.body);
      const db = request.server.db as Database;
      const convo = await loadOnboardingConversation(db, actorId);
      if (convo?.id !== conversationId) {
        throw new ApiError(ApiErrorCodes.NotFound, 'First contact not found');
      }
      return withConversationWrite(db, conversationId, async (tx, current) => {
        await requireOnboardingMember(tx, current, actorId);
        const [welcome] = await tx.select({ sequence: messages.sequence }).from(messages)
          .where(and(eq(messages.conversationId, conversationId), eq(messages.id, messageId),
            eq(messages.clientIdempotencyKey, MIRA_WELCOME_MESSAGE_KEY), isNull(messages.deletedAt))).limit(1);
        if (!welcome) throw new ApiError(ApiErrorCodes.NotFound, 'Welcome message not found');
        const [updated] = await tx.update(conversationMembers).set({
          lastReadSequence: sql`greatest(${conversationMembers.lastReadSequence}, ${welcome.sequence})`,
        }).where(and(eq(conversationMembers.conversationId, conversationId),
          eq(conversationMembers.actorId, actorId), eq(conversationMembers.status, 'active')))
          .returning({ actorId: conversationMembers.actorId });
        if (!updated) throw new ApiError(ApiErrorCodes.NotFound, 'First contact not found');
        return { ok: true };
      });
    },
  );

  app.post(
    '/v1/onboarding/advance',
    { preHandler: requireAuth },
    async (request) => {
      const body = z
        .object({
          to: z.enum(ONBOARDING_STATES),
          facts: z.record(z.string(), z.string().min(1).max(400)).optional(),
        })
        .parse(request.body);
      const db = request.server.db as Database;
      const actorId = requireActorId(request);
      const convo = await ensureOnboardingConversation(db, actorId);
      return withConversationWrite(db, convo.id, async (tx, current) => {
        await requireOnboardingMember(tx, current, actorId);
        const active = await tx.select({ id: conversationMembers.actorId }).from(conversationMembers)
          .where(and(eq(conversationMembers.conversationId, convo.id), eq(conversationMembers.status, 'active')));
        const peer = active.find(member => member.id !== actorId);
        if (active.length !== 2 || !peer) throw new ApiError(ApiErrorCodes.NotFound, 'First contact not found');
        if (!(await contactAccountsActive(tx, [actorId, peer.id], true))) throw new ApiError(ApiErrorCodes.Forbidden, 'Actor unavailable');
        const locked = await lockContactActors(tx, [actorId, peer.id]);
        requireActiveContact(locked.get(actorId));
        requireActiveContact(locked.get(peer.id));
        const rel = await singleRelationship(tx, actorId, peer.id);
        await requireMiraConsent(tx, rel, actorId);
        const snapshot = parseSnapshot(current!);
        const next: OnboardingSnapshot = {
          state: body.to, facts: { ...snapshot.facts, ...(body.facts ?? {}) },
        };
        // The snapshot read and merge use the same conversation lock. A
        // concurrent device cannot replace facts from an earlier snapshot.
        const [updated] = await tx.update(conversations).set({ publicName: serializeSnapshot(next) })
          .where(and(eq(conversations.id, convo.id), eq(conversations.status, 'active')))
          .returning({ id: conversations.id });
        if (!updated) throw new ApiError(ApiErrorCodes.NotFound, 'First contact not found');
        return next;
      });
    },
  );
}

async function loadOnboardingConversation(
  db: Pick<Database, 'select'>,
  actorId: string,
  includeUnavailable = false,
): Promise<typeof conversations.$inferSelect | null> {
  const rows = await db.select().from(conversations).where(and(
    includeUnavailable ? undefined : eq(conversations.status, 'active'),
    eq(conversations.type, 'direct'), eq(conversations.createdByActorId, actorId),
    sql`${conversations.publicName} LIKE 'onboarding:%'`,
    includeUnavailable ? undefined : sql`EXISTS (
      SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = ${conversations.id}
        AND cm.actor_id = ${actorId} AND cm.status = 'active'
    )`,
  )).orderBy(desc(conversations.createdAt), desc(conversations.id)).limit(1);
  return rows[0] ?? null;
}

async function requireOnboardingMember(
  tx: Pick<Database, 'select'>,
  conversation: typeof conversations.$inferSelect | undefined,
  actorId: string,
) {
  if (!conversation || conversation.status !== 'active' || conversation.createdByActorId !== actorId ||
      conversation.type !== 'direct' || !conversation.publicName?.startsWith('onboarding:')) {
    throw new ApiError(ApiErrorCodes.NotFound, 'First contact not found');
  }
  const [member] = await tx.select().from(conversationMembers).where(and(
    eq(conversationMembers.conversationId, conversation.id), eq(conversationMembers.actorId, actorId),
    eq(conversationMembers.status, 'active'),
  ));
  if (!member) throw new ApiError(ApiErrorCodes.NotFound, 'First contact not found');
  return member;
}

async function requireMiraConsent(
  tx: ConversationWriteTransaction,
  rel: Awaited<ReturnType<typeof singleRelationship>>,
  ownerId: string,
) {
  if (rel?.state === 'blocked') throw new ApiError(ApiErrorCodes.ActorBlocked, 'Contact is blocked');
  if (rel?.state !== 'accepted') throw new ApiError(ApiErrorCodes.Conflict, 'First contact needs accepted friendship');
  const preference = await readContactPreference(tx, rel.id, ownerId);
  if (preference?.allowDirectMessage === false) throw new ApiError(ApiErrorCodes.Forbidden, 'Direct messages disabled');
}

async function ensureOnboardingConversation(db: Database, actorId: string): Promise<typeof conversations.$inferSelect> {
  return db.transaction(async tx => {
    const [hint] = await tx.select().from(actors).where(eq(actors.id, actorId));
    if (!hint || hint.type !== 'human') throw new ApiError(ApiErrorCodes.Forbidden, 'Only a human may initialize onboarding');
    // Two-key advisory namespace is separate from per-conversation locks.
    // Serialize Mira selection/creation across all first contacts in a graph.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('chat-buddy:onboarding'), hashtext(${hint.socialGraphId}))`);
    const existing = await loadOnboardingConversation(tx, actorId, true);
    if (existing) {
      await requireOnboardingMember(tx, existing, actorId);
      return existing; // Historical receipt; never create another welcome.
    }
    const miraTemplate = await loadMiraTemplate(tx);
    if (!miraTemplate) throw new ApiError(ApiErrorCodes.Internal, 'Mira persona template not seeded');
    const graphId = hint.socialGraphId;
    const candidates = await tx.select().from(actors).where(and(
      eq(actors.socialGraphId, graphId), eq(actors.templateId, miraTemplate.id), eq(actors.type, 'character'),
    )).orderBy(asc(actors.createdAt), asc(actors.id));
    if (!(await contactAccountsActive(tx, [actorId], true))) throw new ApiError(ApiErrorCodes.Forbidden, 'Actor unavailable');
    const locked = await lockContactActors(tx, [actorId, ...candidates.map(candidate => candidate.id)]);
    requireActiveContact(locked.get(actorId));
    if (locked.get(actorId)?.socialGraphId !== graphId) throw new ApiError(ApiErrorCodes.Conflict, 'Actor graph changed');

    // Preserve any retained private relationship to this onboarding persona
    // (including reversed legacy pairs); do not choose another duplicate
    // to circumvent a prior block or unfriend.
    const related: Array<{ miraId: string; relationship: NonNullable<Awaited<ReturnType<typeof singleRelationship>>> }> = [];
    for (const candidate of candidates) {
      const rel = await singleRelationship(tx, actorId, candidate.id);
      if (rel?.state === 'blocked') throw new ApiError(ApiErrorCodes.ActorBlocked, 'Contact is blocked');
      if (rel) related.push({ miraId: candidate.id, relationship: rel });
    }
    if (related.length > 1) throw new ApiError(ApiErrorCodes.Conflict, 'Conflicting retained first contacts');
    const retained = related[0];
    let miraActorId = retained?.miraId ?? candidates[0]?.id;
    if (retained) await requireMiraConsent(tx, retained.relationship, actorId);
    if (miraActorId) requireActiveContact(locked.get(miraActorId));
    else miraActorId = await createMiraActor(tx, miraTemplate.id, graphId);
    if (!retained) {
      await acceptRelationship(tx, { a: actorId, b: miraActorId, initiatedBy: miraActorId,
        graphId, now: new Date() }, undefined);
    }
    const convoId = newId<string>();
    const eventId = newId<string>();
    const occurredAt = new Date();

    await tx.insert(conversations).values({
      id: convoId,
      socialGraphId: graphId,
      type: 'direct',
      publicName: serializeSnapshot({
        state: 'welcome',
        facts: {},
      }),
      createdByActorId: actorId,
    });
    await tx.insert(conversationMembers).values([
      {
        conversationId: convoId,
        actorId,
        status: 'active',
        joinedAt: new Date(),
      },
      {
        conversationId: convoId,
        actorId: miraActorId,
        status: 'active',
        joinedAt: new Date(),
      },
    ]);
    await tx.insert(messages).values({
      conversationId: convoId,
      senderActorId: miraActorId,
      sequence: 1,
      clientIdempotencyKey: MIRA_WELCOME_MESSAGE_KEY,
      kind: 'text',
      content: WELCOME_COPY,
    });
    await tx.insert(worldEvents).values({
      id: eventId,
      socialGraphId: graphId,
      type: 'onboarding_conversation_created',
      actorId,
      subjectActorIds: [actorId],
      conversationId: convoId,
      payload: { initialState: 'welcome' },
      visibilityPolicy: { participants: [actorId] },
      occurredAt,
      idempotencyKey: `onboarding_conversation_created:${convoId}`,
    });
    const [convo] = await tx.select().from(conversations)
      .where(eq(conversations.id, convoId)).limit(1);
    return convo!;
  });
}

function parseSnapshot(convo: { publicName: string | null }): OnboardingSnapshot {
  if (!convo.publicName || !convo.publicName.startsWith('onboarding:')) {
    return { state: 'welcome', facts: {} };
  }
  try {
    const parsed = JSON.parse(convo.publicName.slice('onboarding:'.length)) as OnboardingSnapshot;
    if (!ONBOARDING_STATES.includes(parsed.state)) {
      return { state: 'welcome', facts: parsed.facts ?? {} };
    }
    return parsed;
  } catch {
    return { state: 'welcome', facts: {} };
  }
}

function serializeSnapshot(snap: OnboardingSnapshot): string {
  return `onboarding:${JSON.stringify(snap)}`;
}

async function loadMiraTemplate(
  db: Pick<Database, 'select'>,
): Promise<typeof personaTemplates.$inferSelect | null> {
  const rows = await db
    .select()
    .from(personaTemplates)
    .where(eq(personaTemplates.slug, 'mira'))
    .limit(1);
  return rows[0] ?? null;
}

async function createMiraActor(
  db: Pick<Database, 'insert'>,
  templateId: string,
  socialGraphId: string,
): Promise<string> {
  const id = newId<string>();
  await db.insert(actors).values({
    id,
    socialGraphId,
    type: 'character',
    publicName: 'Mira',
    templateId,
  });
  await db.insert(characterActors).values({
    actorId: id,
    templateId,
    templateRevision: 1,
    socialGraphId,
  });
  return id;
}
