import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../../db/index.js';
import { accounts, actors, sessions } from '../../db/schema.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import { buildServer } from '../index.js';
import { seedSocialGraph } from '../test/fixtures.js';
import { createNativeTestDatabase } from '../test/native-postgres.js';
import { closeTestDatabase, createTestDatabase, type TestDatabase } from '../test/pglite.js';

const nativeUrl = process.env.CHAT_BUDDY_SESSION_TEST_PG_URL;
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

const bearer = (accessToken: string) => ({ authorization: `Bearer ${accessToken}` });
const list = (accessToken: string) => app.inject({ method: 'GET', url: '/v1/auth/sessions', headers: bearer(accessToken) });
const refresh = (refreshToken: string) => app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refreshToken } });
const logout = (accessToken: string) => app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer(accessToken) });
const revoke = (accessToken: string, id: string) => app.inject({
  method: 'DELETE', url: `/v1/auth/sessions/${id}`, headers: bearer(accessToken),
});
type SessionItem = { id: string; userAgent: string; current: boolean; createdAt: string; revokedAt: string | null };
type TokenPair = { accessToken: string; refreshToken: string; accountId: string };
async function scene() {
  const seed = await seedSocialGraph(db as unknown as TestDatabase);
  const observer = await issueTokens(db, seed.accountId, 'Observer');
  const target = await issueTokens(db, seed.accountId, 'Target');
  const listed = await list(observer.accessToken);
  expect(listed.statusCode).toBe(200);
  const items = listed.json<{ items: SessionItem[] }>().items;
  return { ...seed, observer, target, targetRow: items.find(row => row.userAgent === 'Target')!, observerRow: items.find(row => row.current)! };
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

async function waitForBlocked(count: number, holder: number) {
  const end = Date.now() + 2000;
  do {
    const rows = await db.execute<{ pid: number; blockers: number[] }>(sql`
      SELECT pid, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
      WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
    `);
    if (rows.length >= count && rows.some(row => row.blockers.includes(holder))) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < end);
  throw new Error(`Expected ${count} actual PostgreSQL lock waiter(s)`);
}

describe('logical session lifetime', () => {
  it('preserves the listed logical device across refresh, rejects both old tokens, and revokes the successor by that ID', async () => {
    const s = await scene();
    const rotated = await refresh(s.target.refreshToken);
    expect(rotated.statusCode).toBe(200);
    const pair = rotated.json<TokenPair>();
    expect(Object.keys(rotated.json()).sort()).toEqual(['accessExpiresAt', 'accessToken', 'accountId', 'refreshExpiresAt', 'refreshToken']);
    expect(pair.accountId).toBe(s.accountId);
    expect(pair.accessToken).not.toEqual(s.target.accessToken);
    expect(pair.refreshToken).not.toEqual(s.target.refreshToken);
    expect((await list(s.target.accessToken)).statusCode).toBe(401);
    expect((await refresh(s.target.refreshToken)).statusCode).toBe(401);
    const own = (await list(pair.accessToken)).json<{ items: SessionItem[] }>().items;
    expect.soft(own.find(row => row.current)).toMatchObject({ id: s.targetRow.id, createdAt: s.targetRow.createdAt, userAgent: 'Target' });
    expect.soft(own).toHaveLength(2);
    expect((await revoke(s.observer.accessToken, s.targetRow.id)).statusCode).toBe(200);
    expect.soft((await list(pair.accessToken)).statusCode).toBe(401);
    expect.soft((await refresh(pair.refreshToken)).statusCode).toBe(401);
    expect((await list(s.observer.accessToken)).statusCode).toBe(200);
  });

  it('compares the current device canonically and keeps an already revoked other device idempotent', async () => {
    const s = await scene();
    expect.soft((await revoke(s.observer.accessToken, s.observerRow.id.toUpperCase())).statusCode).toBe(409);
    expect((await list(s.observer.accessToken)).statusCode).toBe(200);
    expect((await revoke(s.observer.accessToken, s.targetRow.id)).statusCode).toBe(200);
    const [first] = await db.select().from(sessions).where(eq(sessions.id, s.targetRow.id));
    expect(first?.revokedAt).not.toBeNull();
    expect((await revoke(s.observer.accessToken, s.targetRow.id.toUpperCase())).statusCode).toBe(200);
    const [again] = await db.select().from(sessions).where(eq(sessions.id, s.targetRow.id));
    expect(again?.revokedAt).toEqual(first?.revokedAt);
  });

  it('honors an existing historical revoked row and rotates only the exact live session', async () => {
    const s = await scene();
    const historical = await issueTokens(db, s.accountId, 'Historical');
    const revokedAt = new Date(1000);
    await db.update(sessions).set({ revokedAt }).where(and(eq(sessions.accountId, s.accountId), eq(sessions.userAgent, 'Historical')));
    const [old] = await db.select().from(sessions).where(and(eq(sessions.accountId, s.accountId), eq(sessions.userAgent, 'Historical')));
    const attempts = await Promise.all([refresh(s.target.refreshToken), refresh(s.target.refreshToken)]);
    expect(attempts.map(response => response.statusCode).sort()).toEqual([200, 401]);
    const pair = attempts.find(response => response.statusCode === 200)!.json<TokenPair>();
    const [unchanged] = await db.select().from(sessions).where(eq(sessions.id, old!.id));
    expect(unchanged).toEqual(old);
    expect((await list(historical.accessToken)).statusCode).toBe(401);
    expect((await refresh(historical.refreshToken)).statusCode).toBe(401);
    expect((await list(pair.accessToken)).statusCode).toBe(200);
    const active = await db.select().from(sessions).where(and(eq(sessions.accountId, s.accountId), isNull(sessions.revokedAt)));
    expect.soft(active.map(row => row.id).sort()).toEqual([s.observerRow.id, s.targetRow.id].sort());
  });

  it('dev sign-in returns the existing active human actor, not an assumed account-as-actor ID', async () => {
    const s = await scene();
    const email = `${s.accountId}@example.invalid`;
    await db.update(accounts).set({ primaryEmail: email }).where(eq(accounts.id, s.accountId));
    const res = await app.inject({ method: 'POST', url: '/v1/auth/dev-signin', payload: { displayName: 'Fixture', email } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accountId: s.accountId, actorId: s.humanActorId });
    expect((await list(res.json<TokenPair>().accessToken)).statusCode).toBe(200);
  });

  it.each([{ type: 'character' as const }, { status: 'retired' as const }])(
    'does not grant graph identity to an account-linked but ineligible actor (%j)',
    async change => {
      const s = await scene();
      await db.update(actors).set(change).where(eq(actors.id, s.humanActorId));
      const view = await app.inject({ method: 'GET', url: '/v1/actors', headers: bearer(s.observer.accessToken) });
      expect(view.statusCode).toBe(403);
      expect((await list(s.observer.accessToken)).statusCode).toBe(200);
      expect((await logout(s.observer.accessToken)).statusCode).toBe(200);
    },
  );

  it('keeps the production dev bootstrap disabled', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    resetServerEnvForTests();
    try {
      const res = await app.inject({ method: 'POST', url: '/v1/auth/dev-signin', payload: { displayName: 'Fixture' } });
      expect(res.statusCode).toBe(404);
    } finally {
      vi.stubEnv('NODE_ENV', 'test');
      resetServerEnvForTests();
    }
  });

  it.runIf(Boolean(nativeUrl))('serializes logout-all behind a real in-flight refresh that already holds the account row', async () => {
    const s = await scene();
    const unrelated = await seedSocialGraph(db as unknown as TestDatabase);
    const other = await issueTokens(db, unrelated.accountId);
    const ready = gate();
    const release = gate();
    let holder = 0;
    const lock = db.transaction(async tx => {
      await tx.select().from(sessions).where(eq(sessions.id, s.targetRow.id)).for('update');
      const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() AS pid`);
      holder = row!.pid;
      ready.open();
      await release.wait;
    });
    await Promise.race([ready.wait, lock.then(() => { throw Error('Session lock released early'); })]);
    const rotation = refresh(s.target.refreshToken);
    let ending: ReturnType<typeof logout> | undefined;
    try {
      await waitForBlocked(1, holder);
      ending = logout(s.observer.accessToken);
      await waitForBlocked(2, holder);
    } finally {
      release.open();
      await lock;
      await Promise.allSettled([rotation, ending]);
    }
    const rotated = await rotation;
    expect(rotated.statusCode).toBe(200);
    expect((await ending!).statusCode).toBe(200);
    const pair = rotated.json<TokenPair>();
    expect.soft((await list(pair.accessToken)).statusCode).toBe(401);
    expect.soft((await refresh(pair.refreshToken)).statusCode).toBe(401);
    expect(await db.select().from(sessions).where(and(eq(sessions.accountId, s.accountId), isNull(sessions.revokedAt)))).toEqual([]);
    expect((await list(other.accessToken)).statusCode).toBe(200);
  });

  it.runIf(Boolean(nativeUrl))('does not authenticate a read that waited on a now-revoked session or touch its lastSeen', async () => {
    const s = await scene();
    const ready = gate();
    const release = gate();
    let holder = 0;
    const seenAt = new Date(1000);
    await db.update(sessions).set({ lastSeenAt: seenAt }).where(eq(sessions.id, s.targetRow.id));
    const lock = db.transaction(async tx => {
      await tx.select().from(sessions).where(eq(sessions.id, s.targetRow.id)).for('update');
      const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() AS pid`);
      holder = row!.pid;
      ready.open();
      await release.wait;
      await tx.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, s.targetRow.id));
    });
    await Promise.race([ready.wait, lock.then(() => { throw Error('Session lock released early'); })]);
    const request = list(s.target.accessToken);
    try {
      await waitForBlocked(1, holder);
    } finally {
      release.open();
      await lock;
      await Promise.allSettled([request]);
    }
    expect.soft((await request).statusCode).toBe(401);
    const [row] = await db.select().from(sessions).where(eq(sessions.id, s.targetRow.id));
    expect(row?.lastSeenAt).toEqual(seenAt);
  });
  it('never moves lastSeen backwards when a legacy device timestamp is ahead of the current server clock', async () => {
    const s = await scene();
    const legacy = new Date('2099-01-01T00:00:00Z');
    await db.update(sessions).set({ lastSeenAt: legacy }).where(eq(sessions.id, s.targetRow.id));
    expect((await list(s.target.accessToken)).statusCode).toBe(200);
    const rotated = await refresh(s.target.refreshToken);
    expect(rotated.statusCode).toBe(200);
    const [row] = await db.select().from(sessions).where(eq(sessions.id, s.targetRow.id));
    expect(row?.lastSeenAt).toEqual(legacy);
    expect(row?.revokedAt).toBeNull();
    expect((await list(rotated.json<TokenPair>().accessToken)).statusCode).toBe(200);
  });

  it.runIf(Boolean(nativeUrl))('rejects a signed bearer that expires while waiting for the session row without updating lastSeen', async () => {
    const s = await scene();
    const ready = gate();
    const release = gate();
    let holder = 0;
    const seenAt = new Date(1000);
    const until = Date.now() + 1000;
    const payload = `${s.accountId}.${until}.synthetic-expiring-access`;
    const signed = `${Buffer.from(payload).toString('base64url')}.${createHmac('sha256', '0'.repeat(32)).update(payload).digest('base64url')}`;
    await db.update(sessions).set({ lastSeenAt: seenAt, accessTokenHash: createHash('sha256').update(signed).digest('hex') })
      .where(eq(sessions.id, s.targetRow.id));
    const lock = db.transaction(async tx => {
      await tx.select().from(sessions).where(eq(sessions.id, s.targetRow.id)).for('update');
      const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() AS pid`);
      holder = row!.pid;
      ready.open();
      await release.wait;
    });
    await Promise.race([ready.wait, lock.then(() => { throw Error('Session lock released early'); })]);
    const request = list(signed);
    try {
      await waitForBlocked(1, holder);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, until - Date.now() + 5)));
    } finally {
      release.open();
      await lock;
      await Promise.allSettled([request]);
    }
    expect((await request).statusCode).toBe(401);
    const [row] = await db.select().from(sessions).where(eq(sessions.id, s.targetRow.id));
    expect(row?.lastSeenAt).toEqual(seenAt);
  });

});
