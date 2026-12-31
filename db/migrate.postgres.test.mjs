import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

const fixtureUrl = process.env.MIGRATION_TEST_DATABASE_URL;
assert.ok(fixtureUrl, 'Set MIGRATION_TEST_DATABASE_URL to the disposable PostgreSQL service.');
const adminUrl = new URL(fixtureUrl);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(adminUrl.hostname), 'Use a loopback PostgreSQL fixture.');
const admin = postgres(adminUrl.href, { max: 1 });
after(() => admin.end());

const run = promisify(execFile);
const journal = JSON.parse(await readFile(new URL('./migrations/meta/_journal.json', import.meta.url), 'utf8'));
const history = await Promise.all(journal.entries.map(async entry => ({
  ...entry,
  sql: await readFile(new URL(`./migrations/${entry.tag}.sql`, import.meta.url), 'utf8'),
})));
const originalHash = '6d875a3d5dd39ef93aabfcd355d766d0736c88fcb46265e72cc255a0bcc6b751';

async function createFixture(t) {
  const name = `cb_r5_${randomUUID().replaceAll('-', '')}`;
  await admin`create database ${admin(name)}`;
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const client = postgres(url.href, { max: 1, onnotice: () => {} });
  t.after(async () => {
    await client.end();
    await admin`drop database ${admin(name)}`;
  });
  return { client, url: url.href };
}

function cli(url) {
  return run('npm', ['run', 'db:migrate'], {
    env: {
      ...process.env, DATABASE_URL: url, DATABASE_POOLED: 'false', NODE_ENV: 'test',
      SESSION_SIGNING_KEY: 'synthetic-r5-migration-fixture-signing-key',
    },
  });
}

async function legacyDrizzle(client, original) {
  const folder = await mkdtemp(join(tmpdir(), 'chat-buddy-old-drizzle-'));
  try {
    await mkdir(join(folder, 'meta'));
    await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }));
    let sql = history[0].sql;
    if (original) {
      // Reproduce the immutable bytes of 693f9025 without a full Git checkout in CI.
      const start = sql.indexOf('CREATE TABLE IF NOT EXISTS "tool_executions"');
      assert.ok(start >= 0);
      sql = sql.slice(0, start) + sql.slice(start).replace('"conversation_id" uuid,', '"conversation_id" uuid NOT NULL,');
      assert.equal(createHash('sha256').update(sql).digest('hex'), originalHash);
    }
    await writeFile(join(folder, `${history[0].tag}.sql`), sql);
    await migrate(drizzle(client), { migrationsFolder: folder });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function receipts(client) {
  return client`select id, hash, created_at::text from drizzle.__drizzle_migrations order by created_at`;
}

async function assertLatest(client) {
  const [checkpoint] = await client`select
    to_regclass('public.push_delivery_attempts') is not null as delivery_table,
    to_regclass('public.actor_reports_graph_idx') is not null as report_index,
    to_regclass('public.account_portable_merge_quotas') is not null as archive_quota_table,
    to_regclass('public.relationship_blocks') is not null as block_ownership_table,
    to_regclass('public.contact_invites_creator_idx') is not null as existing_invite_index,
    (select count(*)::int from information_schema.columns where table_schema = 'public'
      and table_name = 'sessions' and column_name in ('access_token_hash', 'user_agent', 'last_seen_at')) as session_fields`;
  assert.deepEqual({ ...checkpoint }, { delivery_table: true, report_index: true, archive_quota_table: true, block_ownership_table: true, existing_invite_index: true, session_fields: 3 });
  assert.equal((await receipts(client)).length, history.length);
}

test('production migration command applies a clean journal and the next run is a no-op', async t => {
  const { client, url } = await createFixture(t);
  assert.match((await cli(url)).stdout, new RegExp(`migrations applied: ${history.length}\\b`));
  await assertLatest(client);
  const before = [...await receipts(client)];
  assert.match((await cli(url)).stdout, /migrations applied: 0\b/);
  assert.deepEqual([...await receipts(client)], before);
});

for (const original of [true, false]) {
  test(`upgrades the ${original ? 'original' : 'nullable'} recorded 0000 and preserves session data`, async t => {
    const { client, url } = await createFixture(t);
    await legacyDrizzle(client, original);
    const [before] = await receipts(client);
    const [column] = await client`select is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'tool_executions' and column_name = 'conversation_id'`;
    assert.equal(column.is_nullable, original ? 'NO' : 'YES');
    const [account] = await client`insert into accounts (display_name) values ('R5 fixture') returning id`;
    const [session] = await client`insert into sessions (account_id, refresh_token_hash, expires_at)
      values (${account.id}, 'fixture-hash', now() + interval '1 day') returning id`;

    assert.match((await cli(url)).stdout, new RegExp(`migrations applied: ${history.length - 1}\\b`));
    await assertLatest(client);
    assert.deepEqual((await receipts(client))[0], before);
    const [afterSession] = await client`select account_id, refresh_token_hash, user_agent, last_seen_at is not null as seen
      from sessions where id = ${session.id}`;
    assert.deepEqual({ ...afterSession }, {
      account_id: account.id, refresh_token_hash: 'fixture-hash', user_agent: 'Unknown', seen: true,
    });
    assert.match((await cli(url)).stdout, /migrations applied: 0\b/);
  });
}

test('refuses old all-SQL bootstrapping without creating a Drizzle receipt', async t => {
  const { client, url } = await createFixture(t);
  for (const migration of history.slice(0, 6)) await client.unsafe(migration.sql).simple();
  await assert.rejects(cli(url), /nonempty without trusted Drizzle history/);
  const [state] = await client`select to_regclass('drizzle.__drizzle_migrations') is null as no_receipt,
    to_regclass('public.actor_reports_graph_idx') is null as no_new_index`;
  assert.deepEqual({ ...state }, { no_receipt: true, no_new_index: true });
});

test('refuses unrecorded schema changes beside a known receipt', async t => {
  const { client, url } = await createFixture(t);
  await legacyDrizzle(client, false);
  const before = [...await receipts(client)];
  await client.unsafe(history[1].sql).simple();
  await assert.rejects(cli(url), /recorded schema has column drift/);
  assert.deepEqual([...await receipts(client)], before);
  const [state] = await client`select to_regclass('public.push_delivery_attempts') is null as no_pending_table`;
  assert.equal(state.no_pending_table, true);
});

test('serializes simultaneous production migrations on the same new database', async t => {
  const { client, url } = await createFixture(t);
  const afterRuns = await Promise.all([cli(url), cli(url)]);
  const applied = afterRuns.map(({ stdout }) => Number(stdout.match(/migrations applied: (\d+)/)?.[1])).sort((a, b) => a - b);
  assert.deepEqual(applied, [0, history.length]);
  await assertLatest(client);
});

test('upgrades the recorded 0008 social data without losing directional consent or lifting legacy blocks', async t => {
  const { client, url } = await createFixture(t);
  const folder = await mkdtemp(join(tmpdir(), 'chat-buddy-social-0008-'));
  try {
    const previous = history.slice(0, 9);
    assert.equal(previous.at(-1).tag, '0008_portable_merge_account_quota');
    await mkdir(join(folder, 'meta'));
    await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 9) }));
    await Promise.all(previous.map(entry => writeFile(join(folder, `${entry.tag}.sql`), entry.sql)));
    await migrate(drizzle(client), { migrationsFolder: folder });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }

  const [graph] = await client`insert into social_graphs default values returning id`;
  async function human() {
    const [actor] = await client`insert into actors (social_graph_id, type, public_name)
      values (${graph.id}, 'human', 'Social migration fixture') returning id`;
    return actor.id;
  }
  const [a, b, c, d, e] = await Promise.all(Array.from({ length: 5 }, () => human()));
  async function relationship(peer, state) {
    const [rel] = await client`insert into relationships
      (social_graph_id, actor_a_id, actor_b_id, state, initiated_by, created_at, updated_at)
      values (${graph.id}, ${a}, ${peer}, ${state}, ${a},
        '2026-12-29T00:00:00Z', '2026-12-30T00:00:00Z') returning id`;
    return rel.id;
  }
  const known = await relationship(b, 'blocked');
  const ambiguous = await relationship(c, 'blocked');
  const stale = await relationship(d, 'blocked');
  const accepted = await relationship(e, 'accepted');
  // The actual blocker can be DIFFERENT from initiated_by.
  await client`insert into world_events
    (social_graph_id, actor_id, type, subject_actor_ids, payload, visibility_policy, occurred_at, idempotency_key)
    values
    (${graph.id}, ${b}, 'actor_blocked', ${JSON.stringify([a, b])}::jsonb, ${JSON.stringify({ blockedActorId: a })}::jsonb, ${JSON.stringify({ participants: [b] })}::jsonb,
      '2026-12-30T00:00:01Z', 'social-migration-known-block'),
    (${graph.id}, ${d}, 'actor_blocked', ${JSON.stringify([a, d])}::jsonb, ${JSON.stringify({ blockedActorId: a })}::jsonb, ${JSON.stringify({ participants: [d] })}::jsonb,
      '2026-12-29T00:00:01Z', 'social-migration-stale-block')`;
  await client`insert into relationship_preferences
    (relationship_id, owner_actor_id, private_remark, allow_direct_message, allow_proactive_message, notification_level, muted_until, share_defaults)
    values (${known}, ${a}, 'keep my note', false, false, 'none', '2027-01-01T00:00:00Z', ${JSON.stringify({ private: true })}::jsonb)`;
  const before = await receipts(client);
  const rels = await client`select * from relationships order by id`;
  const events = await client`select * from world_events order by id`;
  const prefs = await client`select * from relationship_preferences`;

  assert.match((await cli(url)).stdout, /migrations applied: 1\b/);
  await assertLatest(client);
  assert.deepEqual((await receipts(client)).slice(0, before.length), [...before]);
  assert.deepEqual([...await client`select * from relationships order by id`], [...rels]);
  assert.deepEqual([...await client`select * from world_events order by id`], [...events]);
  assert.deepEqual([...await client`select * from relationship_preferences`], [...prefs]);
  const blocks = await client`select relationship_id, owner_actor_id from relationship_blocks`;
  const owners = id => blocks.filter(row => row.relationship_id === id).map(row => row.owner_actor_id).sort();
  assert.deepEqual(owners(known), [b]);
  assert.deepEqual(owners(ambiguous), [a, c].sort());
  assert.deepEqual(owners(stale), [a, d].sort());
  assert.deepEqual(owners(accepted), []);

  await client`insert into relationship_preferences (relationship_id, owner_actor_id, private_remark)
    values (${known}, ${b}, 'peer-only note')`;
  assert.equal((await client`select * from relationship_preferences where relationship_id = ${known}`).length, 2);
  const checkpoint = [...await receipts(client)];
  assert.match((await cli(url)).stdout, /migrations applied: 0\b/);
  assert.deepEqual([...await receipts(client)], checkpoint);
  assert.deepEqual([...await client`select relationship_id, owner_actor_id from relationship_blocks order by relationship_id, owner_actor_id`],
    [...blocks].sort((x, y) => x.relationship_id.localeCompare(y.relationship_id) || x.owner_actor_id.localeCompare(y.owner_actor_id)));
});
