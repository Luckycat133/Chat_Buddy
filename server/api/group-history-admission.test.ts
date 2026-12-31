import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createDatabase, type Database } from '../../db/index.js';
import {
  actors, conversationMembers, conversations, groupInvitations, messages, worldEvents,
} from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import { buildServer } from '../index.js';
import { compilePrompt } from '../runtime/prompts/compiler.js';
import { hasVisibleSource, isPromptScopeCurrent, readPromptAudience } from '../runtime/prompts/privacy.js';
import { appendConversationMessage, withConversationWrite } from '../services/conversation-writes.js';
import { seedSocialGraph } from '../test/fixtures.js';
import { closeTestDatabase, createTestDatabase, type TestDatabase } from '../test/pglite.js';
import type * as ModelGateway from '../services/model-gateway.js';

const { complete } = vi.hoisted(() => ({ complete: vi.fn() }));
vi.mock('../services/model-gateway.js', async importOriginal => ({
  ...await importOriginal<typeof ModelGateway>(),
  createChatCompletion: complete,
}));
const { generateRepliesForConversation } = await import('../services/generation.js');

let app: FastifyInstance;
let db: Database;
let closeFixture: (() => Promise<void>) | undefined;
const nativeUrl = process.env.CHAT_BUDDY_GROUP_HISTORY_TEST_PG_URL;
beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('DATABASE_URL', 'postgres://127.0.0.1:5432/test');
  vi.stubEnv('SESSION_SIGNING_KEY', '0'.repeat(32));
  vi.stubEnv('LOG_LEVEL', 'silent');
  resetServerEnvForTests();
  if (nativeUrl) {
    // A native run creates its own disposable database; never write tests
    // into the CI seed database or an existing application database.
    const url = new URL(nativeUrl);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error('Use a disposable loopback PostgreSQL fixture');
    }
    const admin = postgres(url.href, { max: 1 });
    const name = `cb_group_history_${newId<string>().replaceAll('-', '')}`;
    try {
      await admin`create database ${admin(name)}`;
    } catch (error) {
      await admin.end();
      throw error;
    }
    url.pathname = `/${name}`;
    db = createDatabase({ databaseUrl: url.href });
    closeFixture = async () => {
      try {
        await db.$client.end();
        await admin`drop database ${admin(name)} with (force)`;
      } finally {
        await admin.end();
      }
    };
    await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../db/migrations', import.meta.url)) });
  } else {
    const fixture = await createTestDatabase();
    db = fixture.db as unknown as Database;
    closeFixture = () => closeTestDatabase(fixture.pg);
  }
  app = await buildServer({ db, listen: false });
});
afterAll(async () => {
  await app?.close();
  await closeFixture?.();
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

async function headers(accountId: string) {
  return { authorization: `Bearer ${(await issueTokens(db, accountId)).accessToken}` };
}
type Headers = Awaited<ReturnType<typeof headers>>;
async function createGroup() {
  const host = await seedSocialGraph(db as unknown as TestDatabase);
  const guest = await seedSocialGraph(db as unknown as TestDatabase);
  const hostHeaders = await headers(host.accountId);
  const guestHeaders = await headers(guest.accountId);
  const created = await app.inject({
    method: 'POST', url: '/v1/conversations', headers: hostHeaders,
    payload: { type: 'group', publicName: 'Synthetic admission test', inviteeActorIds: [guest.humanActorId] },
  });
  expect(created.statusCode).toBe(201);
  const conversationId = created.json<{ id: string }>().id;
  const [invitation] = await db.select().from(groupInvitations).where(and(
    eq(groupInvitations.conversationId, conversationId), eq(groupInvitations.inviteeActorId, guest.humanActorId),
  ));
  return { host, guest, hostHeaders, guestHeaders, conversationId, invitationId: invitation!.id };
}
type Scene = Awaited<ReturnType<typeof createGroup>>;

async function membership(s: Scene, actorId = s.guest.humanActorId) {
  const [member] = await db.select().from(conversationMembers).where(and(
    eq(conversationMembers.conversationId, s.conversationId),
    eq(conversationMembers.actorId, actorId),
  ));
  if (!member) throw new Error('Missing test membership');
  return member;
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

// Only invoked in the native fixture. Observe real competing backends
// rather than relying on a guessed sleep or PGlite's single connection.
async function blockedBy(pid: number): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [row] = await db.execute<{ pid: number }>(sql`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND ${pid} = ANY(pg_blocking_pids(pid))
    `);
    if (row) return row.pid;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`No competing PostgreSQL backend blocked by ${pid}`);
}

function send(s: Scene, actorHeaders: Headers, content: string, replyToMessageId?: string) {
  return app.inject({
    method: 'POST', url: `/v1/conversations/${s.conversationId}/messages`,
    headers: actorHeaders,
    payload: { clientIdempotencyKey: newId<string>(), content, ...(replyToMessageId ? { replyToMessageId } : {}) },
  });
}
async function closeBurst(s: Scene, actorHeaders: Headers) {
  const response = await app.inject({
    method: 'POST', url: `/v1/conversations/${s.conversationId}/bursts/close`,
    headers: actorHeaders, payload: { reason: 'manual' },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ closed: string }>().closed;
}
function accept(s: Scene, invitationId = s.invitationId) {
  return app.inject({
    method: 'POST', url: `/v1/invitations/${invitationId}/decision`,
    headers: s.guestHeaders, payload: { decision: 'accepted' },
  });
}
async function history(conversationId: string, actorHeaders: Headers, query = '') {
  const res = await app.inject({
    method: 'GET', url: `/v1/conversations/${conversationId}/messages${query}`, headers: actorHeaders,
  });
  expect(res.statusCode).toBe(200);
  return res.json<{ items: Array<{ id: string; content: string; sequence: number; replyToMessageId: string | null }> }>().items;
}
async function archive(conversationId: string, actorHeaders: Headers) {
  const res = await app.inject({ method: 'GET', url: '/v1/account/backup/live', headers: actorHeaders });
  expect(res.statusCode).toBe(200);
  return res.json<{ cloudAccount: { conversations: Array<{ id: string; messages: Awaited<ReturnType<typeof history>> }> } }>()
    .cloudAccount.conversations.find(row => row.id === conversationId)!.messages;
}
async function events(conversationId: string, actorHeaders: Headers) {
  const res = await app.inject({ method: 'GET', url: '/v1/sync', headers: actorHeaders });
  expect(res.statusCode).toBe(200);
  return res.json<{ upserts: Array<{ payload: { id: string; conversationId: string; type: string;
    payload: { messageId?: string; burstId?: string; sequence?: number } } }> }>()
    .upserts.map(entry => entry.payload).filter(row => row.conversationId === conversationId);
}

describe('group history admission authority', () => {
  it('never discloses actual pre-admission future-dated generated bubbles', async () => {
    const s = await createGroup();
    expect((await membership(s, s.host.humanActorId)).historyAfterSequence).toBe(-1);
    expect((await membership(s)).historyAfterSequence).toBeNull();
    // Existing admitted character, with the next human guest still invited.
    await db.insert(conversationMembers).values({
      conversationId: s.conversationId, actorId: s.host.characterActorId, status: 'active',
      joinedAt: new Date(Date.now() - 1000),
    });
    const initial = await send(s, s.hostHeaders, 'Synthetic pre-admission trigger');
    expect(initial.statusCode).toBe(201);
    const trigger = await closeBurst(s, s.hostHeaders);
    complete.mockResolvedValueOnce({
      model: 'fixture-model', content: '',
      toolCalls: Array.from({ length: 8 }, (_, index) => ({
        id: null, name: 'send_message',
        arguments: JSON.stringify({ text: `Hidden earlier generated bubble ${index}`, send_delay_ms: 3000 }),
      })),
    });
    await generateRepliesForConversation(db, s.conversationId, trigger);
    const before = await db.select().from(messages).where(and(
      eq(messages.conversationId, s.conversationId), eq(messages.senderActorId, s.host.characterActorId),
    )).orderBy(asc(messages.sequence));
    expect(before).toHaveLength(8);
    expect((await accept(s)).statusCode).toBe(200);
    const admitted = await membership(s);
    expect(admitted.historyAfterSequence).toBe(before.at(-1)!.sequence);
    expect(before.at(-1)!.createdAt.getTime()).toBeGreaterThan(admitted.joinedAt!.getTime());
    expect.soft(await history(s.conversationId, s.guestHeaders)).toEqual([]);
    expect.soft(await archive(s.conversationId, s.guestHeaders)).toEqual([]);
    const prompt = await compilePrompt(db, { actorId: s.host.characterActorId, conversationId: s.conversationId, burstId: '' });
    expect.soft(prompt.recentEvents).not.toContain('Hidden earlier generated bubble');
  });

  it('admits serialized later writes independent of display time, including quotes and burst receipts', async () => {
    const s = await createGroup();
    await db.insert(conversationMembers).values({
      conversationId: s.conversationId, actorId: s.host.characterActorId, status: 'active',
      joinedAt: new Date(Date.now() - 1000),
    });
    const old = await withConversationWrite(db, s.conversationId, (tx, conversation) =>
      appendConversationMessage(tx, conversation!, {
        senderActorId: s.host.characterActorId, clientIdempotencyKey: newId<string>(),
        kind: 'text', content: 'Hidden earlier generated bubble (fixture)',
        createdAt: new Date(Date.now() + 60_000),
      }, { openBurst: true }));
    // Close a second pre-admission burst only after the new member joins.
    const oldOpen = await send(s, s.hostHeaders, 'Earlier open burst');
    expect(oldOpen.statusCode).toBe(201);
    expect((await accept(s)).statusCode).toBe(200);
    const admitted = await membership(s);
    expect(admitted.historyAfterSequence).toBe(oldOpen.json<{ sequence: number }>().sequence);
    expect(old.createdAt.getTime()).toBeGreaterThan(admitted.joinedAt!.getTime());
    const oldClosed = await closeBurst(s, s.hostHeaders);

    // A real writer may have a retained/backdated display timestamp while
    // committing after admission. The membership boundary is the serialized
    // write sequence, not the clock used by the UI.
    const after = await withConversationWrite(db, s.conversationId, (tx, conversation) =>
      appendConversationMessage(tx, conversation!, {
        senderActorId: s.host.humanActorId, clientIdempotencyKey: newId<string>(),
        kind: 'text', content: 'Visible later write', createdAt: new Date(admitted.joinedAt!.getTime() - 1000),
      }, { openBurst: true }));
    const newClosed = await closeBurst(s, s.hostHeaders);
    expect(newClosed).not.toBe(oldClosed);

    // Contradictory later event metadata cannot bring an older message into
    // the admitted recipient's history.
    const forgedEvent = newId<string>();
    await db.insert(worldEvents).values({
      id: forgedEvent, socialGraphId: s.host.graphId, conversationId: s.conversationId,
      actorId: s.host.characterActorId, type: 'message_sent',
      payload: { messageId: old.id, sequence: after.sequence },
      visibilityPolicy: { conversation: s.conversationId },
      occurredAt: new Date(admitted.joinedAt!.getTime() + 1000),
      idempotencyKey: forgedEvent,
    });

    expect.soft((await history(s.conversationId, s.guestHeaders)).map(row => row.id)).toEqual([after.id]);
    expect.soft((await archive(s.conversationId, s.guestHeaders)).map(row => row.id)).toEqual([after.id]);
    const prompt = await compilePrompt(db, { actorId: s.host.characterActorId, conversationId: s.conversationId, burstId: newClosed });
    expect.soft(prompt.burst).toContain('Visible later write');
    expect.soft(prompt.recentEvents).not.toContain('Hidden earlier generated bubble');
    const delta = await events(s.conversationId, s.guestHeaders);
    expect.soft(delta.filter(row => row.type === 'message_sent').map(row => row.payload.messageId)).toEqual([after.id]);
    expect.soft(delta.filter(row => row.type === 'message_burst_closed').map(row => row.payload.burstId)).toEqual([newClosed]);
    expect.soft(delta.some(row => row.id === forgedEvent)).toBe(false);

    const forbiddenReply = await send(s, s.guestHeaders, 'Cannot quote old content', old.id);
    expect.soft(forbiddenReply.statusCode).toBe(422);
    const validReply = await send(s, s.guestHeaders, 'Quote actual visible message', after.id);
    expect.soft(validReply.statusCode).toBe(201);
  });

  it('keeps quotes and misrouted group receipts inside the viewer’s actual history', async () => {
    const s = await createGroup();
    const old = await send(s, s.hostHeaders, 'Earlier private history');
    expect(old.statusCode).toBe(201);
    const oldMessageId = old.json<{ id: string }>().id;
    const oldBurst = await closeBurst(s, s.hostHeaders);
    expect((await accept(s)).statusCode).toBe(200);
    const current = await send(s, s.hostHeaders, 'Current visible history');
    expect(current.statusCode).toBe(201);
    const newSequence = current.json<{ sequence: number }>().sequence;
    const unrelated = newId<string>();
    await db.insert(conversations).values({
      id: unrelated, type: 'direct', socialGraphId: s.guest.graphId, createdByActorId: s.guest.humanActorId,
    });
    await db.insert(conversationMembers).values({
      conversationId: unrelated, actorId: s.guest.humanActorId, status: 'active',
    });
    const misrouted = [null, unrelated].flatMap(conversationId => [
      { conversationId, type: 'message_sent', payload: { messageId: oldMessageId } },
      { conversationId, type: 'message_burst_closed', payload: { burstId: oldBurst } },
    ]).map(value => ({
      ...value, id: newId<string>(), socialGraphId: s.guest.graphId,
      actorId: s.host.humanActorId, visibilityPolicy: {},
      idempotencyKey: newId<string>(),
    }));
    await db.insert(worldEvents).values(misrouted);
    const replay = await app.inject({ method: 'GET', url: '/v1/sync', headers: s.guestHeaders });
    expect(replay.statusCode).toBe(200);
    for (const row of misrouted) {
      expect(replay.json().upserts.map((r: { id: string }) => r.id)).not.toContain(row.id);
    }

    // The host may quote their own older history, but the guest cannot use
    // that quote to discover an otherwise invisible target identifier.
    const hostReply = await send(s, s.hostHeaders, 'Reply whose target remains private', oldMessageId);
    expect(hostReply.statusCode).toBe(201);
    const hostReplyId = hostReply.json<{ id: string }>().id;
    expect((await history(s.conversationId, s.hostHeaders)).find(row => row.id === hostReplyId)?.replyToMessageId)
      .toBe(oldMessageId);
    expect((await history(s.conversationId, s.guestHeaders, `?cursor=${newSequence}&limit=10`))
      .find(row => row.id === hostReplyId)?.replyToMessageId).toBeNull();
    expect((await archive(s.conversationId, s.guestHeaders)).find(row => row.id === hostReplyId)?.replyToMessageId).toBeNull();
  });

  it('binds generated memory and prompt scope to the admitted message and exact group epoch', async () => {
    const s = await createGroup();
    await db.insert(conversationMembers).values({
      conversationId: s.conversationId, actorId: s.host.characterActorId, status: 'active',
      joinedAt: new Date(Date.now() - 1000),
    });
    const old = await withConversationWrite(db, s.conversationId, (tx, conversation) =>
      appendConversationMessage(tx, conversation!, {
        senderActorId: s.host.characterActorId, clientIdempotencyKey: newId<string>(),
        kind: 'text', content: 'Earlier hidden source', createdAt: new Date(Date.now() + 30_000),
      }, { openBurst: false }));
    expect((await accept(s)).statusCode).toBe(200);
    await db.update(conversationMembers).set({
      joinedAt: sql`date_trunc('milliseconds', ${conversationMembers.joinedAt}) + interval '1 microsecond'`,
    }).where(and(eq(conversationMembers.conversationId, s.conversationId),
      eq(conversationMembers.actorId, s.guest.humanActorId)));
    const admitted = await membership(s);
    const after = await send(s, s.hostHeaders, 'Current visible source');
    expect(after.statusCode).toBe(201);
    const currentBurst = await closeBurst(s, s.hostHeaders);
    const prompt = await compilePrompt(db, { actorId: s.host.characterActorId, conversationId: s.conversationId, burstId: currentBurst });
    expect(prompt.provenance?.source?.messageId).toBe(after.json().id);
    const audience = (await readPromptAudience(db, s.conversationId))!;
    const [earlierReceipt] = await db.select().from(worldEvents).where(and(
      eq(worldEvents.conversationId, s.conversationId),
      sql`${worldEvents.payload}->>'messageId' = ${old.id}`,
    ));
    expect(await hasVisibleSource(db, audience, earlierReceipt!.id, s.host.characterActorId)).toBe(false);
    expect(await hasVisibleSource(db, audience, prompt.provenance!.source!.eventId, s.host.humanActorId)).toBe(true);
    expect(await isPromptScopeCurrent(db, audience, s.host.characterActorId, prompt.provenance!.scope)).toBe(true);
    expect(prompt.provenance!.scope.members.find(member => member.id === s.guest.humanActorId))
      .toMatchObject({ historyAfterSequence: admitted.historyAfterSequence, joinedAt: expect.stringMatching(/\.\d{6}Z$/) });
    // Even within a JS millisecond, an actual admission epoch change fences
    // older generated data; the old sequence and member id are unchanged.
    await db.update(conversationMembers).set({
      joinedAt: sql`${conversationMembers.joinedAt} + interval '1 microsecond'`,
    }).where(and(eq(conversationMembers.conversationId, s.conversationId),
      eq(conversationMembers.actorId, s.guest.humanActorId)));
    expect((await membership(s)).joinedAt?.getTime()).toBe(admitted.joinedAt?.getTime());
    expect(await isPromptScopeCurrent(db, (await readPromptAudience(db, s.conversationId))!,
      s.host.characterActorId, prompt.provenance!.scope)).toBe(false);
  });

  it('uses actual legacy receipts to deny future display dates without erasing valid timestamp-only history', async () => {
    const host = await seedSocialGraph(db as unknown as TestDatabase);
    const guest = await seedSocialGraph(db as unknown as TestDatabase);
    const ownerHeaders = await headers(guest.accountId);
    const id = newId<string>();
    const joinedAt = new Date('2026-10-01T00:00:00.000Z');
    await db.insert(conversations).values({
      id, socialGraphId: host.graphId, type: 'group', createdByActorId: host.humanActorId,
    });
    await db.insert(conversationMembers).values([host.humanActorId, host.characterActorId, guest.humanActorId].map(actorId => ({
      conversationId: id, actorId, status: 'active' as const,
      joinedAt: actorId === guest.humanActorId ? joinedAt : new Date(+joinedAt - 10_000),
    })));
    const sample = (sequence: number, content: string, offset: number, senderActorId = host.humanActorId) => ({
      id: newId<string>(), conversationId: id, senderActorId, sequence,
      clientIdempotencyKey: newId<string>(), kind: 'text' as const, content,
      createdAt: new Date(+joinedAt + offset),
    });
    const earlier = sample(1, 'Earlier human', -2);
    const delayed = sample(2, 'Earlier generated future bubble', 3000, host.characterActorId);
    const equal = sample(3, 'Valid legacy exact admission timestamp', 0);
    const later = sample(4, 'Valid legacy message without receipt', 1);
    const generatedLater = sample(5, 'Valid legacy generated receipt', 4, host.characterActorId);
    await db.insert(messages).values([earlier, delayed, equal, later, generatedLater]);
    const receipt = (row: ReturnType<typeof sample>, offset: number, sender = row.senderActorId) => ({
      socialGraphId: host.graphId, conversationId: id, actorId: sender, type: 'message_sent',
      payload: { messageId: row.id, sequence: row.sequence }, visibilityPolicy: { conversation: id },
      occurredAt: new Date(+joinedAt + offset), idempotencyKey: newId<string>(),
    });
    await db.insert(worldEvents).values([
      receipt(delayed, -1), receipt(generatedLater, 2),
      // Wrong author's receipt is not evidence against legitimate history.
      receipt(later, -1, host.characterActorId),
      // A contradictory receipt is not evidence of the message's timing.
      { ...receipt(equal, -1), payload: { messageId: equal.id, sequence: 'invalid' } },
      { ...receipt(later, -1), socialGraphId: guest.graphId },
      { ...receipt(later, -1), conversationId: newId<string>() },
    ]);
    expect.soft((await history(id, ownerHeaders)).map(row => row.id)).toEqual([equal.id, later.id, generatedLater.id]);
    expect.soft((await archive(id, ownerHeaders)).map(row => row.id)).toEqual([equal.id, later.id, generatedLater.id]);
    const prompt = await compilePrompt(db, { actorId: host.characterActorId, conversationId: id, burstId: '' });
    expect.soft(prompt.recentEvents).toContain('Valid legacy message without receipt');
    expect.soft(prompt.recentEvents).not.toContain('Earlier generated future bubble');
    const audience = (await readPromptAudience(db, id))!;
    // Legacy persisted scopes did not contain a sequence boundary. Retain
    // them only while all membership records are still legacy.
    const legacyScope = {
      ...prompt.provenance!.scope,
      members: prompt.provenance!.scope.members.map(({ id, joinedAt }) => ({ id, joinedAt })),
    };
    expect(await isPromptScopeCurrent(db, audience, host.characterActorId, legacyScope)).toBe(true);
    await db.update(conversationMembers).set({ historyAfterSequence: 2 }).where(and(
      eq(conversationMembers.conversationId, id), eq(conversationMembers.actorId, guest.humanActorId),
    ));
    expect(await isPromptScopeCurrent(db, (await readPromptAudience(db, id))!, host.characterActorId, legacyScope)).toBe(false);
  });

  it('re-admission establishes a new boundary, while retrying the same invitation does not move it', async () => {
    const s = await createGroup();
    expect((await accept(s)).statusCode).toBe(200);
    expect((await membership(s)).historyAfterSequence).toBe(-1);
    const first = await send(s, s.guestHeaders, 'Earlier membership message');
    expect(first.statusCode).toBe(201);
    // Old history includes deliberately future-dated display metadata.
    await db.update(messages).set({ createdAt: new Date(Date.now() + 60_000) }).where(eq(messages.id, first.json<{ id: string }>().id));
    await db.update(conversationMembers).set({ status: 'left', leftAt: new Date() }).where(and(
      eq(conversationMembers.conversationId, s.conversationId), eq(conversationMembers.actorId, s.guest.humanActorId),
    ));
    const reinvite = await app.inject({
      method: 'POST', url: `/v1/conversations/${s.conversationId}/invitations`,
      headers: s.hostHeaders, payload: { inviteeActorId: s.guest.humanActorId },
    });
    expect(reinvite.statusCode).toBe(201);
    const newInvitation = reinvite.json<{ id: string }>().id;
    expect(await membership(s)).toMatchObject({ status: 'invited', joinedAt: null, historyAfterSequence: null });
    expect((await accept(s, newInvitation)).statusCode).toBe(200);
    const readmitted = await membership(s);
    expect(readmitted.historyAfterSequence).toBe(first.json<{ sequence: number }>().sequence);
    const later = await send(s, s.hostHeaders, 'After readmission');
    expect(later.statusCode).toBe(201);
    expect((await accept(s, newInvitation)).json()).toMatchObject({ idempotent: true });
    expect(await membership(s)).toMatchObject({ historyAfterSequence: readmitted.historyAfterSequence, joinedAt: readmitted.joinedAt });
    expect.soft((await history(s.conversationId, s.guestHeaders)).map(row => row.id)).toEqual([later.json().id]);
    expect.soft((await archive(s.conversationId, s.guestHeaders)).map(row => row.id)).toEqual([later.json().id]);
    const ownEvents = await app.inject({ method: 'GET', url: '/v1/world-events?types=message_sent', headers: s.guestHeaders });
    expect(ownEvents.statusCode).toBe(200);
    expect(ownEvents.json().items).toEqual([]);
  });

  it('captures sequence zero rather than treating existing zero as empty history', async () => {
    const s = await createGroup();
    const legacyZero = newId<string>();
    await db.insert(messages).values({
      id: legacyZero, conversationId: s.conversationId, senderActorId: s.host.humanActorId,
      sequence: 0, clientIdempotencyKey: legacyZero, kind: 'text', content: 'Legacy sequence zero',
      createdAt: new Date(Date.now() + 60_000),
    });
    expect((await history(s.conversationId, s.hostHeaders)).map(row => row.id)).toEqual([legacyZero]);
    expect((await accept(s)).statusCode).toBe(200);
    expect((await membership(s)).historyAfterSequence).toBe(0);
    expect(await history(s.conversationId, s.guestHeaders)).toEqual([]);
    const next = await send(s, s.hostHeaders, 'First message after sequence zero');
    expect(next.statusCode).toBe(201);
    expect(next.json().sequence).toBe(1);
    expect((await history(s.conversationId, s.guestHeaders)).map(row => row.id)).toEqual([next.json().id]);
  });

  it('denies orphan, contradictory and deleted group receipts without changing direct history', async () => {
    const s = await createGroup();
    expect((await accept(s)).statusCode).toBe(200);
    const visible = await send(s, s.hostHeaders, 'Visible group message');
    const row = visible.json<{ id: string; sequence: number }>();
    expect(visible.statusCode).toBe(201);
    const fixtureReceipt = {
      socialGraphId: s.host.graphId, conversationId: s.conversationId,
      actorId: s.host.humanActorId, type: 'message_sent',
      visibilityPolicy: { conversation: s.conversationId },
    };
    const invalid = [
      { payload: { messageId: 'not-a-uuid' } },
      { payload: { messageId: row.id + 'extra'.repeat(1000) } },
      { actorId: s.guest.humanActorId, payload: { messageId: row.id } },
      { payload: { messageId: row.id, sequence: row.sequence + 1 } },
      { payload: { messageId: row.id, burstId: newId<string>() } },
      { socialGraphId: s.guest.graphId, payload: { messageId: row.id } },
      { type: 'message_burst_closed', payload: { burstId: newId<string>() } },
      // Valid message but explicitly restricted to somebody else.
      { visibilityPolicy: { conversation: s.conversationId, participants: [s.host.humanActorId] },
        payload: { messageId: row.id } },
    ];
    await db.insert(worldEvents).values(invalid.map(fields => ({
      ...fixtureReceipt, ...fields, idempotencyKey: newId<string>(),
    })));
    const delta = await events(s.conversationId, s.guestHeaders);
    expect(delta.filter(event => event.type === 'message_sent').map(event => event.payload.messageId)).toEqual([row.id]);
    expect(delta.filter(event => event.type === 'message_burst_closed')).toEqual([]);
    const closed = await closeBurst(s, s.hostHeaders);
    await db.insert(worldEvents).values({
      ...fixtureReceipt, type: 'message_burst_closed',
      payload: { burstId: closed, reason: 'contradictory' }, idempotencyKey: newId<string>(),
    });
    expect((await events(s.conversationId, s.guestHeaders)).filter(event => event.type === 'message_burst_closed')).toHaveLength(1);
    await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, row.id));
    expect(await history(s.conversationId, s.guestHeaders)).toEqual([]);
    expect(await archive(s.conversationId, s.guestHeaders)).toEqual([]);
    expect((await events(s.conversationId, s.guestHeaders))
      .filter(event => ['message_sent', 'message_burst_closed'].includes(event.type))).toEqual([]);
    // Direct history never depends on the new group watermark.
    const direct = newId<string>();
    await db.insert(conversations).values({
      id: direct, type: 'direct', socialGraphId: s.host.graphId, createdByActorId: s.host.humanActorId,
    });
    await db.insert(conversationMembers).values({
      conversationId: direct, actorId: s.guest.humanActorId, status: 'active', historyAfterSequence: 100,
    });
    const directMessage = newId<string>();
    await db.insert(messages).values({
      id: directMessage, conversationId: direct, senderActorId: s.host.humanActorId,
      sequence: 0, clientIdempotencyKey: directMessage, kind: 'text', content: 'Legacy direct history',
    });
    expect((await history(direct, s.guestHeaders)).map(row => row.id)).toEqual([directMessage]);
  });

  it.runIf(Boolean(nativeUrl))('serializes admission behind an earlier append, including its tombstone boundary', async () => {
    const s = await createGroup();
    const ready = gate();
    const release = gate();
    let writerPid = 0;
    const oldWrite = withConversationWrite(db, s.conversationId, async (tx, conversation) => {
      const row = await appendConversationMessage(tx, conversation!, {
        senderActorId: s.host.humanActorId, clientIdempotencyKey: newId<string>(),
        kind: 'text', content: 'Uncommitted earlier append',
        createdAt: new Date(Date.now() + 60_000),
      }, { openBurst: true });
      // The boundary includes all allocated sequences, even deleted rows.
      await tx.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, row.id));
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      writerPid = backend!.pid;
      ready.open();
      await release.wait;
      return row;
    });
    await Promise.race([ready.wait, oldWrite.then(() => { throw new Error('Writer released unexpectedly'); })]);
    const decision = accept(s);
    try {
      await blockedBy(writerPid);
    } finally {
      release.open();
    }
    const [old, accepted] = await Promise.all([oldWrite, decision]);
    expect(accepted.statusCode).toBe(200);
    expect((await membership(s)).historyAfterSequence).toBe(old.sequence);
    expect((await send(s, s.hostHeaders, 'After serialized admission')).statusCode).toBe(201);
    expect((await history(s.conversationId, s.guestHeaders)).map(row => row.content)).toEqual(['After serialized admission']);
  });

  it.runIf(Boolean(nativeUrl))('serializes a waiting append behind admission despite its earlier transaction timestamp', async () => {
    const s = await createGroup();
    const ready = gate();
    const release = gate();
    let actorPid = 0;
    const actorLock = db.transaction(async tx => {
      await tx.select({ id: actors.id }).from(actors).where(eq(actors.id, s.guest.humanActorId)).for('update');
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      actorPid = backend!.pid;
      ready.open();
      await release.wait;
    });
    await Promise.race([ready.wait, actorLock.then(() => { throw new Error('Actor lock released unexpectedly'); })]);
    const decision = accept(s);
    let later: ReturnType<typeof send>;
    try {
      const admissionPid = await blockedBy(actorPid);
      later = send(s, s.hostHeaders, 'Waiting append after admission');
      await blockedBy(admissionPid);
    } finally {
      release.open();
    }
    const [, accepted, sent] = await Promise.all([actorLock, decision, later!]);
    expect(accepted.statusCode).toBe(200);
    expect(sent.statusCode).toBe(201);
    const [row] = await db.select().from(messages).where(eq(messages.id, sent.json().id));
    const admitted = await membership(s);
    expect(admitted.historyAfterSequence).toBe(-1);
    // Transaction-start time is earlier; the append receipt is stamped
    // after the lock, and the authorization follows its actual sequence.
    expect(row!.createdAt.getTime()).toBeLessThan(admitted.joinedAt!.getTime());
    const [receipt] = await db.select().from(worldEvents).where(and(
      eq(worldEvents.conversationId, s.conversationId), eq(worldEvents.type, 'message_sent'),
    ));
    expect(receipt!.occurredAt.getTime()).toBeGreaterThanOrEqual(admitted.joinedAt!.getTime());
    expect((await history(s.conversationId, s.guestHeaders)).map(row => row.id)).toEqual([row!.id]);
    expect((await events(s.conversationId, s.guestHeaders)).filter(event => event.type === 'message_sent')
      .map(event => event.payload.messageId)).toEqual([row!.id]);
  });
});
