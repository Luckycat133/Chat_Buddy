import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, ne } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../../db/index.js';
import {
  actorCapabilitySettings, conversationMembers, conversations, messages,
  relationships, toolExecutions, worldEvents,
} from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { issueTokens } from '../auth/session.js';
import { buildServer } from '../index.js';
import { resetServerEnvForTests } from '../config.js';
import { closeTestDatabase, createTestDatabase, type TestDatabase } from '../test/pglite.js';
import { seedSocialGraph } from '../test/fixtures.js';
import type * as Gateway from './model-gateway.js';
import type * as Capabilities from '../capabilities/index.js';

const { complete, weather } = vi.hoisted(() => ({ complete: vi.fn(), weather: vi.fn() }));
vi.mock('./model-gateway.js', async (importOriginal) => ({
  ...await importOriginal<typeof Gateway>(),
  createChatCompletion: complete,
}));
vi.mock('../capabilities/index.js', async (importOriginal) => ({
  ...await importOriginal<typeof Capabilities>(),
  fetchWeather: weather,
}));
const { generateRepliesForConversation } = await import('./generation.js');

let db: Database;
let pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'];
let app: FastifyInstance;

beforeEach(async () => {
  const fixture = await createTestDatabase();
  pg = fixture.pg;
  db = fixture.db as unknown as Database;
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/test';
  process.env.PUBLIC_WEB_URL = 'http://127.0.0.1:5173';
  process.env.SESSION_SIGNING_KEY = '0'.repeat(32);
  resetServerEnvForTests();
  complete.mockReset();
  weather.mockReset();
  app = await buildServer({ db, listen: false });
});

afterEach(async () => {
  await app?.close();
  if (pg) await closeTestDatabase(pg);
  resetServerEnvForTests();
});

function reply(text: string) {
  return { model: 'fixture-model', content: JSON.stringify({ messages: [{ target: 'current_conversation', text }] }) };
}

async function scene(options: { closed?: boolean; group?: boolean } = {}) {
  const owner = await seedSocialGraph(db as unknown as TestDatabase);
  const other = options.group ? await seedSocialGraph(db as unknown as TestDatabase) : null;
  const peers = [owner.characterActorId, ...(other ? [other.characterActorId] : [])];
  const conversationId = newId<string>();
  const relationshipId = newId<string>();
  await db.insert(relationships).values({
    id: relationshipId, socialGraphId: owner.graphId, state: 'accepted',
    actorAId: owner.characterActorId, actorBId: owner.humanActorId, initiatedBy: owner.humanActorId,
  });
  await db.insert(conversations).values({
    id: conversationId, socialGraphId: owner.graphId,
    type: options.group ? 'group' : 'direct', createdByActorId: owner.humanActorId,
  });
  await db.insert(conversationMembers).values([owner.humanActorId, ...peers].map(actorId => ({
    conversationId, actorId, status: 'active' as const, joinedAt: new Date(Date.now() - 1000),
  })));
  const tokens = await issueTokens(db, owner.accountId);
  const headers = { authorization: `Bearer ${tokens.accessToken}` };
  const sent = await app.inject({
    method: 'POST', url: `/v1/conversations/${conversationId}/messages`, headers,
    payload: { clientIdempotencyKey: `fixture-${conversationId}`, content: 'Synthetic request' },
  });
  expect(sent.statusCode).toBe(201);
  const [input] = await db.select().from(messages).where(eq(messages.id, sent.json<{ id: string }>().id));
  const burstId = input!.burstId!;
  if (options.closed !== false) {
    const closed = await app.inject({
      method: 'POST', url: `/v1/conversations/${conversationId}/bursts/close`, headers,
      payload: {},
    });
    expect(closed.json()).toEqual({ closed: burstId });
  }
  return { owner, peers, relationshipId, conversationId, burstId, headers };
}

type Scene = Awaited<ReturnType<typeof scene>>;
function generate(s: Scene) {
  return generateRepliesForConversation(db, s.conversationId, s.burstId);
}
function answers(s: Scene) {
  return db.select().from(messages).where(and(
    eq(messages.conversationId, s.conversationId),
    ne(messages.senderActorId, s.owner.humanActorId),
  )).orderBy(asc(messages.sequence));
}
function preference(s: Scene, allowDirectMessage: boolean) {
  return app.inject({
    method: 'PATCH', url: `/v1/relationships/${s.relationshipId}/preference`,
    headers: s.headers, payload: { allowDirectMessage },
  });
}
function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('ordinary generation lifecycle', () => {
  it('does not generate another reply for the same closed burst while its first request is in flight', async () => {
    const s = await scene();
    const deferred = defer<ReturnType<typeof reply>>();
    const entered = defer<void>();
    const duplicateEntered = defer<void>();
    complete.mockImplementation(async () => {
      if (complete.mock.calls.length === 1) entered.resolve();
      else duplicateEntered.resolve();
      return deferred.promise;
    });
    const first = generate(s);
    await entered.promise;
    const second = generate(s);
    // Either the duplicate worker stops without calling the provider, or
    // the defective baseline actually launches another provider request.
    await Promise.race([duplicateEntered.promise, second]);
    deferred.resolve(reply('Only one answer'));
    await Promise.all([first, second]);
    expect(complete).toHaveBeenCalledTimes(1);
    expect((await answers(s)).map(row => row.content)).toEqual(['Only one answer']);
  });

  it('does not let one failed group character prevent another from completing, and retries only the failed actor', async () => {
    const s = await scene({ group: true });
    complete.mockRejectedValueOnce(new Error('synthetic model unavailable'))
      .mockResolvedValue(reply('Independent answer'));
    await generate(s);
    expect(complete).toHaveBeenCalledTimes(2);
    const first = await answers(s);
    expect(first).toHaveLength(1);
    complete.mockResolvedValue(reply('Recovered answer'));
    await generate(s);
    const final = await answers(s);
    expect(complete).toHaveBeenCalledTimes(3);
    expect(new Set(final.map(row => row.senderActorId))).toEqual(new Set(s.peers));
    expect(final.map(row => row.content)).toEqual(['Independent answer', 'Recovered answer']);
  });

  it('does not start generation for an open, still-extending expression burst', async () => {
    const s = await scene({ closed: false });
    complete.mockResolvedValue(reply('Premature answer'));
    await generate(s);
    expect(complete).not.toHaveBeenCalled();
    expect(await answers(s)).toEqual([]);
  });

  it('honors the target human\'s explicit direct-message denial before any provider call', async () => {
    const s = await scene();
    expect((await preference(s, false)).statusCode).toBe(200);
    complete.mockResolvedValue(reply('Denied answer'));
    await generate(s);
    expect(complete).not.toHaveBeenCalled();
    expect(await answers(s)).toEqual([]);
  });

  it('retires the original claim when direct consent is revoked and restored before its late callback', async () => {
    const s = await scene();
    const entered = defer<void>();
    const deferred = defer<ReturnType<typeof reply>>();
    complete.mockImplementation(async () => { entered.resolve(); return deferred.promise; });
    const pending = generate(s);
    await entered.promise;
    try {
      expect((await preference(s, false)).statusCode).toBe(200);
      expect((complete.mock.calls[0]![0]!.signal as AbortSignal).aborted).toBe(true);
      await pending; // must stop waiting even though the provider has not resolved
      expect((await preference(s, true)).statusCode).toBe(200);
    } finally {
      deferred.resolve(reply('Old revoked reply'));
      await pending;
    }
    expect(await answers(s)).toEqual([]);
    await generate(s);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await answers(s)).toEqual([]);
  });

  it('does not send a follow-up tool or model request after the owner account is deleted in flight', async () => {
    const s = await scene();
    await db.insert(actorCapabilitySettings).values({
      actorId: s.owner.humanActorId, weatherConsentAt: new Date(), weatherCity: 'Synthetic private city',
    });
    const entered = defer<void>();
    const deferred = defer<{ model: string; content: string }>();
    complete.mockImplementationOnce(async () => { entered.resolve(); return deferred.promise; })
      .mockResolvedValue(reply('Late answer'));
    weather.mockResolvedValue({ city: 'Synthetic private city', temperatureC: 10, condition: 'clear', observedAt: '2026-01-01T00:00:00Z', source: 'fixture' });
    const pending = generate(s);
    await entered.promise;
    try {
      const deletion = await app.inject({
        method: 'POST', url: '/v1/account/delete', headers: s.headers,
        payload: { confirmation: 'delete my account' },
      });
      expect(deletion.statusCode).toBe(200);
      expect((complete.mock.calls[0]![0]!.signal as AbortSignal).aborted).toBe(true);
      await pending;
    } finally {
      deferred.resolve({
        model: 'fixture-model',
        content: JSON.stringify({ messages: [], tool_requests: [{ toolName: 'weather', arguments: {} }] }),
      });
      await pending;
    }
    expect(weather).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await db.select().from(toolExecutions)).toEqual([]);
    expect(await answers(s)).toEqual([]);
  });

  it('reserves later group characters too and canonicalizes uppercase burst retries', async () => {
    const s = await scene({ group: true });
    const entered = defer<void>();
    const deferred = defer<ReturnType<typeof reply>>();
    complete.mockImplementationOnce(async () => { entered.resolve(); return deferred.promise; })
      .mockResolvedValue(reply('Second independent response'));
    const first = generate(s);
    await entered.promise;
    try {
      await generateRepliesForConversation(db, s.conversationId.toUpperCase(), s.burstId.toUpperCase());
      expect(complete).toHaveBeenCalledTimes(1);
    } finally {
      deferred.resolve(reply('First response'));
      await first;
    }
    expect(complete).toHaveBeenCalledTimes(2);
    await generateRepliesForConversation(db, s.conversationId, s.burstId.toUpperCase());
    expect(complete).toHaveBeenCalledTimes(2);
    expect(await answers(s)).toHaveLength(2);
  });

  it('keeps the committed reply idempotent even for separate process-local ownership registries', async () => {
    const s = await scene();
    // A distinct handle backed by the same SQL database models a second
    // registry. Durable provider-call deduplication is intentionally not
    // promised; final rows/events must still commit exactly once.
    const independent = new Proxy(db, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const both = defer<void>();
    const result = defer<ReturnType<typeof reply>>();
    complete.mockImplementation(async () => {
      if (complete.mock.calls.length === 2) both.resolve();
      return result.promise;
    });
    const jobs = [generate(s), generateRepliesForConversation(independent, s.conversationId, s.burstId)];
    await both.promise;
    result.resolve(reply('Single durable reply'));
    await Promise.all(jobs);
    const rows = await answers(s);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(rows.map(row => row.content)).toEqual(['Single durable reply']);
    const receipts = await db.select().from(worldEvents).where(and(
      eq(worldEvents.conversationId, s.conversationId), eq(worldEvents.type, 'message_sent'),
      eq(worldEvents.actorId, s.owner.characterActorId),
    ));
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.payload).toMatchObject({ messageId: rows[0]?.id });
  });

  it('fences an already-started weather lookup, retaining only its unconfirmed audit', async () => {
    const s = await scene();
    await db.insert(actorCapabilitySettings).values({
      actorId: s.owner.humanActorId, weatherConsentAt: new Date(), weatherCity: 'Synthetic private city',
    });
    complete.mockResolvedValueOnce({
      model: 'fixture-model', content: JSON.stringify({ messages: [], tool_requests: [{ toolName: 'weather', arguments: {} }] }),
    }).mockResolvedValue(reply('Forbidden follow-up'));
    const entered = defer<AbortSignal>();
    const deferred = defer<{ city: string; temperatureC: number; condition: string; observedAt: string; source: string }>();
    weather.mockImplementation(async (_query, signal: AbortSignal) => {
      entered.resolve(signal);
      return deferred.promise;
    });
    const pending = generate(s);
    const signal = await entered.promise;
    try {
      expect((await preference(s, false)).statusCode).toBe(200);
      expect(signal.aborted).toBe(true);
      await pending;
    } finally {
      deferred.resolve({ city: 'Synthetic private city', temperatureC: 10, condition: 'clear', observedAt: '2026-01-01T00:00:00Z', source: 'late fixture' });
      await pending;
    }
    expect(complete).toHaveBeenCalledTimes(1);
    expect(weather).toHaveBeenCalledTimes(1);
    const [audit] = await db.select().from(toolExecutions);
    expect(audit).toMatchObject({ permissionState: 'failed', result: { error: 'reply_cancelled_or_revoked' } });
    expect(JSON.stringify(audit?.result)).not.toContain('Synthetic private city');
    expect(await answers(s)).toEqual([]);
  });

  it('does not execute weather a second time or publish a pre-tool draft when its follow-up only echoes the burst', async () => {
    const s = await scene();
    await db.insert(actorCapabilitySettings).values({
      actorId: s.owner.humanActorId, weatherConsentAt: new Date(), weatherCity: 'Fixture City',
    });
    complete.mockResolvedValueOnce({
      model: 'fixture-model', content: JSON.stringify({
        messages: [{ target: 'current_conversation', text: 'Unverified pre-tool draft' }],
        tool_requests: [{ toolName: 'weather', arguments: {} }],
      }),
    }).mockResolvedValue(reply('Synthetic request'));
    weather.mockResolvedValue({ city: 'Fixture City', temperatureC: 14, condition: 'clear', observedAt: '2026-01-01T00:00:00Z', source: 'fixture' });
    await generate(s);
    expect(weather).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(await answers(s)).toEqual([]);
    const [audit] = await db.select().from(toolExecutions);
    expect(audit?.permissionState).toBe('succeeded');
  });

  it('preserves a deliberate silent decision without retry, raw control token or a fallback apology', async () => {
    const s = await scene({ group: true });
    complete.mockResolvedValue({ model: 'fixture-model', content: '[SILENCE]' });
    await generate(s);
    await generate(s);
    expect(complete).toHaveBeenCalledTimes(2); // one distinct decision for each eligible actor
    expect(await answers(s)).toEqual([]);
  });

  it('does not duplicate an older message-only AI receipt when its authoritative event is missing', async () => {
    const s = await scene();
    const prior = newId<string>();
    await db.insert(messages).values({
      id: prior, conversationId: s.conversationId, senderActorId: s.owner.characterActorId,
      sequence: 2, clientIdempotencyKey: `ai:burst:${s.burstId}:${s.owner.characterActorId}:0`,
      kind: 'text', content: 'Historical answer', status: 'accepted',
    });
    complete.mockResolvedValue(reply('Duplicate answer'));
    await generate(s);
    expect(complete).not.toHaveBeenCalled();
    expect((await answers(s)).map(row => row.id)).toEqual([prior]);
    expect(await db.select().from(worldEvents).where(eq(worldEvents.type, 'message_sent'))).toHaveLength(1);
  });
});
