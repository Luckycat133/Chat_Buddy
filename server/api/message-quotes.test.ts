import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../../db/index.js';
import { conversations, conversationMembers, messages } from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import { buildServer } from '../index.js';
import { seedSocialGraph } from '../test/fixtures.js';
import { createNativeTestDatabase } from '../test/native-postgres.js';
import { closeTestDatabase, createTestDatabase, type TestDatabase } from '../test/pglite.js';

let app: FastifyInstance;
let db: Database;
let closeFixture: (() => Promise<void>) | undefined;
const nativeUrl = process.env.CHAT_BUDDY_QUOTE_TEST_PG_URL;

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

async function headers(accountId: string) {
  return { authorization: `Bearer ${(await issueTokens(db, accountId)).accessToken}` };
}
type Headers = Awaited<ReturnType<typeof headers>>;
type QuotePreview = { id: string; sequence: number; kind: string; preview: string | null };
type Page = {
  replyPreviews?: QuotePreview[];
  quoteTarget?: QuotePreview | null;
  items: Array<{ id: string; sequence: number; content: string; replyToMessageId: string | null }>;
  page?: { window: string; anchor?: number; hasOlder: boolean; hasNewer: boolean };
};
async function scene(type: 'direct' | 'group' | 'hidden_ai_direct' = 'group', boundary = -1) {
  const host = await seedSocialGraph(db as unknown as TestDatabase);
  const guest = await seedSocialGraph(db as unknown as TestDatabase);
  const id = newId<string>();
  await db.insert(conversations).values({
    id, socialGraphId: host.graphId, type, createdByActorId: host.humanActorId,
  });
  await db.insert(conversationMembers).values([
    { conversationId: id, actorId: host.humanActorId, status: 'active', role: 'owner', joinedAt: new Date(), historyAfterSequence: -1 },
    { conversationId: id, actorId: guest.humanActorId, status: 'active', joinedAt: new Date(), historyAfterSequence: boundary },
  ]);
  const hostHeaders = await headers(host.accountId);
  const guestHeaders = await headers(guest.accountId);
  return { id, host, guest, hostHeaders, guestHeaders };
}
type Scene = Awaited<ReturnType<typeof scene>>;

async function insert(s: Scene, sequences: number[]) {
  const rows = sequences.map(sequence => ({
    id: newId<string>(), conversationId: s.id, senderActorId: s.host.humanActorId,
    sequence, content: `Synthetic message ${sequence}`, clientIdempotencyKey: newId<string>(), kind: 'text' as const,
  }));
  if (rows.length) await db.insert(messages).values(rows);
  return rows;
}

function request(s: Scene, query = '', auth = s.hostHeaders) {
  return app.inject({ method: 'GET', url: `/v1/conversations/${s.id}/messages${query}`, headers: auth });
}

async function page(s: Scene, query = '', auth = s.hostHeaders) {
  const response = await request(s, query, auth);
  expect(response.statusCode).toBe(200);
  return response.json<Page>();
}
describe('authorized message quote projections and replies', () => {
  it('projects only distinct visible references in the requested page, bounds Unicode text and never includes nontext payloads', async () => {
    const s = await scene('direct');
    const rows = await insert(s, [1, 2, 3, 4, 5, 6]);
    const [sentinelTarget] = await insert(s, [0]);
    // Sequence 3 is the one-extra-row sentinel in this latest page.
    // Its distinct target is authorized but not referenced by any item.
    await db.update(messages).set({ replyToMessageId: sentinelTarget!.id }).where(eq(messages.id, rows[2]!.id));
    const longText = '界😀'.repeat(170);
    await db.update(messages).set({ content: longText }).where(eq(messages.id, rows[0]!.id));
    await db.update(messages).set({ kind: 'image', content: 'data:image/png;base64,SYNTHETIC-IMAGE', structuredPayload: { secret: 'synthetic-attachment' } }).where(eq(messages.id, rows[1]!.id));
    await db.update(messages).set({ replyToMessageId: rows[0]!.id }).where(eq(messages.id, rows[3]!.id));
    await db.update(messages).set({ replyToMessageId: rows[0]!.id }).where(eq(messages.id, rows[4]!.id));
    await db.update(messages).set({ replyToMessageId: rows[1]!.id }).where(eq(messages.id, rows[5]!.id));

    const legacy = await page(s, '?cursor=4&limit=3');
    expect(Object.keys(legacy)).toEqual(['items']);
    expect(legacy.items.map(row => row.replyToMessageId)).toEqual([rows[0]!.id, rows[0]!.id, rows[1]!.id]);
    expect(Object.keys(legacy.items[0]!).sort()).toEqual(Object.keys(getTableColumns(messages)).sort());
    const oldWindow = await page(s, '?window=latest&limit=3');
    expect(Object.keys(oldWindow)).toEqual(['items', 'page']);

    const current = await page(s, '?window=latest&limit=3&replyPreviews=1');
    expect.soft(current.items).toEqual(oldWindow.items);
    expect.soft(current.page).toEqual(oldWindow.page);
    expect.soft(current.replyPreviews).toEqual([
      { id: rows[0]!.id, sequence: 1, kind: 'text', preview: Array.from(longText).slice(0, 160).join('') },
      { id: rows[1]!.id, sequence: 2, kind: 'image', preview: null },
    ]);
    expect(JSON.stringify(current)).not.toMatch(/SYNTHETIC-IMAGE|synthetic-attachment/);
    expect(JSON.stringify(current)).not.toContain(sentinelTarget!.id);
    expect(Object.hasOwn(current, 'quoteTarget')).toBe(false);
  });

  it('redacts pre-admission, deleted, foreign-thread and forward references; a selected unavailable target has the same null projection as an absent target', async () => {
    const s = await scene('group', 10);
    const foreign = await scene('direct');
    const [foreignRow] = await insert(foreign, [1]);
    const rows = await insert(s, [1, 11, 12, 21, 22, 23, 24, 25, 26, 27]);
    await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, rows[1]!.id));
    const refs = [rows[0]!.id, rows[1]!.id, foreignRow!.id, rows[9]!.id, rows[2]!.id];
    for (let i = 0; i < refs.length; i++) {
      await db.update(messages).set({ replyToMessageId: refs[i] }).where(eq(messages.id, rows[i + 3]!.id));
    }
    const visible = await page(s, '?window=latest&limit=7&replyPreviews=1', s.guestHeaders);
    expect.soft(visible.items.slice(0, 5).map(row => row.replyToMessageId)).toEqual([null, null, null, null, rows[2]!.id]);
    expect.soft(visible.replyPreviews).toEqual([{ id: rows[2]!.id, sequence: 12, kind: 'text', preview: 'Synthetic message 12' }]);
    expect(JSON.stringify(visible)).not.toContain(foreignRow!.id);
    for (const unavailable of [rows[0]!.id, rows[1]!.id, foreignRow!.id, newId<string>()]) {
      const result = await page(s, '?window=latest&limit=1&replyPreviews=1&quoteId=' + unavailable, s.guestHeaders);
      expect.soft(result.quoteTarget).toBeNull();
      expect.soft(result.replyPreviews).toEqual([]);
    }
    // The original host still has legal history; the guest does not gain it.
    const host = await page(s, '?window=latest&limit=7&replyPreviews=1&quoteId=' + rows[0]!.id);
    expect(host.quoteTarget).toMatchObject({ id: rows[0]!.id, sequence: 1 });
    const hidden = await scene('hidden_ai_direct');
    const [hiddenRow] = await insert(hidden, [1]);
    for (const auth of [hidden.hostHeaders, hidden.guestHeaders, s.hostHeaders]) {
      expect.soft((await request(hidden, '?window=latest&replyPreviews=1&quoteId=' + hiddenRow!.id, auth)).statusCode).toBe(403);
    }
  });

  it('revalidates a single explicitly selected draft quote independently of the page, including restored cursor opt-in and membership changes', async () => {
    const s = await scene('group');
    const rows = await insert(s, [1, 10, 20, 30]);
    const query = '&replyPreviews=1&quoteId=' + rows[0]!.id;
    const tail = await page(s, '?window=latest&limit=1' + query, s.guestHeaders);
    expect.soft(tail.items.map(row => row.sequence)).toEqual([30]);
    expect.soft(tail.quoteTarget).toEqual({ id: rows[0]!.id, sequence: 1, kind: 'text', preview: 'Synthetic message 1' });
    const restored = await page(s, '?cursor=20&limit=2' + query, s.guestHeaders);
    expect.soft(restored.items.map(row => row.sequence)).toEqual([20, 30]);
    expect.soft(restored.page).toBeUndefined();
    expect.soft(restored.quoteTarget).toEqual(tail.quoteTarget);
    await db.update(messages).set({ content: 'Edited selected target', editedAt: new Date() }).where(eq(messages.id, rows[0]!.id));
    expect.soft((await page(s, '?window=latest&limit=1' + query, s.guestHeaders)).quoteTarget?.preview).toBe('Edited selected target');

    const member = and(eq(conversationMembers.conversationId, s.id), eq(conversationMembers.actorId, s.guest.humanActorId));
    await db.update(conversationMembers).set({ status: 'left', leftAt: new Date() }).where(member);
    expect.soft((await request(s, '?window=latest' + query, s.guestHeaders)).statusCode).toBe(403);
    await db.update(conversationMembers).set({ status: 'active', joinedAt: new Date(), historyAfterSequence: 20, leftAt: null }).where(member);
    expect.soft((await page(s, '?window=latest&limit=1' + query, s.guestHeaders)).quoteTarget).toBeNull();
    await db.update(conversations).set({ status: 'deleted' }).where(eq(conversations.id, s.id));
    expect((await request(s, '?window=latest' + query, s.guestHeaders)).statusCode).toBe(403);
  });

  it('rejects unsupported quote projection shapes without changing valid legacy reads', async () => {
    const s = await scene('direct');
    for (const query of ['?replyPreviews=2', '?replyPreviews=true', '?quoteId=' + newId<string>(), '?replyPreviews=1&quoteId=invalid',
      '?replyPreviews=1&quoteId=' + newId<string>() + '&quoteId=' + newId<string>()]) {
      expect.soft((await request(s, query)).statusCode, query).toBe(422);
    }
    expect(Object.keys(await page(s, '?limit=1'))).toEqual(['items']);
  });

  it.skipIf(!nativeUrl)('reads the displayed page, selected quote and cross-page preview from the same PostgreSQL snapshot during a deletion', async () => {
    const s = await scene('direct');
    const rows = await insert(s, [1, 10, 20]);
    await db.update(messages).set({ replyToMessageId: rows[0]!.id }).where(eq(messages.id, rows[2]!.id));
    const query = '?window=latest&limit=1&replyPreviews=1&quoteId=' + rows[0]!.id;
    let locked!: () => void, release!: () => void;
    const lockReady = new Promise<void>(resolve => { locked = resolve; });
    const continueWrite = new Promise<void>(resolve => { release = resolve; });
    const writer = db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE messages IN ACCESS EXCLUSIVE MODE`);
      locked();
      await continueWrite;
      await tx.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, rows[0]!.id));
    });
    await lockReady;
    const reading = page(s, query);
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [row] = await db.execute<{ blocked: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%messages%'
          ) AS blocked
        `);
        if (row?.blocked) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
    } finally {
      release();
      await writer;
    }
    const snapshot = await reading;
    expect.soft(snapshot.items[0]?.replyToMessageId).toBe(rows[0]!.id);
    expect.soft(snapshot.replyPreviews).toEqual([{ id: rows[0]!.id, sequence: 1, kind: 'text', preview: 'Synthetic message 1' }]);
    expect.soft(snapshot.quoteTarget).toEqual(snapshot.replyPreviews?.[0]);
    const next = await page(s, query);
    expect.soft(next.items[0]?.replyToMessageId).toBeNull();
    expect.soft(next.replyPreviews).toEqual([]);
    expect(next.quoteTarget).toBeNull();
  });

  it('keeps write-side target admission checks, and replays the original receipt when its target is later deleted', async () => {
    const s = await scene('group', 10);
    const rows = await insert(s, [1, 11, 12]);
    const post = (replyToMessageId: string, key = newId<string>()) => app.inject({
      method: 'POST', url: '/v1/conversations/' + s.id + '/messages', headers: s.guestHeaders,
      payload: { clientIdempotencyKey: key, kind: 'text', content: 'Synthetic reply', replyToMessageId },
    });
    expect.soft((await post(rows[0]!.id)).statusCode).toBe(422);
    const key = newId<string>();
    const first = await post(rows[1]!.id, key);
    expect(first.statusCode).toBe(201);
    const receipt = first.json<{ id: string; sequence: number }>();
    const [recorded] = await db.select().from(messages).where(eq(messages.id, receipt.id));
    expect(recorded?.replyToMessageId).toBe(rows[1]!.id);
    await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, rows[1]!.id));
    const replay = await post(rows[1]!.id, key);
    expect.soft(replay.statusCode).toBe(201);
    expect.soft(replay.json()).toEqual(receipt);
    expect.soft((await post(rows[1]!.id)).statusCode).toBe(422);
    expect((await db.select().from(messages).where(and(eq(messages.conversationId, s.id), eq(messages.clientIdempotencyKey, key)))).length).toBe(1);
  });
});
