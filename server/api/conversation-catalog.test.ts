import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../../db/index.js';
import { actors, conversations, conversationMembers, messages, worldEvents } from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { MIRA_WELCOME_MESSAGE_KEY } from '../../shared/contracts/message.js';
import { ConversationCatalogSchema } from '../../shared/contracts/conversation.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import { buildServer } from '../index.js';
import { seedSocialGraph, type SeededGraph } from '../test/fixtures.js';
import { createNativeTestDatabase } from '../test/native-postgres.js';
import { closeTestDatabase, createTestDatabase, type TestDatabase } from '../test/pglite.js';

let app: FastifyInstance;
let db: Database;
let closeFixture: (() => Promise<void>) | undefined;
const nativeUrl = process.env.CHAT_BUDDY_CATALOG_TEST_PG_URL;
beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('DATABASE_URL', 'postgres://127.0.0.1:5432/test');
  vi.stubEnv('SESSION_SIGNING_KEY', '0'.repeat(32));
  vi.stubEnv('LOG_LEVEL', 'silent');
  resetServerEnvForTests();
  if (nativeUrl) {
    const fixture = await createNativeTestDatabase(nativeUrl);
    db = fixture.db;
    closeFixture = fixture.close;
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

async function owner() {
  const graph = await seedSocialGraph(db as unknown as TestDatabase);
  const headers = { authorization: `Bearer ${(await issueTokens(db, graph.accountId)).accessToken}` };
  return { ...graph, headers };
}
type Owner = Awaited<ReturnType<typeof owner>>;
type CatalogRow = {
  id: string; type: string; publicName: string | null; memberStatus: string;
  latest: { kind: string; preview: string | null; status: string; sequence: number } | null;
  activityAt: string; welcomeUnread?: boolean;
};
type Catalog = {
  items: CatalogRow[];
  catalog?: { nextCursor: string | null; firstContact: CatalogRow | null; onboarding: 'active' | 'missing' | 'unavailable' };
};
async function addConversation(o: SeededGraph, options: Partial<typeof conversations.$inferInsert> = {}, membership: Partial<typeof conversationMembers.$inferInsert> = {}) {
  const id = newId<string>();
  await db.insert(conversations).values({
    id, socialGraphId: o.graphId, type: 'direct', publicName: 'Synthetic chat',
    createdByActorId: o.humanActorId, ...options,
  });
  await db.insert(conversationMembers).values({
    conversationId: id, actorId: o.humanActorId, status: 'active', joinedAt: new Date(0),
    ...membership,
  });
  return id;
}
async function message(o: SeededGraph, conversationId: string, sequence: number, content: string, options: Partial<typeof messages.$inferInsert> = {}) {
  const id = newId<string>();
  await db.insert(messages).values({
    id, conversationId, senderActorId: o.characterActorId, sequence, content,
    clientIdempotencyKey: newId<string>(), kind: 'text', ...options,
  });
  return id;
}
function request(o: Owner, query = '') {
  return app.inject({ method: 'GET', url: '/v1/conversations' + query, headers: o.headers });
}
async function get(o: Owner, query = '?catalog=1') {
  const response = await request(o, query);
  expect(response.statusCode).toBe(200);
  const result = response.json<Catalog>();
  if (query.includes('catalog=1')) ConversationCatalogSchema.parse(result);
  return result;
}

describe('authorized conversation catalog', () => {
  it('preserves the exact legacy envelope and targeted lookup, but finds a recently active old chat beyond the old creation cap', async () => {
    const o = await owner();
    const entries = Array.from({ length: 205 }, (_, index) => ({
      id: newId<string>(), socialGraphId: o.graphId, createdByActorId: o.humanActorId,
      type: 'direct' as const, publicName: `Chat ${index}`, createdAt: new Date(1700000000000 + index * 1000),
    }));
    await db.insert(conversations).values(entries);
    await db.insert(conversationMembers).values(entries.map(row => ({
      conversationId: row.id, actorId: o.humanActorId, status: 'active' as const, joinedAt: new Date(0),
    })));
    const old = entries[0]!.id;
    await message(o, old, 1, 'Most recent visible activity', { createdAt: new Date(1800000000000) });
    const legacy = await get(o, '');
    expect(Object.keys(legacy)).toEqual(['items']);
    expect(legacy.items).toHaveLength(200);
    expect(legacy.items.some(row => row.id === old)).toBe(false);
    expect((await get(o, '?ids=' + old)).items.map(row => row.id)).toEqual([old]);

    const first = await get(o, '?catalog=1&limit=3');
    expect.soft(first.items.map(row => row.id)).toEqual([old, entries[204]!.id, entries[203]!.id]);
    expect.soft(first.items[0]?.latest?.preview).toBe('Most recent visible activity');
    expect.soft(first.catalog?.onboarding).toBe('missing');
    expect.soft(first.catalog?.nextCursor).toBeTruthy();
    const seen = new Set(first.items.map(row => row.id));
    if (first.catalog?.nextCursor) {
      const second = await get(o, '?catalog=1&limit=200&cursor=' + encodeURIComponent(first.catalog.nextCursor));
      expect.soft(second.items).toHaveLength(200);
      second.items.forEach(row => { expect(seen.has(row.id)).toBe(false); seen.add(row.id); });
      expect.soft(second.catalog?.nextCursor).toBeTruthy();
      const third = await get(o, '?catalog=1&limit=200&cursor=' + encodeURIComponent(second.catalog!.nextCursor!));
      expect.soft(third.items).toHaveLength(2);
      third.items.forEach(row => { expect(seen.has(row.id)).toBe(false); seen.add(row.id); });
      expect.soft(third.catalog?.nextCursor).toBeNull();
      expect.soft(seen.size).toBe(205);
    }
  });

  it('returns only active non-hidden membership and latest visible non-deleted sequence previews, never pre-admission or binary image content', async () => {
    const o = await owner();
    const outsider = await owner();
    const group = await addConversation(o, { type: 'group' }, { historyAfterSequence: 30 });
    await message(o, group, 1, 'Private older group history', { createdAt: new Date(1900000000000) });
    await message(o, group, 31, 'Visible current group text', { createdAt: new Date(1740000000000) });
    await message(o, group, 32, 'Deleted last row', { createdAt: new Date(1910000000000), deletedAt: new Date() });
    const emptyGroup = await addConversation(o, { type: 'group', publicName: 'Newly joined' }, { historyAfterSequence: 50 });
    await message(o, emptyGroup, 50, 'Invisible former message');
    const image = await addConversation(o, { publicName: 'Image thread' });
    await message(o, image, 1, 'data:image/png;base64,' + 'A'.repeat(2000), { kind: 'image' });
    const invited = await addConversation(o, {}, { status: 'invited' });
    await message(o, invited, 1, 'Invited-only secret');
    const left = await addConversation(o, {}, { status: 'left' });
    const hidden = await addConversation(o, { type: 'hidden_ai_direct' });
    const foreign = await addConversation(outsider);
    const result = await get(o);
    expect.soft(new Set(result.items.map(row => row.id))).toEqual(new Set([group, emptyGroup, image]));
    expect.soft(result.items.find(row => row.id === group)?.latest).toMatchObject({ preview: 'Visible current group text', sequence: 31, kind: 'text' });
    expect.soft(result.items.find(row => row.id === emptyGroup)?.latest).toBeNull();
    expect.soft(result.items.find(row => row.id === image)?.latest).toMatchObject({ kind: 'image', preview: null });
    for (const id of [invited, left, hidden, foreign]) expect.soft(result.items.some(row => row.id === id)).toBe(false);
    expect.soft(JSON.stringify(result)).not.toContain('Private older group history');
    expect.soft(JSON.stringify(result)).not.toContain('Deleted last row');
    expect.soft(JSON.stringify(result)).not.toContain('data:image');
  });

  it('keeps the actual first contact outside the page cap, redacts state facts, and updates only the historical welcome unread marker without writing on GET', async () => {
    const o = await owner();
    const contact = await addConversation(o, {
      publicName: 'onboarding:{"state":"learn_name","facts":{"private":"Synthetic private onboarding fact"}}',
      createdAt: new Date(1600000000000),
    });
    await message(o, contact, 1, 'Actual welcome', { clientIdempotencyKey: MIRA_WELCOME_MESSAGE_KEY });
    await message(o, contact, 2, 'Latest visible contact reply');
    const other = await addConversation(o, { publicName: 'Ordinary chat', createdAt: new Date(1900000000000) });
    const before = await db.select({ id: worldEvents.id }).from(worldEvents).where(eq(worldEvents.socialGraphId, o.graphId));
    const first = await get(o, '?catalog=1&limit=1');
    expect.soft(first.items.map(row => row.id)).toEqual([other]);
    expect.soft(first.catalog?.onboarding).toBe('active');
    expect.soft(first.catalog?.firstContact).toMatchObject({
      id: contact, publicName: null, welcomeUnread: true, latest: { preview: 'Latest visible contact reply' },
    });
    expect.soft(first.catalog?.nextCursor).toBeNull();
    expect.soft(JSON.stringify(first)).not.toContain('Synthetic private onboarding fact');
    await db.update(conversationMembers).set({ lastReadSequence: 1 }).where(and(
      eq(conversationMembers.conversationId, contact), eq(conversationMembers.actorId, o.humanActorId),
    ));
    const read = await get(o);
    expect.soft(read.catalog?.firstContact?.welcomeUnread).toBe(false);
    await db.update(conversations).set({ status: 'deleted' }).where(eq(conversations.id, contact));
    const removed = await get(o);
    expect.soft(removed.catalog).toEqual({ nextCursor: null, onboarding: 'unavailable', firstContact: null });
    expect.soft(removed.items.map(row => row.id)).toEqual([other]);
    expect(await db.select({ id: worldEvents.id }).from(worldEvents).where(eq(worldEvents.socialGraphId, o.graphId))).toEqual(before);
  });

  it('uses lossless microsecond activity keysets and stable UUID tie-breaks', async () => {
    const o = await owner();
    const sameTime = ['2026-12-31T10:00:00.123001Z', '2026-12-31T10:00:00.123002Z', '2026-12-31T10:00:00.123002Z'];
    const ids: string[] = [];
    for (const at of sameTime) {
      const id = await addConversation(o);
      ids.push(id);
      await db.update(conversations).set({ createdAt: sql`${at}::timestamptz` }).where(eq(conversations.id, id));
    }
    const expected = [ids[1]!, ids[2]!].sort().reverse().concat(ids[0]!);
    const first = await get(o, '?catalog=1&limit=1');
    expect.soft(first.items.map(row => row.id)).toEqual(expected.slice(0, 1));
    expect.soft(first.catalog?.nextCursor).toBeTruthy();
    if (first.catalog?.nextCursor) {
      const second = await get(o, '?catalog=1&limit=1&cursor=' + encodeURIComponent(first.catalog.nextCursor));
      expect.soft(second.items.map(row => row.id)).toEqual(expected.slice(1, 2));
      const third = await get(o, '?catalog=1&limit=1&cursor=' + encodeURIComponent(second.catalog!.nextCursor!));
      expect.soft(third.items.map(row => row.id)).toEqual(expected.slice(2));
      expect.soft(third.catalog?.nextCursor).toBeNull();
    }
  });

  it.skipIf(!nativeUrl)('keeps the first-contact summary and welcome marker in one native snapshot across a concurrent commit', async () => {
    const o = await owner();
    const contact = await addConversation(o, { publicName: 'onboarding:{"state":"welcome","facts":{}}' });
    await message(o, contact, 1, 'Old visible welcome', { clientIdempotencyKey: MIRA_WELCOME_MESSAGE_KEY });
    let locked!: () => void, release!: () => void;
    const lockReady = new Promise<void>(resolve => { locked = resolve; });
    const continueWrite = new Promise<void>(resolve => { release = resolve; });
    const writer = db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE messages IN ACCESS EXCLUSIVE MODE`);
      locked();
      await continueWrite;
      await tx.insert(messages).values({
        conversationId: contact, senderActorId: o.characterActorId,
        sequence: 2, content: 'New committed response', clientIdempotencyKey: newId<string>(), kind: 'text',
      });
      await tx.update(conversationMembers).set({ lastReadSequence: 1 }).where(and(
        eq(conversationMembers.conversationId, contact), eq(conversationMembers.actorId, o.humanActorId),
      ));
    });
    await lockReady;
    const reading = get(o);
    let blocked = false;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const [row] = await db.execute<{ blocked: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND query LIKE '%messages%'
          ) AS blocked
        `);
        if (row?.blocked) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    } finally {
      release();
      await writer;
    }
    const old = await reading;
    expect(blocked).toBe(true);
    expect(old.catalog?.firstContact).toMatchObject({ welcomeUnread: true, latest: { preview: 'Old visible welcome', sequence: 1 } });
    const next = await get(o);
    expect(next.catalog?.firstContact).toMatchObject({ welcomeUnread: false, latest: { preview: 'New committed response', sequence: 2 } });
  });

  it('does not create a missing contact on catalog reads and never accepts ambiguous paging combinations', async () => {
    const o = await owner();
    const initial = await get(o);
    expect.soft(initial).toEqual({ items: [], catalog: { onboarding: 'missing', firstContact: null, nextCursor: null } });
    const existing = await db.select().from(conversations).where(eq(conversations.createdByActorId, o.humanActorId));
    expect.soft(existing).toEqual([]);
    for (const query of ['?catalog=1&limit=0', '?catalog=1&limit=201', '?catalog=1&cursor=invalid',
      '?catalog=1&cursor=', '?catalog=1&ids=' + newId<string>()]) {
      expect.soft((await request(o, query)).statusCode, query).toBe(422);
    }
  });

  it('does not advertise a contact belonging to a different owner or expose a user-supplied onboarding-like title', async () => {
    const o = await owner(), another = await owner();
    const suspicious = await addConversation(another, {
      publicName: 'onboarding:{"facts":{"private":"Other owner value"}}',
    });
    await db.insert(conversationMembers).values({ conversationId: suspicious, actorId: o.humanActorId, status: 'active', joinedAt: new Date() });
    const catalog = await get(o);
    expect.soft(catalog.catalog).toEqual({ onboarding: 'missing', firstContact: null, nextCursor: null });
    expect.soft(catalog.items.find(row => row.id === suspicious)?.publicName).toBeNull();
    expect.soft(JSON.stringify(catalog)).not.toContain('Other owner value');
    // Existing client shape stays exact; only internal state unowned by
    // this caller is redacted. A legitimate direct owner keeps the legacy
    // marker value for old clients which still depend on it.
    const foreignLegacy = await get(o, '?ids=' + suspicious);
    expect.soft(Object.keys(foreignLegacy)).toEqual(['items']);
    expect.soft(foreignLegacy.items[0]?.publicName).toBeNull();
    const ownerLegacy = await get(another, '?ids=' + suspicious);
    expect.soft(Object.keys(ownerLegacy)).toEqual(['items']);
    expect.soft(ownerLegacy.items[0]?.publicName).toBe('onboarding:{"facts":{"private":"Other owner value"}}');
    const group = await addConversation(o, { type: 'group', publicName: 'onboarding:{"facts":{"private":"Invalid group marker"}}' });
    expect.soft((await get(o, '?ids=' + group)).items[0]?.publicName).toBeNull();
    await db.update(actors).set({ status: 'retired' }).where(eq(actors.id, o.humanActorId));
    const retired = await request(o, '?catalog=1');
    // The existing authentication middleware can deny a retired actor. If
    // still readable, the catalog never advertises initialization authority.
    if (retired.statusCode === 200) expect(retired.json<Catalog>().catalog?.onboarding).toBe('unavailable');
    else expect([401, 403]).toContain(retired.statusCode);
  });
});
