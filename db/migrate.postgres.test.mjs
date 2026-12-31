import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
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
    (select count(*)::int from information_schema.columns where table_schema = 'public'
      and table_name = 'proactive_intents' and column_name in ('claim_token', 'claim_expires_at')) as lease_fields,
    to_regclass('public.contact_invites_creator_idx') is not null as existing_invite_index,
    to_regclass('public.world_events_message_receipt_idx') is not null as message_receipt_index,
    (select count(*)::int from information_schema.columns where table_schema = 'public'
      and table_name = 'conversation_members' and column_name = 'history_after_sequence'
      and data_type = 'integer' and is_nullable = 'YES') as admission_field,
    (select count(*)::int from information_schema.columns where table_schema = 'public'
      and table_name = 'sessions' and column_name in ('access_token_hash', 'user_agent', 'last_seen_at')) as session_fields`;
  assert.deepEqual({ ...checkpoint }, { delivery_table: true, report_index: true, archive_quota_table: true, block_ownership_table: true, lease_fields: 2, existing_invite_index: true, message_receipt_index: true, admission_field: 1, session_fields: 3 });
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

  assert.match((await cli(url)).stdout, new RegExp(`migrations applied: ${history.length - 9}\\b`));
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

/** Minimal real contact, with explicit synthetic push permission. */
async function proactiveFixture(client) {
  const [graph] = await client`insert into social_graphs default values returning id`;
  const [account] = await client`insert into accounts (display_name) values ('Disposable proactive fixture') returning id`;
  const [human] = await client`insert into actors (social_graph_id, account_id, type, public_name)
    values (${graph.id}, ${account.id}, 'human', 'Human') returning id`;
  const [character] = await client`insert into actors (social_graph_id, type, public_name)
    values (${graph.id}, 'character', 'Character') returning id`;
  await client`insert into relationships (social_graph_id, actor_a_id, actor_b_id, state, initiated_by)
    values (${graph.id}, ${human.id}, ${character.id}, 'accepted', ${human.id})`;
  const [conversation] = await client`insert into conversations (social_graph_id, type, created_by_actor_id)
    values (${graph.id}, 'direct', ${human.id}) returning id`;
  await client`insert into conversation_members (conversation_id, actor_id, status, joined_at)
    values (${conversation.id}, ${human.id}, 'active', now()), (${conversation.id}, ${character.id}, 'active', now())`;
  await client`insert into devices (account_id, platform, app_version, notification_permission, push_token_encrypted)
    values (${account.id}, 'ios', 'fixture', 'granted', 'synthetic-test-token')`;
  const time = new Date();
  async function intent(status = 'pending') {
    const id = randomUUID();
    await client`insert into proactive_intents
      (id, source_actor_id, target_actor_id, source_event_id, reason, private_context, desired_effect,
       not_before, expires_at, priority, status, quiet_hours_policy, dedupe_key)
      values (${id}, ${character.id}, ${human.id}, ${randomUUID()}, 'fixture reason',
        ${JSON.stringify({ note: 'preserve private data' })}::jsonb, 'fixture effect',
        ${new Date(time.getTime() - 1000).toISOString()}::timestamptz,
        ${new Date(time.getTime() + 3600_000).toISOString()}::timestamptz,
        50, ${status}, '{}'::jsonb, ${'fixture-' + id})`;
    return id;
  }
  return { graph: graph.id, account: account.id, human: human.id, character: character.id,
    conversation: conversation.id, time, intent };
}

test('upgrades recorded 0009 intents in place, preserving legacy claimed/terminal records and no-op replay', async t => {
  const { client, url } = await createFixture(t);
  const folder = await mkdtemp(join(tmpdir(), 'chat-buddy-proactive-0009-'));
  try {
    const previous = history.slice(0, 10);
    assert.equal(previous.at(-1).tag, '0009_social_relationship_ownership');
    await mkdir(join(folder, 'meta'));
    await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 10) }));
    await Promise.all(previous.map(entry => writeFile(join(folder, `${entry.tag}.sql`), entry.sql)));
    await migrate(drizzle(client), { migrationsFolder: folder });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  const fixture = await proactiveFixture(client);
  for (const state of ['pending', 'claimed', 'sent', 'cancelled', 'expired', 'failed']) await fixture.intent(state);
  const before = await receipts(client);
  const original = await client`select * from proactive_intents order by id`;
  assert.match((await cli(url)).stdout, new RegExp(`migrations applied: ${history.length - 10}\\b`));
  await assertLatest(client);
  const migrated = await client`select * from proactive_intents order by id`;
  assert.deepEqual([...migrated.map(({ claim_token, claim_expires_at, ...rest }) => {
    assert.equal(claim_token, null);
    assert.equal(claim_expires_at, null);
    return rest;
  })], [...original].map(row => ({ ...row })));
  assert.deepEqual((await receipts(client)).slice(0, before.length), [...before]);

  // A partially written lease must never become an apparently owned claim.
  const [claimed] = await client`select id from proactive_intents where status = 'claimed'`;
  await assert.rejects(client`update proactive_intents set claim_token = ${randomUUID()} where id = ${claimed.id}`,
    /proactive_intents_claim_pair/);
  const finalReceipts = [...await receipts(client)];
  assert.match((await cli(url)).stdout, /migrations applied: 0\b/);
  assert.deepEqual([...await receipts(client)], finalReceipts);
  assert.deepEqual([...await client`select * from proactive_intents order by id`], [...migrated]);
});

const WORKER_PROCESS = `
import { createDatabase } from './db/index.ts';
import { runProactiveTick } from './server/workers/proactive.ts';
const url = new URL(process.env.PROACTIVE_FIXTURE_URL);
if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname) || !url.pathname.startsWith('/cb_r5_')) throw new Error('Disposable fixture only');
const db = createDatabase({ databaseUrl: url.href, max: 2, pooled: false });
const result = await runProactiveTick(db, {
  now: new Date(process.env.PROACTIVE_FIXTURE_NOW),
  generateMessage: async () => {
    if (process.env.PROACTIVE_FIXTURE_STAGE === 'crash') {
      process.stdout.write('CLAIM_DURABLE\\n');
      await new Promise(() => {});
    }
    return 'Recovered once, no remote provider';
  },
});
process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n', () => process.exit(0));
`;

function workerProcess(t, url, now, stage) {
  const proc = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', WORKER_PROCESS], {
    env: { ...process.env, NODE_ENV: 'test', PROACTIVE_FIXTURE_URL: url,
      PROACTIVE_FIXTURE_NOW: now.toISOString(), PROACTIVE_FIXTURE_STAGE: stage },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '', error = '';
  proc.stdout.on('data', chunk => { output += chunk.toString(); });
  proc.stderr.on('data', chunk => { error += chunk.toString(); });
  const exited = once(proc, 'close');
  t.after(async () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); await exited; });
  return { proc, exited, text: () => output, stderr: () => error };
}

async function waitForClaim(worker) {
  let timer;
  try {
    await new Promise((resolve, reject) => {
      if (worker.text().includes('CLAIM_DURABLE')) return resolve();
      worker.proc.stdout.on('data', () => {
        if (worker.text().includes('CLAIM_DURABLE')) resolve();
      });
      worker.exited.then(([code, signal]) => reject(new Error(`Worker exited before durable claim ${code}/${signal}: ${worker.stderr()}`)));
      timer = setTimeout(() => reject(new Error('Timed out waiting for durable claim')), 25_000);
    });
  } finally { clearTimeout(timer); }
}

test('a real worker process can be killed after durable claim, and a new process recovers exactly once', { timeout: 60_000 }, async t => {
  const { client, url } = await createFixture(t);
  await migrate(drizzle(client), { migrationsFolder: './db/migrations' });
  const fixture = await proactiveFixture(client);
  const id = await fixture.intent();
  const workers = [];
  function startWorker(now, stage) {
    const worker = workerProcess(t, url, now, stage);
    workers.push(worker);
    return worker;
  }
  try {
    const crashed = startWorker(fixture.time, 'crash');
    await waitForClaim(crashed);
    const [claimed] = await client`select status, claim_token, extract(epoch from claim_expires_at) * 1000 as lease_millis from proactive_intents where id = ${id}`;
    assert.equal(claimed.status, 'claimed');
    assert.ok(claimed.claim_token);
    const leaseExpiry = new Date(Number(claimed.lease_millis));
    assert.ok(Number.isFinite(leaseExpiry.getTime()) && leaseExpiry > fixture.time);
    crashed.proc.kill('SIGKILL');
    assert.deepEqual(await crashed.exited, [null, 'SIGKILL']);
    assert.equal((await client`select * from messages`).length, 0);
    assert.equal((await client`select * from push_delivery_attempts`).length, 0);

    // A genuinely new process observes the old lease expired, fences it,
    // then commits the message and receipt atomically. No provider or APNs.
    const afterLease = new Date(leaseExpiry.getTime() + 1000);
    const recovered = startWorker(afterLease, 'recover');
    assert.deepEqual(await recovered.exited, [0, null], recovered.stderr());
    assert.match(recovered.text(), /"sent":1/);
    const [final] = await client`select status, claim_token, claim_expires_at from proactive_intents where id = ${id}`;
    assert.deepEqual({ ...final }, { status: 'sent', claim_token: null, claim_expires_at: null });
    assert.deepEqual([...await client`select content from messages`].map(row => row.content), ['Recovered once, no remote provider']);
    assert.equal((await client`select id from world_events where type = 'proactive_message_sent'`).length, 1);
    assert.equal((await client`select id from push_delivery_attempts where intent_id = ${id}`).length, 1);

    const replay = startWorker(afterLease, 'recover');
    assert.deepEqual(await replay.exited, [0, null], replay.stderr());
    assert.match(replay.text(), /"sent":0/);
    assert.equal((await client`select * from messages`).length, 1);
    assert.equal((await client`select * from push_delivery_attempts`).length, 1);
  } finally {
    // Stop any child before createFixture drops the isolated database, even
    // if a test assertion failed before the intentional process kill.
    for (const worker of workers) {
      if (worker.proc.exitCode === null && worker.proc.signalCode === null) worker.proc.kill('SIGKILL');
    }
    await Promise.allSettled(workers.map(worker => worker.exited));
  }
});

test('upgrades a recorded 0010 without inventing admission boundaries or changing history', async t => {
  const { client, url } = await createFixture(t);
  const folder = await mkdtemp(join(tmpdir(), 'chat-buddy-admission-0010-'));
  try {
    const previous = history.slice(0, 11);
    assert.equal(previous.at(-1).tag, '0010_proactive_claim_lease');
    await mkdir(join(folder, 'meta'));
    await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 11) }));
    await Promise.all(previous.map(entry => writeFile(join(folder, `${entry.tag}.sql`), entry.sql)));
    await migrate(drizzle(client), { migrationsFolder: folder });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }

  const [graph] = await client`insert into social_graphs default values returning id`;
  async function actor(type) {
    const [row] = await client`insert into actors (social_graph_id, type, public_name)
      values (${graph.id}, ${type}, 'Disposable admission fixture') returning id`;
    return row.id;
  }
  const [host, existing, pending, unknown] = await Promise.all([
    actor('human'), actor('character'), actor('human'), actor('human'),
  ]);
  async function conversation(type) {
    const [row] = await client`insert into conversations (social_graph_id, type, created_by_actor_id)
      values (${graph.id}, ${type}, ${host}) returning id`;
    return row.id;
  }
  const group = await conversation('group');
  const direct = await conversation('direct');
  await client`insert into conversation_members (conversation_id, actor_id, status, role, joined_at, last_read_sequence)
    values (${group}, ${host}, 'active', 'moderator', '2026-10-01T00:00:00.123456Z', 17),
      (${group}, ${existing}, 'active', 'member', '2026-10-01T00:00:02.654321Z', 9),
      (${group}, ${pending}, 'invited', 'member', null, 0),
      (${group}, ${unknown}, 'active', 'member', null, 2),
      (${direct}, ${host}, 'active', 'member', null, 3)`;
  const [message] = await client`insert into messages
    (conversation_id, sender_actor_id, sequence, client_idempotency_key, kind, content, created_at)
    values (${group}, ${existing}, 0, 'legacy-seq-zero', 'text', 'Preserve earlier message',
      '2026-10-01T00:00:10.123456Z') returning id`;
  await client`insert into messages
    (conversation_id, sender_actor_id, sequence, client_idempotency_key, kind, content, deleted_at)
    values (${group}, ${host}, 19, 'legacy-soft-delete', 'text', 'Preserve tombstone', now())`;
  await client`insert into world_events
    (social_graph_id, type, actor_id, conversation_id, payload, visibility_policy, occurred_at, idempotency_key)
    values (${graph.id}, 'message_sent', ${existing}, ${group},
      ${JSON.stringify({ messageId: message.id, sequence: 0 })}::jsonb,
      ${JSON.stringify({ conversation: group })}::jsonb,
      '2026-10-01T00:00:01.654321Z', 'legacy-admission-receipt')`;
  // Old malformed payloads are not constrained by the message schema.
  // Use low-compressibility 12.8KB of text to catch oversized btree keys.
  await client`insert into world_events
    (social_graph_id, type, actor_id, conversation_id, payload, idempotency_key)
    values (${graph.id}, 'message_sent', ${host}, ${group},
      jsonb_build_object('messageId', (select string_agg(md5(n::text), '') from generate_series(1, 400) n)),
      'legacy-malformed-long-receipt')`;
  const oldLedger = [...await receipts(client)];
  // JSONB preserves full timestamp precision, unlike JS Date conversion.
  const snapshot = () => client`select
    (select jsonb_agg(to_jsonb(cm) - 'history_after_sequence' order by conversation_id, actor_id)
      from conversation_members cm) as members,
    (select jsonb_agg(to_jsonb(m) order by id) from messages m) as messages,
    (select jsonb_agg(to_jsonb(e) order by id) from world_events e) as events`;
  const before = [...await snapshot()];
  assert.match((await cli(url)).stdout, /migrations applied: 1\b/);
  await assertLatest(client);
  assert.deepEqual([...await snapshot()], before);
  assert.deepEqual((await receipts(client)).slice(0, 11), oldLedger);
  const [unknownBoundaries] = await client`select count(*)::int as count from conversation_members
    where history_after_sequence is null`;
  assert.equal(unknownBoundaries.count, 5);
  await client`update conversation_members set history_after_sequence = -1 where conversation_id = ${group} and actor_id = ${host}`;
  await client`update conversation_members set history_after_sequence = 19 where conversation_id = ${group} and actor_id = ${existing}`;
  await assert.rejects(client`update conversation_members set history_after_sequence = -2 where conversation_id = ${group}`,
    { code: '23514' });
  const boundaries = [...await client`select conversation_id, actor_id, history_after_sequence from conversation_members
    order by conversation_id, actor_id`];
  const ledger = [...await receipts(client)];
  assert.match((await cli(url)).stdout, /migrations applied: 0\b/);
  assert.deepEqual([...await receipts(client)], ledger);
  assert.deepEqual([...await client`select conversation_id, actor_id, history_after_sequence from conversation_members
    order by conversation_id, actor_id`], boundaries);
  assert.deepEqual([...await snapshot()], before);
});
