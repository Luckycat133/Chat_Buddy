import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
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
const nativeUrl = process.env.CHAT_BUDDY_MESSAGE_WINDOW_TEST_PG_URL;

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
type Page = {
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
function sequences(result: Page) { return result.items.map(row => row.sequence); }

describe('authorized conversation message windows', () => {
  it('keeps legacy ascending inclusive cursor and exact envelope while opt-in latest returns the real tail', async () => {
    const s = await scene('direct');
    const all = Array.from({ length: 260 }, (_, index) => 2 * index + 1);
    await insert(s, all);
    const legacy = await page(s, '?limit=100');
    expect(Object.keys(legacy)).toEqual(['items']);
    expect(sequences(legacy)).toEqual(all.slice(0, 100));
    const restored = await page(s, '?cursor=199&limit=100');
    expect(Object.keys(restored)).toEqual(['items']);
    expect(sequences(restored)).toEqual(all.slice(99, 199));

    const latest = await page(s, '?window=latest&limit=100');
    expect.soft(sequences(latest)).toEqual(all.slice(-100));
    expect.soft(latest.page).toEqual({ window: 'latest', hasOlder: true, hasNewer: false });
    const older = await page(s, '?window=older&anchor=321&limit=100');
    expect.soft(sequences(older)).toEqual(all.slice(60, 160));
    expect.soft(older.page).toEqual({ window: 'older', anchor: 321, hasOlder: true, hasNewer: true });
    const oldest = await page(s, '?window=older&anchor=121&limit=100');
    expect.soft(sequences(oldest)).toEqual(all.slice(0, 60));
    expect.soft(oldest.page).toEqual({ window: 'older', anchor: 121, hasOlder: false, hasNewer: true });
    const newer = await page(s, '?window=newer&anchor=119&limit=100');
    expect.soft(sequences(newer)).toEqual(all.slice(60, 160));
    expect.soft(newer.page).toEqual({ window: 'newer', anchor: 119, hasOlder: true, hasNewer: true });
  });

  it('uses exclusive navigation, inclusive pinned refresh, and visible-only flags across gaps, deletions and later commits', async () => {
    const s = await scene('direct');
    const rows = await insert(s, [0, 3, 10, 20, 100, 2147483647]);
    await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, rows[3]!.id));
    const before = await page(s, '?window=older&anchor=100&limit=2');
    expect.soft(sequences(before)).toEqual([3, 10]);
    expect.soft(before.page).toEqual({ window: 'older', anchor: 100, hasOlder: true, hasNewer: true });
    await insert(s, [110, 1000]);
    const pinned = await page(s, '?window=through&anchor=100&limit=3');
    expect.soft(sequences(pinned)).toEqual([3, 10, 100]);
    expect.soft(pinned.page).toEqual({ window: 'through', anchor: 100, hasOlder: true, hasNewer: true });
    const max = await page(s, '?window=through&anchor=2147483647&limit=2');
    expect.soft(sequences(max)).toEqual([1000, 2147483647]);
    expect.soft(max.page).toEqual({ window: 'through', anchor: 2147483647, hasOlder: true, hasNewer: false });
    const emptyBefore = await page(s, '?window=older&anchor=0');
    expect.soft(sequences(emptyBefore)).toEqual([]);
    expect.soft(emptyBefore.page).toEqual({ window: 'older', anchor: 0, hasOlder: false, hasNewer: true });
    const emptyAfter = await page(s, '?window=newer&anchor=2147483647');
    expect.soft(sequences(emptyAfter)).toEqual([]);
    expect.soft(emptyAfter.page).toEqual({ window: 'newer', anchor: 2147483647, hasOlder: true, hasNewer: false });
  });

  it.skipIf(!nativeUrl)('keeps the page and opposite-side flag in the same PostgreSQL snapshot when a new row commits during the read', async () => {
    const s = await scene('direct');
    await insert(s, [1, 10, 20, 30]);
    let locked!: () => void, release!: () => void;
    const lockReady = new Promise<void>(resolve => { locked = resolve; });
    const continueWrite = new Promise<void>(resolve => { release = resolve; });
    const writer = db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE messages IN ACCESS EXCLUSIVE MODE`);
      locked();
      await continueWrite;
      await tx.insert(messages).values({
        conversationId: s.id, senderActorId: s.host.humanActorId,
        sequence: 50, content: 'Synthetic later commit', clientIdempotencyKey: newId<string>(), kind: 'text',
      });
    });
    await lockReady;
    const reading = page(s, '?window=through&anchor=30&limit=2');
    try {
      // Wait for an actual blocked query, rather than guessing that a timer
      // was long enough. The route has already established its membership
      // snapshot before its history SELECT can acquire this table lock.
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [row] = await db.execute<{ blocked: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND query LIKE '%messages%'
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
    expect(sequences(snapshot)).toEqual([20, 30]);
    expect(snapshot.page).toEqual({ window: 'through', anchor: 30, hasOlder: true, hasNewer: false });
    const next = await page(s, '?window=through&anchor=30&limit=2');
    expect(sequences(next)).toEqual([20, 30]);
    expect(next.page).toEqual({ window: 'through', anchor: 30, hasOlder: true, hasNewer: true });
  });

  it('does not count pre-admission or deleted messages as available pages and redacts hidden cross-page reply targets', async () => {
    const s = await scene('group', 30);
    const rows = await insert(s, [1, 20, 30, 31, 50, 70, 90]);
    await db.update(messages).set({ replyToMessageId: rows[2]!.id }).where(eq(messages.id, rows[3]!.id));
    await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, rows[6]!.id));
    const full = await page(s, '?window=latest&limit=100', s.guestHeaders);
    expect.soft(sequences(full)).toEqual([31, 50, 70]);
    expect.soft(full.page).toEqual({ window: 'latest', hasOlder: false, hasNewer: false });
    expect.soft(full.items[0]!.replyToMessageId).toBeNull();
    const tail = await page(s, '?window=latest&limit=2', s.guestHeaders);
    expect.soft(sequences(tail)).toEqual([50, 70]);
    expect.soft(tail.page).toEqual({ window: 'latest', hasOlder: true, hasNewer: false });
    const first = await page(s, '?window=older&anchor=50&limit=2', s.guestHeaders);
    expect.soft(sequences(first)).toEqual([31]);
    expect.soft(first.page).toEqual({ window: 'older', anchor: 50, hasOlder: false, hasNewer: true });
    const hidden = await page(s, '?window=through&anchor=30', s.guestHeaders);
    expect.soft(sequences(hidden)).toEqual([]);
    expect.soft(hidden.page).toEqual({ window: 'through', anchor: 30, hasOlder: false, hasNewer: true });
  });

  it('rechecks active membership for every window, including empty results and re-admission', async () => {
    const s = await scene('group');
    await insert(s, [1, 10, 20]);
    const before = await page(s, '?window=latest&limit=2', s.guestHeaders);
    expect.soft(sequences(before)).toEqual([10, 20]);
    const member = and(eq(conversationMembers.conversationId, s.id), eq(conversationMembers.actorId, s.guest.humanActorId));
    await db.update(conversationMembers).set({ status: 'left', leftAt: new Date() }).where(member);
    for (const query of ['?window=latest', '?window=older&anchor=10', '?window=older&anchor=0', '?window=newer&anchor=30']) {
      expect.soft((await request(s, query, s.guestHeaders)).statusCode).toBe(403);
    }
    await db.update(conversationMembers).set({ status: 'active', joinedAt: new Date(), historyAfterSequence: 20, leftAt: null }).where(member);
    await insert(s, [25]);
    const oldPage = await page(s, '?window=through&anchor=20', s.guestHeaders);
    expect.soft(sequences(oldPage)).toEqual([]);
    expect.soft(oldPage.page).toEqual({ window: 'through', anchor: 20, hasOlder: false, hasNewer: true });
    const current = await page(s, '?window=latest', s.guestHeaders);
    expect.soft(sequences(current)).toEqual([25]);
    expect.soft(current.page).toEqual({ window: 'latest', hasOlder: false, hasNewer: false });

    await db.update(conversations).set({ status: 'deleted' }).where(eq(conversations.id, s.id));
    expect.soft((await request(s, '?window=latest', s.guestHeaders)).statusCode).toBe(403);
  });

  it('does not make a hidden conversation or an unadmitted directory actor readable via a window', async () => {
    const hidden = await scene('hidden_ai_direct');
    await insert(hidden, [1, 2, 3]);
    const outsider = await seedSocialGraph(db as unknown as TestDatabase);
    for (const auth of [hidden.hostHeaders, hidden.guestHeaders, await headers(outsider.accountId)]) {
      expect.soft((await request(hidden, '?window=latest', auth)).statusCode).toBe(403);
      expect.soft((await request(hidden, '?window=older&anchor=0', auth)).statusCode).toBe(403);
    }
    const group = await scene('group');
    expect.soft((await request(group, '?window=latest', await headers(outsider.accountId))).statusCode).toBe(403);
  });

  it('rejects ambiguous modes and out-of-range window anchors instead of silently falling back', async () => {
    const s = await scene('direct');
    for (const query of [
      '?window=bad', '?window=latest&anchor=1', '?window=older',
      '?window=newer&anchor=-1', '?window=through&anchor=2147483648',
      '?window=older&anchor=', '?window=older&anchor=1.5',
      '?window=older&anchor=5&cursor=3', '?anchor=5', '?window=latest&limit=201',
    ]) {
      expect.soft((await request(s, query)).statusCode, query).toBe(422);
    }
  });
});
