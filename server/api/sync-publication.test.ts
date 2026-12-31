import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type { Database } from '../../db/index.js';
import { conversationMembers, conversations, messages, syncCursor, worldEventPublications, worldEventPublicationState, worldEvents } from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { SyncEnvelopeSchema } from '../../shared/contracts/sync.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import { buildServer } from '../index.js';
import { decodeCursor, encodeCursor, INITIAL_SYNC_CURSOR } from '../services/sync-cursor.js';
import { SYNC_PUBLICATION_BATCH } from '../services/sync-publication.js';
import { seedSocialGraph } from '../test/fixtures.js';
import { createNativeTestDatabase } from '../test/native-postgres.js';
import { closeTestDatabase, createTestDatabase, type TestDatabase } from '../test/pglite.js';

const nativeUrl = process.env.CHAT_BUDDY_SYNC_TEST_PG_URL;
let db: Database;
let app: FastifyInstance;
let closeFixture: (() => Promise<void>) | undefined;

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

async function scene(database = db) {
  const seed = await seedSocialGraph(database as unknown as TestDatabase);
  const token = await issueTokens(database, seed.accountId);
  return { ...seed, headers: { authorization: `Bearer ${token.accessToken}` } };
}
type Scene = Awaited<ReturnType<typeof scene>>;

function event(s: Scene, occurredAt: string) {
  const id = newId<string>();
  return {
    id, socialGraphId: s.graphId, actorId: s.humanActorId,
    type: 'native_world_event', visibilityPolicy: {}, payload: { fixture: id },
    idempotencyKey: id, occurredAt: sql`${occurredAt}::timestamptz`,
  };
}
async function insertEvent(s: Scene, occurredAt: string, database = db) {
  const row = event(s, occurredAt);
  await database.insert(worldEvents).values(row);
  return row.id;
}

async function delta(s: Scene, cursor?: string, limit = 1, server = app) {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor !== undefined) query.set('cursor', cursor);
  const response = await server.inject({ method: 'GET', url: `/v1/sync?${query}`, headers: s.headers });
  expect(response.statusCode).toBe(200);
  return SyncEnvelopeSchema.parse(response.json());
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

describe('commit-safe delta publication', () => {
  it.runIf(Boolean(nativeUrl))('does not lose a real transaction committing behind a delivered newer timestamp', async () => {
    const s = await scene();
    const ready = gate();
    const release = gate();
    const earlier = event(s, '2026-01-01T00:00:00.123456Z');
    const writer = db.transaction(async tx => {
      await tx.insert(worldEvents).values(earlier);
      ready.open();
      await release.wait;
    });
    await Promise.race([ready.wait, writer.then(() => { throw new Error('Writer released unexpectedly'); })]);
    let cursor: string;
    try {
      const newer = await insertEvent(s, '2026-01-02T00:00:00.000001Z');
      const first = await delta(s);
      expect(first.upserts.map(row => row.id)).toEqual([newer]);
      cursor = first.cursor;
    } finally {
      release.open();
      await writer;
    }
    const late = await delta(s, cursor!);
    expect(late.upserts.map(row => row.id)).toEqual([earlier.id]);
    expect(late.upserts[0]?.payload.occurredAt).toBe('2026-01-01T00:00:00.123Z');
    expect((await delta(s, late.cursor)).upserts).toEqual([]);
  });

  it('discovers a committed backdated event after a nonempty cursor and replays an identical page', async () => {
    const s = await scene();
    const newer = await insertEvent(s, '2026-02-02T00:00:00.000001Z');
    const first = await delta(s);
    expect(first.upserts.map(row => row.id)).toEqual([newer]);
    const backdated = await insertEvent(s, '2020-01-01T00:00:00.000001Z');
    const late = await delta(s, first.cursor);
    expect(late.upserts.map(row => row.id)).toEqual([backdated]);
    expect(await delta(s, first.cursor)).toMatchObject({ cursor: late.cursor, upserts: late.upserts });
    expect((await delta(s, late.cursor)).upserts).toEqual([]);
    expect(await db.select().from(syncCursor).where(eq(syncCursor.accountId, s.accountId))).toEqual([]);
  });

  describe.runIf(Boolean(nativeUrl))('recorded 0011 cursor compatibility', () => {
    const migrationsFolder = fileURLToPath(new URL('../../db/migrations', import.meta.url));
    let folder: string;
    let fixture: Awaited<ReturnType<typeof createNativeTestDatabase>> | undefined;
    let oldServer: FastifyInstance | undefined;
    let s: Scene;
    let earlier: string;
    let newer: string;
    let legacy: string;

    beforeAll(async () => {
      folder = await mkdtemp(join(tmpdir(), 'cb-sync-0011-'));
      const journal = JSON.parse(await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8')) as {
        entries: Array<{ tag: string }>;
      };
      const oldEntries = journal.entries.slice(0, 12);
      expect(oldEntries.at(-1)?.tag).toBe('0011_group_admission_history');
      await mkdir(join(folder, 'meta'));
      await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: oldEntries }));
      for (const entry of oldEntries) {
        await writeFile(join(folder, `${entry.tag}.sql`), await readFile(join(migrationsFolder, `${entry.tag}.sql`)));
      }
      fixture = await createNativeTestDatabase(nativeUrl!, folder);
      s = await scene(fixture.db);
      earlier = await insertEvent(s, '2026-03-01T00:00:00.123456Z', fixture.db);
      const newerAt = '2026-03-02T00:00:00.123456Z';
      newer = await insertEvent(s, newerAt, fixture.db);
      legacy = encodeCursor(newer, newerAt);
      await fixture.db.insert(syncCursor).values({ accountId: s.accountId, cursor: legacy });
    });

    afterAll(async () => {
      await oldServer?.close();
      await fixture?.close();
      if (folder) await rm(folder, { recursive: true, force: true });
    });

    it('upgrades an actual 0011 cursor without replaying old pages, then delivers late events', async () => {
      const database = fixture!.db;
      await migrate(database, { migrationsFolder });
      const [state] = await database.select().from(worldEventPublicationState);
      expect(state?.legacyCutoverPosition).toBe(2n);
      oldServer = await buildServer({ db: database, listen: false });

      const empty = await delta(s, legacy, 1, oldServer);
      expect(empty.upserts).toEqual([]);
      expect(empty.cursor).toBe(legacy);
      expect(empty.hasMore).toBe(false);
      const late = await insertEvent(s, '2020-03-01T00:00:00.000001Z', database);
      const next = await delta(s, legacy, 1, oldServer);
      expect(next.upserts.map(row => row.id)).toEqual([late]);
      expect(decodeCursor(next.cursor)?.version).toBe(2);
      expect((await delta(s, next.cursor, 1, oldServer)).upserts).toEqual([]);
      // Only an explicit restart without the old cursor replays history.
      expect((await delta(s, undefined, 10, oldServer)).upserts.map(row => row.id)).toEqual([earlier, newer, late]);
      expect((await database.select().from(syncCursor).where(eq(syncCursor.accountId, s.accountId)))[0]?.cursor).toBe(legacy);
    });
  });

  it('continues without replay after a cursor anchor is physically deleted', async () => {
    const s = await scene();
    const firstId = await insertEvent(s, '2026-04-01T00:00:00.000001Z');
    const deletedId = await insertEvent(s, '2026-04-02T00:00:00.000001Z');
    const thirdId = await insertEvent(s, '2026-04-03T00:00:00.000001Z');
    const first = await delta(s);
    expect(first.upserts.map(row => row.id)).toEqual([firstId]);
    const second = await delta(s, first.cursor);
    expect(second.upserts.map(row => row.id)).toEqual([deletedId]);
    await db.delete(worldEvents).where(and(eq(worldEvents.id, deletedId), eq(worldEvents.socialGraphId, s.graphId)));
    const lateId = await insertEvent(s, '2020-04-01T00:00:00.000001Z');
    const third = await delta(s, second.cursor);
    expect(third.upserts.map(row => row.id)).toEqual([thirdId]);
    const late = await delta(s, third.cursor);
    expect(late.upserts.map(row => row.id)).toEqual([lateId]);
    // Erasing the highest published row must not reuse its cursor position.
    await db.delete(worldEvents).where(eq(worldEvents.id, lateId));
    const newest = await insertEvent(s, '2020-01-01T00:00:00.000001Z');
    expect((await delta(s, late.cursor)).upserts.map(row => row.id)).toEqual([newest]);
  });

  it('rejects another graph’s v2 anchor and token tampering without skipping any visible data', async () => {
    const a = await scene();
    const b = await scene();
    const aId = await insertEvent(a, '2026-05-01T00:00:00.000001Z');
    const bId = await insertEvent(b, '2026-05-02T00:00:00.000001Z');
    const bPage = await delta(b);
    expect(bPage.upserts.map(row => row.id)).toEqual([bId]);
    const send = (s: Scene, cursor: string) => app.inject({
      method: 'GET', url: `/v1/sync?cursor=${encodeURIComponent(cursor)}`, headers: s.headers,
    });
    expect((await send(a, bPage.cursor)).statusCode).toBe(422);
    const state = JSON.parse(Buffer.from(bPage.cursor, 'base64url').toString('utf8')) as {
      eventId: string; occurredAt: string; version: number; publication: string;
    };
    expect(Object.keys(state).sort()).toEqual(['eventId', 'occurredAt', 'publication', 'version']);
    expect(state.eventId).toBe(bId);
    const alter = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    expect((await send(b, alter({ ...state, eventId: aId }))).statusCode).toBe(422);
    expect((await send(b, alter({ ...state, publication: (state.publication[0] === 'A' ? 'B' : 'A') + state.publication.slice(1) }))).statusCode).toBe(422);
    const aPage = await delta(a);
    expect(aPage.upserts.map(row => row.id)).toEqual([aId]);
    expect((await delta(a, aPage.cursor)).upserts).toEqual([]);
  });

  it('retains its cursor on empty polls, even if unrelated graph events are published', async () => {
    const a = await scene();
    const b = await scene();
    const empty = await delta(a);
    expect(empty.cursor).toBe(INITIAL_SYNC_CURSOR);
    expect(empty.hasMore).toBe(false);
    await insertEvent(b, '2030-01-01T00:00:00.000001Z');
    expect(await delta(a, empty.cursor)).toMatchObject({ cursor: empty.cursor, upserts: [], hasMore: false });
    const firstId = await insertEvent(a, '2020-01-01T00:00:00.000001Z');
    const first = await delta(a, empty.cursor);
    expect(first.upserts.map(row => row.id)).toEqual([firstId]);
    expect(first.hasMore).toBe(false);
    await insertEvent(b, '2031-01-01T00:00:00.000001Z');
    expect(await delta(a, first.cursor)).toMatchObject({ cursor: first.cursor, upserts: [], hasMore: false });
    const late = await insertEvent(a, '2010-01-01T00:00:00.000001Z');
    expect((await delta(a, first.cursor)).upserts.map(row => row.id)).toEqual([late]);
  });

  it('uses exact continuation counts and stable public event payloads', async () => {
    const s = await scene();
    const ids = await Promise.all([
      insertEvent(s, '2026-06-01T00:00:00.000001Z'),
      insertEvent(s, '2026-06-01T00:00:00.000002Z'),
      insertEvent(s, '2026-06-01T00:00:00.000003Z'),
      insertEvent(s, '2026-06-01T00:00:00.000004Z'),
    ]);
    const first = await delta(s, undefined, 2);
    expect(first.upserts.map(row => row.id)).toEqual(ids.slice(0, 2));
    expect(first.hasMore).toBe(true);
    const second = await delta(s, first.cursor, 2);
    expect(second.upserts.map(row => row.id)).toEqual(ids.slice(2));
    expect(second.hasMore).toBe(false);
    expect(await delta(s, second.cursor, 2)).toMatchObject({ cursor: second.cursor, upserts: [], hasMore: false });
    for (const row of [...first.upserts, ...second.upserts]) {
      expect(Object.keys(row.payload).sort()).toEqual([
        'id', 'socialGraphId', 'type', 'actorId', 'subjectActorIds', 'conversationId',
        'momentId', 'payload', 'visibilityPolicy', 'occurredAt', 'causedByEventId', 'idempotencyKey',
      ].sort());
    }
    const feed = await app.inject({ method: 'GET', url: '/v1/world-events', headers: s.headers });
    expect(feed.statusCode).toBe(200);
    const items = feed.json<{ items: Array<Record<string, unknown>> }>().items;
    expect(items).toHaveLength(4);
    for (const row of items) expect(row).not.toHaveProperty('position');
  });

  it('continues a revoked group anchor without returning withdrawn history or replaying unrelated pages', async () => {
    const s = await scene();
    const host = await scene();
    const oldGraphEvent = await insertEvent(s, '2026-07-01T00:00:00.000001Z');
    const groupId = newId<string>();
    await db.insert(conversations).values({
      id: groupId, socialGraphId: host.graphId, createdByActorId: host.humanActorId, type: 'group',
    });
    await db.insert(conversationMembers).values([
      { conversationId: groupId, actorId: host.humanActorId, status: 'active', joinedAt: new Date(), historyAfterSequence: -1 },
      { conversationId: groupId, actorId: s.humanActorId, status: 'active', joinedAt: new Date(), historyAfterSequence: -1 },
    ]);
    async function groupMessage(sequence: number) {
      const id = newId<string>();
      await db.insert(messages).values({
        id, conversationId: groupId, senderActorId: host.humanActorId, sequence,
        clientIdempotencyKey: id, kind: 'text', content: 'Synthetic group message',
      });
      const receiptId = newId<string>();
      await db.insert(worldEvents).values({
        ...event(host, '2026-07-02T00:00:00.000001Z'),
        id: receiptId, type: 'message_sent', conversationId: groupId,
        payload: { messageId: id, sequence }, visibilityPolicy: { conversation: groupId },
      });
      return receiptId;
    }
    const groupAnchor = await groupMessage(1);
    const first = await delta(s);
    expect(first.upserts.map(row => row.id)).toEqual([oldGraphEvent]);
    const second = await delta(s, first.cursor);
    expect(second.upserts.map(row => row.id)).toEqual([groupAnchor]);
    await db.update(conversationMembers).set({ status: 'left', leftAt: new Date() }).where(and(
      eq(conversationMembers.conversationId, groupId), eq(conversationMembers.actorId, s.humanActorId),
    ));
    await groupMessage(2);
    const own = await insertEvent(s, '2020-01-01T00:00:00.000001Z');
    const third = await delta(s, second.cursor, 10);
    expect(third.upserts.map(row => row.id)).toEqual([own]);
    expect(third.hasMore).toBe(false);
    expect((await delta(s, third.cursor)).upserts).toEqual([]);
  });

  it('bounds global backlog and keeps visible page order stable across publication batches', async () => {
    const s = await scene();
    const other = await scene();
    const outsider = await scene();
    await db.insert(worldEvents).values(Array.from({ length: SYNC_PUBLICATION_BATCH + 8 }, () =>
      event(other, '2026-08-01T00:00:00.000001Z')));
    const visible = [];
    for (let second = 1; second <= 5; second++) {
      visible.push(await insertEvent(s, `2026-09-01T00:00:0${second}.000001Z`));
    }
    const [before] = await db.select().from(worldEventPublicationState);
    const result = await delta(s, undefined, 2);
    expect(result.upserts.map(row => row.id)).toEqual(visible.slice(0, 2));
    expect(result.hasMore).toBe(true);
    const [after] = await db.select().from(worldEventPublicationState);
    expect(after!.lastPosition - before!.lastPosition).toBeLessThanOrEqual(BigInt(SYNC_PUBLICATION_BATCH + 3));
    const pending = await db.select({ id: worldEventPublications.eventId })
      .from(worldEventPublications).where(isNull(worldEventPublications.position));
    expect(pending.length).toBeGreaterThan(0);
    // Another graph can publish the remaining backlog without exposing it
    // or moving its own empty cursor.
    const stranger = await delta(outsider);
    expect(stranger).toMatchObject({ cursor: INITIAL_SYNC_CURSOR, upserts: [], hasMore: false });
    const replay = await delta(s, undefined, 2);
    expect(replay).toMatchObject({ cursor: result.cursor, upserts: result.upserts, hasMore: true });
    const second = await delta(s, result.cursor, 2);
    expect(second.upserts.map(row => row.id)).toEqual(visible.slice(2, 4));
    expect(second.hasMore).toBe(true);
    const third = await delta(s, second.cursor, 2);
    expect(third.upserts.map(row => row.id)).toEqual(visible.slice(4));
    expect(third.hasMore).toBe(false);
    expect(await delta(s, third.cursor)).toMatchObject({ cursor: third.cursor, upserts: [], hasMore: false });
  });

  it.runIf(Boolean(nativeUrl))('never publishes an event whose creating transaction rolls back', async () => {
    const s = await scene();
    const ready = gate();
    const release = gate();
    const aborted = event(s, '2026-10-01T00:00:00.000001Z');
    const failure = new Error('synthetic rollback');
    const rollback = db.transaction(async tx => {
      await tx.insert(worldEvents).values(aborted);
      ready.open();
      await release.wait;
      throw failure;
    });
    const observed = rollback.catch(error => error);
    await Promise.race([ready.wait, rollback.then(() => { throw new Error('Writer unexpectedly committed'); })]);
    let first: Awaited<ReturnType<typeof delta>>;
    try {
      const committed = await insertEvent(s, '2026-10-02T00:00:00.000001Z');
      first = await delta(s);
      expect(first.upserts.map(row => row.id)).toEqual([committed]);
    } finally {
      release.open();
      expect(await observed).toBe(failure);
    }
    expect(await db.select().from(worldEventPublications).where(eq(worldEventPublications.eventId, aborted.id))).toEqual([]);
    const later = await insertEvent(s, '2020-10-01T00:00:00.000001Z');
    expect((await delta(s, first!.cursor)).upserts.map(row => row.id)).toEqual([later]);
  });

  it.runIf(Boolean(nativeUrl))('concurrent publishers deliver a stable page and allocate each committed event once', async () => {
    const s = await scene();
    const events = [await insertEvent(s, '2026-11-01T00:00:00.000001Z'), await insertEvent(s, '2026-11-01T00:00:00.000002Z')];
    const pages = await Promise.all(Array.from({ length: 6 }, () => delta(s)));
    for (const page of pages) {
      expect(page.cursor).toBe(pages[0]!.cursor);
      expect(page.upserts.map(row => row.id)).toEqual([events[0]]);
    }
    const [first] = await db.select().from(worldEventPublications).where(eq(worldEventPublications.eventId, events[0]!));
    const [second] = await db.select().from(worldEventPublications).where(eq(worldEventPublications.eventId, events[1]!));
    expect(first?.position).not.toBeNull();
    expect(second?.position).toBe(first!.position! + 1n);
    expect((await delta(s, pages[0]!.cursor)).upserts.map(row => row.id)).toEqual([events[1]]);
  });

  it('rolls back all publication positions and the high-water mark if assignment fails', async () => {
    const s = await scene();
    const id = await insertEvent(s, '2026-12-01T00:00:00.000001Z');
    const [before] = await db.select().from(worldEventPublicationState);
    await db.execute(sql`CREATE FUNCTION cb_reject_publication() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic publication failure'; END; $$`);
    await db.execute(sql`CREATE TRIGGER cb_reject_publication BEFORE UPDATE OF position ON world_event_publications
      FOR EACH ROW EXECUTE FUNCTION cb_reject_publication()`);
    try {
      const failed = await app.inject({ method: 'GET', url: '/v1/sync', headers: s.headers });
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).not.toHaveProperty('cursor');
      const [unpublished] = await db.select().from(worldEventPublications).where(eq(worldEventPublications.eventId, id));
      expect(unpublished?.position).toBeNull();
      expect((await db.select().from(worldEventPublicationState))[0]?.lastPosition).toBe(before?.lastPosition);
    } finally {
      await db.execute(sql`DROP TRIGGER cb_reject_publication ON world_event_publications`);
      await db.execute(sql`DROP FUNCTION cb_reject_publication()`);
    }
    const retry = await delta(s);
    expect(retry.upserts.map(row => row.id)).toEqual([id]);
    expect((await delta(s, retry.cursor)).upserts).toEqual([]);
  });

  it.runIf(Boolean(nativeUrl))('skips the publication lock for empty polls and never takes it in event writers', async () => {
    const s = await scene();
    await insertEvent(s, '2026-12-10T00:00:00.000001Z');
    const first = await delta(s);
    expect(await db.select().from(worldEventPublications).where(isNull(worldEventPublications.position))).toEqual([]);
    const ready = gate();
    const release = gate();
    let lockedPid = 0;
    const lock = db.transaction(async tx => {
      await tx.select().from(worldEventPublicationState).for('update');
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      lockedPid = backend!.pid;
      ready.open();
      await release.wait;
    });
    await Promise.race([ready.wait, lock.then(() => { throw new Error('Publication lock released unexpectedly'); })]);

    // A blocked implementation fails on actual PostgreSQL lock evidence,
    // not an arbitrary assumed sleep or merely a smaller test timeout.
    async function whileLockHeld<T>(operation: Promise<T>): Promise<T> {
      let done = false;
      const settled = operation.finally(() => { done = true; });
      try {
        while (!done) {
          const [row] = await db.execute<{ blocked: boolean }>(sql`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database()
              AND ${lockedPid} = ANY(pg_blocking_pids(pid))) AS blocked
          `);
          expect(row?.blocked).toBe(false);
          if (!done) await Promise.race([settled, new Promise(resolve => setTimeout(resolve, 10))]);
        }
        return await settled;
      } catch (error) {
        release.open();
        await Promise.allSettled([settled]);
        throw error;
      }
    }
    let newId: string;
    try {
      const empty = await whileLockHeld(delta(s, first.cursor));
      expect(empty).toMatchObject({ cursor: first.cursor, upserts: [], hasMore: false });
      newId = await whileLockHeld(insertEvent(s, '2026-12-11T00:00:00.000001Z'));
      const [pending] = await db.select().from(worldEventPublications)
        .where(eq(worldEventPublications.eventId, newId));
      expect(pending?.position).toBeNull();
    } finally {
      release.open();
      await lock;
    }
    expect((await delta(s, first.cursor)).upserts.map(row => row.id)).toEqual([newId!]);
  });

  it('allocates and resumes exact PostgreSQL bigint positions beyond JS safe integers', async () => {
    const s = await scene();
    expect(await db.select().from(worldEventPublications).where(isNull(worldEventPublications.position))).toEqual([]);
    // Advance only this disposable fixture's internal counter; no event
    // payload or historical position is changed.
    const high = 9007199254740993n;
    await db.update(worldEventPublicationState).set({ lastPosition: high })
      .where(eq(worldEventPublicationState.id, 1));
    const a = await insertEvent(s, '2026-12-20T00:00:00.000001Z');
    const b = await insertEvent(s, '2026-12-20T00:00:00.000002Z');
    const first = await delta(s);
    expect(first.upserts.map(row => row.id)).toEqual([a]);
    const [aPosition] = await db.select().from(worldEventPublications).where(eq(worldEventPublications.eventId, a));
    const [bPosition] = await db.select().from(worldEventPublications).where(eq(worldEventPublications.eventId, b));
    expect(aPosition?.position).toBe(high + 1n);
    expect(bPosition?.position).toBe(high + 2n);
    expect((await db.select().from(worldEventPublicationState))[0]?.lastPosition).toBe(high + 2n);
    const second = await delta(s, first.cursor);
    expect(second.upserts.map(row => row.id)).toEqual([b]);
    expect((await delta(s, second.cursor)).upserts).toEqual([]);
  });
});
