# Cloud migrations and local R5 acceptance

Implementation and evidence dated 2026-11-15, on `remake@be4d237e` with the local
changes in this checkout. The development Skill, roadmap and delivery ledger were
read at `a752b2aa9a40c6ed8c464b0081de1d93bc69fd5b` (Skill version
`2026-11-15-audit-1`, product contract `2026-08-18-demo-v1`).

`npm run db:migrate` reads all seven journal entries with Drizzle ORM 0.45.4.
The historical timestamp for `0000` stays intact. The missing entries `0001` to
`0004` use increasing timestamps based on their first recoverable repository
revision `b7c4d54b`. `0005` uses the time of its introduction in `624b62bb`. Their
SQL stays byte-for-byte intact. The restored `0005` snapshot records its two
session columns. `0006` adds only the two graph indexes already declared in the
model. The model keeps the three indexes previously established by `0003`.

The command checks the Drizzle ledger's hash and timestamp for every recorded
entry, then checks the public table columns, types, nullability, enum labels,
and explicit index names and uniqueness against the recorded snapshot. It
recognizes the two observed forms of `0000` at `693f9025` and `072a3bc6`, which
differ in the nullability of `tool_executions.conversation_id`. A transaction
lock covers the checks, pending DDL and new ledger entries. The next run reports
zero applied migrations. A nonempty public schema without trusted receipts, an
unknown ledger, or an inconsistent schema stops before writing migration SQL or
ledger entries.

For an old database created by a manual SQL loop, preserve a backup and use a
disposable copy to reconcile the actual schema and provenance. The command
does not synthesize missing receipts or infer a baseline based on tables alone.
The schema check distinguishes the recorded migration layouts, with the scope
above. It is not a complete check of every constraint, function or data value.

Run the production command with the intended `DATABASE_URL` and the same server
environment used for deployment. Point the verification command at an explicit
disposable loopback PostgreSQL service that can create temporary databases:

```sh
MIGRATION_TEST_DATABASE_URL='postgres://fixture:...@127.0.0.1:5432/postgres' npm run db:test-migrations
npm run db:check
npm run typecheck
npm test -- --project server
npm run build:server
npm run start:server
```

| Layer | Local result |
| --- | --- |
| Native PostgreSQL 16.15, `db:test-migrations` | 6 passed, 0 failures or skips. New database uses 7 migrations and then 0. Both recorded `0000` variants upgrade, retain existing session data and stay idempotent. Old untracked SQL and mixed history are rejected without ledger writes. Parallel invocations apply only one journal. |
| PGlite, `npm test -- --project server` | 23 files, 244 tests passed. PGlite uses the checked-in Drizzle journal for fixture databases. |
| Static validation | TypeScript, scoped ESLint, `db:check` and `git diff --check` passed. Generating from a temporary copy of the repaired snapshots produced no new migration. |
| Compiled service, native PostgreSQL | `build:server` and `start:server` succeeded in an isolated copy. Loopback `/healthz` and `/readyz` both returned 200. A synthetic development sign-in and session listing returned 200 and showed the migrated user-agent and last-seen fields. |

The workflow now runs the same migration command against its PostgreSQL service,
executes the upgrade fixtures, and starts the compiled service before probing
liveness and PostgreSQL readiness. `db:seed` also passed on a freshly migrated
fixture in CI order. It is a demo setup step. On a populated fixture with only a
non-demo graph, the existing seed command failed because it still tried to write
actors to its fixed demo graph ID. The local evidence does not include a new
GitHub Actions run, a deployment, or reconciliation of an actual pre-existing
database.

## 0011: group history admission

Group members admitted by the new writers store an **exclusive** message
sequence boundary, captured inside the transaction holding the conversation
write lock. The group creator starts at `-1`; an accepted invitation stores
the highest existing sequence (including soft-deleted messages). A new
admission with no messages also stores `-1`. Readmission establishes a new
boundary, while replay of a terminal invitation does not change it. Only
group readers use the boundary; it is independent of last-read state. The
current writers keep allocated message rows (including soft deletions).
Any future hard-erasure or sequence compaction path must preserve a
monotonic sequence allocator before use with a durable admission boundary.
Generated messages can carry display times in the future, so those times
must not authorize history for a later invitee.

Migration `0011_group_admission_history` only adds a nullable integer, a range
check, and a receipt lookup index. The index uses a bounded 36-character
message ID prefix so oversized malformed historical JSON cannot prevent
migration; readers also compare the entire ID. No old message, invitation, receipt,
membership, or existing migration is rewritten. Legacy memberships keep
their inclusive admission-time rule; a correctly associated earlier durable
message receipt can deny a misleading future display timestamp. Absent
admission time remains fail closed. Legacy rows without a sequence boundary
or corroborating receipt have incomplete historical evidence: the migration
does not invent a cutoff or delete otherwise eligible old history.

Deployment order:

1. Back up the intended database using the normal deployment procedure.
2. Stop all older API and worker instances and prevent traffic during the
   schema/version switch. Do not mix old admission/visibility code with the
   new version or run writers that bypass the conversation lock.
3. Run `npm run db:migrate` with the intended database configuration. The
   receipt index is built in the migration transaction, so allow a maintenance
   window appropriate for the existing event table.
4. Start the new API and workers together after migration success. Repeating
   the migration should apply zero migrations. Earlier service versions do
   not enforce the new admission rule; a code-only rollback requires keeping
   traffic stopped until a compatible authorization version is available.

The same history predicate governs group message pages, quote target
projection/validation, portable live export, message and burst receipts,
and prompt/message-memory provenance. Existing direct conversation rules
and explicit invitation receipts are not replaced. The native test suite
creates its own disposable database and observes both orders of actual
PostgreSQL lock contention:

```sh
CHAT_BUDDY_GROUP_HISTORY_TEST_PG_URL='postgres://fixture:...@127.0.0.1:5432/postgres' \
  npx vitest run --project server --maxWorkers=1 server/api/group-history-admission.test.ts
```

This is a per-conversation admission fix, not a redesign of global delta
sync. Conversation write receipts use a clock stamp after acquiring the
lock, but `(occurred_at, id)` is still an event-time cursor, not a global
commit-order log. If an earlier-timestamped transaction in one conversation
or another event subsystem commits after a client has advanced past that
key, the existing global cursor can miss that event. That requires a
separate cursor/replay design; 0011 also does not purge messages that an old
client already cached under the incorrect history rule.

## 0012: commit-safe delta publication

The earlier late-commit failure above is addressed by an internal publication
queue, not by treating occurrence times or allocated PostgreSQL sequences as
commit order. Migration `0012_sync_publication` adds two internal tables.
Under a table lock it records every pre-existing event's original
`(occurred_at, id)` sort key and position, seeds a singleton high-water mark
and database epoch, then installs an insert trigger that queues every new
event atomically. No existing event or legacy per-account cursor is rewritten.
A dropped/disabled trigger, missing publication record, changed immutable sort
key, or invalid counter causes migration preflight to refuse schema drift.

A delta request first checks the indexed pending queue. If caught up, it
never acquires the global publication row lock. Otherwise a short transaction
locks only the internal singleton, publishes already committed rows in
bounded batches (1024 global oldest plus up to one caller-visible page and
one lookahead), and updates the high-water mark together with the positions.
Event writers merely insert pending rows and never wait for the publication
lock. A failed allocation rolls back both positions and counter. Delivery
order is monotonic publication order, not a claim to exact global commit
timestamps; the original occurrence time remains unchanged in the payload.

The response envelope, event IDs, upserts, tombstones and current visibility
checks are unchanged. Pre-0012 opaque time cursors still follow their exact
historical time/id boundary in the fixed migration cutover; **no automatic
legacy replay, cache clear, or old-data overwrite** is introduced. All
post-cutover publications remain eligible after that legacy boundary, even
if their event time was earlier. An empty page preserves the supplied cursor.
A nonempty page issues a versioned opaque cursor with the former event ID
and occurrence time fields plus an authenticated, encrypted publication
position. It is scoped to account, actor, graph and database epoch and does
not reveal global positions. For the same delivered position and account the token is deterministic.
Retries preserve the already-published authorized prefix; a previously
short page may include later publications if new events arrive.
A previously delivered anchor may be deleted or revoked without making the
client replay older events. All new rows still use current permissions.
Invalid tokens, cursor keys rotated with the session signing key, changed
identity/database, or a cursor ahead of a restored database require an
explicit restart (422), rather than silently skipping or clearing client data.
When restoring an older database snapshot or cloning a database to another environment, rotate the singleton's epoch
(`UPDATE world_event_publication_state SET epoch = gen_random_uuid() WHERE id = 1`)
while traffic is stopped, before accepting sync requests. This prevents
previously issued positions from being mistaken for newly reused positions
after a restored counter catches up. Do not rotate it during normal upgrades.

This deployment requires **primary database access and write permission**
for the internal publication tables, including enqueue INSERT for event
writers and SELECT/UPDATE for sync publishers. A formerly read-only sync
deployment/role must be changed before enabling the new API. Take the normal
backup, stop old API/worker instances and traffic, run the migration and
grant the needed privileges, then start all new instances together. Do not
mix old time-cursor readers with the new protocol. Index/table backfill takes
a maintenance window proportional to the event log. A repeated migration is
a no-op. On-demand publication is separate from the caller's cache commit,
never an account-level server read receipt.

The checked-in Web client already transports opaque strings unchanged.
The native integration suite also exercises the actual 0011-to-0012 cursor
transition and rollback/lock contention:

```sh
CHAT_BUDDY_SYNC_TEST_PG_URL='postgres://fixture:...@127.0.0.1:5432/postgres' \
  npx vitest run --project server --maxWorkers=1 server/api/sync-publication.test.ts
```

Earlier events already missed by a pre-0012 time cursor are not silently
replayed to older clients. To repair historical misses, a client may
**explicitly** start a complete event replay without its saved cursor,
reconciling immutable IDs before committing a new cursor; do not automatically
wipe caches or reinterpret old projection events. Native iOS projection
acceptance remains with the iOS client. This change does not redesign
visibility epochs for already-published events made newly visible by later
authorization changes, nor erase data incorrectly cached by older releases.
Current revoked permissions continue to be checked on every response.
