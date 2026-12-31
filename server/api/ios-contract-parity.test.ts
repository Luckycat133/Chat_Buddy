import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { buildServer } from '../index.js';
import { closeTestDatabase, createTestDatabase } from '../test/pglite.js';
import { seedSocialGraph, type SeededGraph } from '../test/fixtures.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import type { Database } from '../../db/index.js';
import {
  accounts,
  actors,
  conversations,
  conversationMembers,
  messages,
  groupInvitations,
  relationshipPreferences,
  relationships,
  worldEvents,
} from '../../db/schema.js';
import { WorldEventSchema } from '../../shared/contracts/event.js';
import { newId } from '../../shared/contracts/ids.js';

let app: FastifyInstance;
let pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'];
let db: Awaited<ReturnType<typeof createTestDatabase>>['db'];
let seed: SeededGraph;
let tokenA: string;
let tokenB: string;
let actorBId: string;

function setBaseEnv(): void {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgres://localhost:5432/test';
  process.env.SESSION_SIGNING_KEY = '0'.repeat(32);
  process.env.PUBLIC_WEB_URL = 'http://localhost:5173';
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeEach(async () => {
  const created = await createTestDatabase();
  db = created.db;
  pg = created.pg;
  setBaseEnv();
  resetServerEnvForTests();
  app = await buildServer({ db: db as unknown as Database, listen: false });
  seed = await seedSocialGraph(db);
  tokenA = (await issueTokens(db as unknown as Database, seed.accountId)).accessToken;

  const accountBId = newId<string>();
  actorBId = newId<string>();
  await db.insert(accounts).values({ id: accountBId, displayName: 'Peer Human' });
  await db.insert(actors).values({
    id: actorBId,
    socialGraphId: seed.graphId,
    accountId: accountBId,
    type: 'human',
    publicName: 'Peer Human',
  });
  tokenB = (await issueTokens(db as unknown as Database, accountBId)).accessToken;
});

afterEach(async () => {
  resetServerEnvForTests();
  await app.close();
  await closeTestDatabase(pg);
});

describe('Web <-> iOS contract parity', () => {
  it('GET /v1/sync includes socialGraphId and conforms to WorldEventSchema', async () => {
    const eventId = newId<string>();
    await db.insert(worldEvents).values({
      id: eventId,
      socialGraphId: seed.graphId,
      type: 'native_world_event',
      actorId: seed.humanActorId,
      subjectActorIds: [seed.humanActorId],
      payload: { tag: 'parity' },
      visibilityPolicy: {},
      idempotencyKey: `parity:${eventId}`,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/sync',
      headers: bearer(tokenA),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      upserts: Array<{ table: string; id: string; payload: unknown }>;
    };
    const hit = body.upserts.find((u) => u.id === eventId);
    expect(hit).toBeDefined();
    const parsed = WorldEventSchema.safeParse(hit!.payload);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.socialGraphId).toBe(seed.graphId);
    }
  });

  it('pages only messages at or after group admission, consistent with delta sync', async () => {
    const host = await seedSocialGraph(db);
    const groupId = newId<string>();
    const joinedAt = new Date('2026-10-01T00:00:00.000Z');
    await db.insert(conversations).values({
      id: groupId, type: 'group', socialGraphId: host.graphId, createdByActorId: host.humanActorId,
    });
    await db.insert(conversationMembers).values([
      { conversationId: groupId, actorId: seed.humanActorId, status: 'active', joinedAt },
      { conversationId: groupId, actorId: host.humanActorId, status: 'active', joinedAt: new Date('2026-09-01T00:00:00.000Z') },
      { conversationId: groupId, actorId: actorBId, status: 'invited' },
    ]);
    const samples = [ -1, 0, 1, 2 ].map((offset, index) => ({
      id: newId<string>(), conversationId: groupId, senderActorId: host.humanActorId,
      sequence: index + 1, clientIdempotencyKey: `history-test-${index}`,
      kind: 'text' as const, content: `history-${index}`,
      createdAt: new Date(joinedAt.getTime() + offset),
    }));
    await db.insert(messages).values(samples);
    await db.insert(worldEvents).values(samples.map(message => ({
      socialGraphId: host.graphId, actorId: host.humanActorId, type: 'message_sent',
      conversationId: groupId, visibilityPolicy: { conversation: groupId },
      payload: { messageId: message.id, sequence: message.sequence },
      occurredAt: message.createdAt, idempotencyKey: `message_sent:${message.id}`,
    })));
    const history = (query = '', token = tokenA) => app.inject({
      method: 'GET', url: `/v1/conversations/${groupId}/messages${query}`, headers: bearer(token),
    });
    expect((await history('', tokenB)).statusCode).toBe(403);
    const first = await history('?limit=2');
    expect(first.statusCode).toBe(200);
    expect(first.json().items.map((row: { id: string }) => row.id)).toEqual([samples[1]!.id, samples[2]!.id]);
    const next = await history('?cursor=4&limit=2');
    expect(next.statusCode).toBe(200);
    expect(next.json().items.map((row: { id: string }) => row.id)).toEqual([samples[3]!.id]);
    const exhausted = await history('?cursor=5');
    expect(exhausted.statusCode).toBe(200);
    expect(exhausted.json().items).toEqual([]);
    // The actual sync projection must expose the same three group messages.
    const delta = await app.inject({ method: 'GET', url: '/v1/sync', headers: bearer(tokenA) });
    expect(delta.statusCode).toBe(200);
    expect(delta.json().upserts.map((entry: { payload: { payload: { messageId: string } } }) =>
      entry.payload.payload.messageId)).toEqual(samples.slice(1).map(row => row.id));
    // Admission time absent: no historical entitlement can be proven.
    await db.update(conversationMembers).set({ joinedAt: null }).where(eq(conversationMembers.actorId, seed.humanActorId));
    const unknownAdmission = await history();
    expect(unknownAdmission.statusCode).toBe(200);
    expect(unknownAdmission.json().items).toEqual([]);
  });

  it('scopes conversation events to eligible members and their own invitations, including cross-graph invitees', async () => {
    const invited = await seedSocialGraph(db);
    const lateInvitee = await seedSocialGraph(db);
    const tokenC = (await issueTokens(db as unknown as Database, invited.accountId)).accessToken;
    const tokenD = (await issueTokens(db as unknown as Database, lateInvitee.accountId)).accessToken;
    const created = await app.inject({
      method: 'POST', url: '/v1/conversations', headers: bearer(tokenA),
      payload: { type: 'group', publicName: 'Private invitation test', inviteeActorIds: [invited.humanActorId] },
    });
    expect(created.statusCode).toBe(201);
    const conversationId = created.json().id as string;
    const invite = await app.inject({
      method: 'POST', url: `/v1/conversations/${conversationId}/invitations`, headers: bearer(tokenA),
      payload: { inviteeActorId: lateInvitee.humanActorId },
    });
    expect(invite.statusCode).toBe(201);
    const lateInvitationId = invite.json().id as string;
    const oldMessage = await app.inject({
      method: 'POST', url: `/v1/conversations/${conversationId}/messages`, headers: bearer(tokenA),
      payload: { content: 'before admission', clientIdempotencyKey: newId<string>() },
    });
    expect(oldMessage.statusCode).toBe(201);
    // Ensure the replay crosses an admission boundary even on very fast DBs.
    const oldDate = new Date('2026-10-01T00:00:00.000Z');
    await db.update(messages).set({ createdAt: oldDate }).where(eq(messages.id, oldMessage.json().id));
    await db.update(worldEvents).set({ occurredAt: oldDate }).where(and(
      eq(worldEvents.conversationId, conversationId), eq(worldEvents.type, 'message_sent'),
    ));
    // Legacy conversation-bound event without an explicit conversation key:
    // a graph fallback must not turn it into a broadcast.
    const scopedEvent = newId<string>();
    await db.insert(worldEvents).values({
      id: scopedEvent, socialGraphId: seed.graphId, actorId: seed.humanActorId,
      conversationId, type: 'native_world_event', visibilityPolicy: {}, payload: {},
      occurredAt: oldDate, idempotencyKey: scopedEvent,
    });
    const orphanEvent = newId<string>();
    await db.insert(worldEvents).values({
      id: orphanEvent, socialGraphId: seed.graphId, actorId: seed.humanActorId,
      conversationId: newId<string>(), type: 'native_world_event', visibilityPolicy: {}, payload: {},
      idempotencyKey: orphanEvent,
    });
    const sync = async (token: string) => {
      const response = await app.inject({ method: 'GET', url: '/v1/sync', headers: bearer(token) });
      expect(response.statusCode).toBe(200);
      return response.json().upserts.map((row: { payload: { type: string; conversationId: string; payload: object } }) => row.payload);
    };
    const scope = async (token: string) => (await sync(token)).filter((row: { conversationId: string }) => row.conversationId === conversationId);
    expect.soft((await scope(tokenB))).toEqual([]);
    expect.soft((await scope(tokenC)).map((row: { type: string }) => row.type)).toEqual(['group_proposed']);
    expect.soft((await scope(tokenD)).map((row: { type: string }) => row.type)).toEqual(['group_invitation_sent']);
    expect(await scope(tokenA)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'group_proposed' }),
      expect.objectContaining({ type: 'group_invitation_sent' }),
    ]));
    expect.soft(await sync(tokenA)).not.toContainEqual(expect.objectContaining({ id: orphanEvent }));
    const [firstInvitation] = await db.select().from(groupInvitations).where(and(
      eq(groupInvitations.conversationId, conversationId), eq(groupInvitations.inviteeActorId, invited.humanActorId),
    ));
    const decide = (id: string, token: string, decision: string) => app.inject({
      method: 'POST', url: `/v1/invitations/${id}/decision`, headers: bearer(token), payload: { decision },
    });
    expect((await decide(lateInvitationId, tokenD, 'declined')).statusCode).toBe(200);
    expect((await decide(firstInvitation!.id, tokenC, 'accepted')).statusCode).toBe(200);
    const after = await app.inject({
      method: 'POST', url: `/v1/conversations/${conversationId}/messages`, headers: bearer(tokenA),
      payload: { content: 'after admission', clientIdempotencyKey: newId<string>() },
    });
    expect(after.statusCode).toBe(201);
    const reader = await scope(tokenC);
    expect(reader.filter((row: { type: string }) => row.type === 'message_sent')).toMatchObject([
      { payload: { messageId: after.json().id } },
    ]);
    expect(reader).toContainEqual(expect.objectContaining({ type: 'group_invitation_decided', payload: expect.objectContaining({ invitationId: firstInvitation!.id }) }));
    const declined = await scope(tokenD);
    expect(declined.map((row: { type: string }) => row.type)).toEqual(['group_invitation_sent', 'group_invitation_decided']);
    for (const event of declined) expect(WorldEventSchema.safeParse(event).success).toBe(true);
    expect(await scope(tokenB)).toEqual([]);

    // A malformed invitation payload must not produce an authorization
    // exception or escape its real invitation scope via graph fallback.
    const invalidInviteEvent = newId<string>();
    await db.insert(worldEvents).values({
      id: invalidInviteEvent, socialGraphId: seed.graphId, actorId: seed.humanActorId,
      conversationId, type: 'group_invitation_sent',
      visibilityPolicy: { conversation: conversationId }, payload: { invitationId: 'not-a-uuid' },
      idempotencyKey: invalidInviteEvent,
    });
    expect(await sync(tokenA)).not.toContainEqual(expect.objectContaining({ id: invalidInviteEvent }));
    // Accepted direct friends do not create a pending invitation row.
    // The explicitly listed active peer still sees the proposal across graphs.
    await db.insert(relationships).values({
      socialGraphId: seed.graphId,
      actorAId: seed.humanActorId, actorBId: invited.humanActorId,
      initiatedBy: seed.humanActorId, state: 'accepted',
    });
    const direct = await app.inject({
      method: 'POST', url: '/v1/conversations', headers: bearer(tokenA),
      payload: { type: 'direct', inviteeActorIds: [invited.humanActorId] },
    });
    expect(direct.statusCode).toBe(201);
    const directId = direct.json().id;
    expect(await sync(tokenC)).toContainEqual(expect.objectContaining({ conversationId: directId, type: 'group_proposed' }));
    expect(await sync(tokenB)).not.toContainEqual(expect.objectContaining({ conversationId: directId }));

    const ownEvents = await app.inject({ method: 'GET', url: '/v1/world-events', headers: bearer(tokenA) });
    expect(ownEvents.statusCode).toBe(200);
    expect(ownEvents.json().items).not.toContainEqual(expect.objectContaining({ id: orphanEvent }));
    expect(ownEvents.json().items).not.toContainEqual(expect.objectContaining({ id: invalidInviteEvent }));
  });

  it('direct history stays readable, independently of the group admission rule', async () => {
    const id = newId<string>();
    await db.insert(conversations).values({
      id, type: 'direct', socialGraphId: seed.graphId, createdByActorId: seed.humanActorId,
    });
    await db.insert(conversationMembers).values({ conversationId: id, actorId: seed.humanActorId, status: 'active' });
    await db.insert(messages).values({
      conversationId: id, senderActorId: seed.characterActorId, sequence: 1,
      clientIdempotencyKey: 'direct-no-join', kind: 'text', content: 'direct history',
    });
    const result = await app.inject({ method: 'GET', url: `/v1/conversations/${id}/messages`, headers: bearer(tokenA) });
    expect(result.statusCode).toBe(200);
    expect(result.json().items).toMatchObject([{ sequence: 1, content: 'direct history' }]);
  });

  it('DELETE /v1/moments/:id soft-deletes own post and rejects non-authors', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/moments',
      headers: bearer(tokenA),
      payload: {
        content: '傍晚的云很好看',
        audiencePolicy: { class: 'public_within_graph', allowedActorIds: [] },
      },
    });
    expect(created.statusCode).toBe(201);
    const momentId = created.json().moment.id as string;

    const forbidden = await app.inject({
      method: 'DELETE',
      url: `/v1/moments/${momentId}`,
      headers: bearer(tokenB),
    });
    expect(forbidden.statusCode).toBe(403);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/v1/moments/${momentId}`,
      headers: bearer(tokenA),
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true, id: momentId });

    const feed = await app.inject({
      method: 'GET',
      url: '/v1/moments',
      headers: bearer(tokenA),
    });
    expect(feed.json().items).toHaveLength(0);
  });

  it('supports /v1/relationships list, decision, and preference routes used by iOS ContactsRepository', async () => {
    const relId = newId<string>();
    const [a, b] = [seed.humanActorId, actorBId].sort();
    await db.insert(relationships).values({
      id: relId,
      socialGraphId: seed.graphId,
      actorAId: a!,
      actorBId: b!,
      state: 'accepted',
      initiatedBy: seed.humanActorId,
    });

    const list = await app.inject({
      method: 'GET',
      url: '/v1/relationships',
      headers: bearer(tokenA),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);

    const remark = await app.inject({
      method: 'PATCH',
      url: `/v1/relationships/${relId}/preference`,
      headers: bearer(tokenA),
      payload: { privateRemark: '老同学' },
    });
    expect(remark.statusCode).toBe(200);
    const [pref] = await db
      .select()
      .from(relationshipPreferences)
      .where(eq(relationshipPreferences.relationshipId, relId));
    expect(pref?.privateRemark).toBe('老同学');

    const blocked = await app.inject({
      method: 'POST',
      url: `/v1/relationships/${relId}/decision`,
      headers: bearer(tokenA),
      payload: { action: 'block' },
    });
    expect(blocked.statusCode).toBe(200);
    expect(blocked.json().state).toBe('blocked');

    const invalidDelete = await app.inject({
      method: 'POST',
      url: `/v1/relationships/${relId}/decision`,
      headers: bearer(tokenA),
      payload: { action: 'delete' },
    });
    expect(invalidDelete.statusCode).toBe(422);

    const unblocked = await app.inject({
      method: 'POST',
      url: `/v1/relationships/${relId}/decision`,
      headers: bearer(tokenA),
      payload: { action: 'unblock' },
    });
    expect(unblocked.statusCode).toBe(200);
    expect(unblocked.json().state).toBe('deleted');
  });

  it('POST /v1/conversations/:conversationId/invitations invites post-creation members idempotently', async () => {
    const thirdAccount = newId<string>();
    const thirdActor = newId<string>();
    await db.insert(accounts).values({ id: thirdAccount, displayName: 'Third Human' });
    await db.insert(actors).values({
      id: thirdActor,
      socialGraphId: seed.graphId,
      accountId: thirdAccount,
      type: 'human',
      publicName: 'Third Human',
    });
    const tokenC = (await issueTokens(db as unknown as Database, thirdAccount)).accessToken;

    const group = await app.inject({
      method: 'POST',
      url: '/v1/conversations',
      headers: bearer(tokenA),
      payload: {
        type: 'group',
        publicName: '周末读书会',
        inviteeActorIds: [actorBId],
      },
    });
    expect(group.statusCode).toBe(201);
    const convId = group.json().id as string;

    const invited = await app.inject({
      method: 'POST',
      url: `/v1/conversations/${convId}/invitations`,
      headers: bearer(tokenA),
      payload: { inviteeActorId: thirdActor },
    });
    expect(invited.statusCode).toBe(201);
    const invitationId = invited.json().id as string;

    const replay = await app.inject({
      method: 'POST',
      url: `/v1/conversations/${convId}/invitations`,
      headers: bearer(tokenA),
      payload: { inviteeActorId: thirdActor },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ id: invitationId, idempotent: true });

    const accepted = await app.inject({
      method: 'POST',
      url: `/v1/invitations/${invitationId}/decision`,
      headers: bearer(tokenC),
      payload: { decision: 'accepted' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().status).toBe('accepted');
  });
});
