# Chat Buddy Web → iOS Migration

**Status:** Draft migration contract
**Web source:** `Chat_Buddy` (`remake` branch)
**Destination:** [Chat_Buddy_iOS](https://github.com/Luckycat133/Chat_Buddy_iOS)

The web application is in maintenance mode. Its remaining product work is to keep
user data exportable while the native iOS application becomes the primary version.

## Current export

In the web app, open **Settings → Data → Export**. The exported JSON currently uses:

```json
{
  "_meta": {
    "app": "Chat Buddy",
    "version": 2,
    "exportedAt": "ISO-8601 timestamp",
    "includesIndexedDB": true
  },
  "localStorage": {},
  "indexedDB": {}
}
```

The export intentionally excludes the session API key. Keep the JSON private: it
can contain conversations, personas, memories, images, and personal preferences.

## Canonical cross-platform model

The iOS importer should translate the web backup into versioned records rather than
depending on browser storage keys directly.

| Canonical record | Web source | iOS destination |
|---|---|---|
| `Persona` | built-in/custom agent and friend data | versioned persona resource |
| `Conversation` | chat metadata | conversation store |
| `Message` | chat/message records | message store |
| `Moment` | moments/social records | moments store |
| `ToolDefinition` | enabled agent/tool configuration | validated tool configuration |
| `UserPreferences` | `chat-buddy:*` settings | app preferences |
| `Memory` | `chat-buddy-memories` | memory store |
| `MediaReference` | `chat-buddy-images` | imported app media |

Every future export change must increment `_meta.version`. Importers must reject
unknown major versions without modifying existing user data.

**Hosted Contacts:** the cloud Friends screen is an account-scoped projection
of the existing actor directory, the caller's relationships and friend
requests, not a replacement for legacy local contacts or groups. Only an
accepted authoritative relationship means friendship. Local remarks, groups,
stars and simulated affinity remain local-only and are not copied into cloud
preferences. An authorized peer absent from the directory is shown unnamed,
without broadening actor visibility. Use the explicit account snapshot for
server-owned records and retain the existing local compatibility archive.
No new server schema, preference field or direct-chat creation protocol is
introduced.

**Hosted Moments:** current account-bound Moments and their interactions are
not a local compatibility-cache export. Use the account-and-browser backup
for the server snapshot. Historical cached cloud rows in the old local
Moments key are retained as historical bytes, but must not be treated as a
trusted current-account feed or imported to a different account as local
posts. The scoped hosted draft is in memory only.

**Local documents and file notes:** document metadata and derived index
continue to use the existing two IndexedDB keys. The old raw localStorage
document records remain in the compatibility archive; no internal
browser-local migration authority receipt is exported. An explicitly
restored main store is authoritative even when empty, so an older preserved
legacy key must not re-create deleted documents. A legacy-only import still
supports first migration if it explicitly includes documents and the
current document keys are absent; an index-only patch cannot reauthorize
cleared document text. Local
`[FILE]` chat messages are name/size notes, not portable file bytes. Do not
interpret them as server attachments or as evidence that document text was
sent to an AI model. Current document text is the basis for local search;
existing metadata-only legacy index text is only admitted for its owned
document.

**Local backgrounds and images:** Web retains the existing image rows and
local global/per-chat background configuration. A custom reference is admitted
only after its image transaction commits; an unresolved image ID is never a
network URL. The old migration hint is not proof that newly imported inline
bytes have already migrated, and an explicit replacement of the image store
invalidates cached bytes even for an unchanged ID. The independent version-one
background style export is deliberately not a media archive; use the full
Web v2 backup for actual image bytes. Time-based backgrounds are display-only
and do not overwrite the user's saved manual selection. These changes do not
alter the Web/iOS archive version or certify native import.

**Local custom task assistants:** the existing `chat-buddy-agents` store
retains its ID, creation time and raw legacy records. The Web catalog is
loaded independently of a page visit; local task topics for `custom-agent-`
IDs remain separate even when their assistant is missing. Preserve those
conversation identities in the iOS importer; do not deduplicate them as
social direct chats. An invalid or conflicting old assistant record remains
exportable without replacing a built-in or hosted actor. Deleting a local
assistant does not delete its existing conversations. No archive version,
actor identity, or native import claim is changed.

**Local long-term memories:** retain the existing
`chat-buddy-memories` / `memories` v1 store, record IDs, character IDs,
importance, timestamps and soft-forgotten state. A Web archive transports
facts, not the originating browser's device-local consent. Do not infer
new capture, injection or cross-character sharing approval from an
imported fact or a persona capability. The Web reader only learns from
future explicitly opted-in sends; a retry or historical restore never
re-extracts older messages. Native iOS import/runtime has not been verified.

**Local message history and bookmarks:** the browser transcript/search views
are projections of the currently hydrated local chat records, not a hosted
inbox or an additional data store. A bookmark uses the pair
`(chatId, messageId)`; an imported message ID alone is not globally unique.
The retained Web bookmark records remain under
`chat-buddy:message-bookmarks`, with the older `message-bookmarks` alias
admitted only when the canonical key is absent. A full export carries the
effective legacy shelf using the canonical key; import recognizes that one
historical alias and gives an explicit canonical value (including `[]`)
precedence. Raw old bookmark records remain portable and explicitly
removable even when their original message is recalled, missing, or
ambiguous; the Web panel does not display their stale copy as a current
message or navigate to a different chat. Clear-app-data owns both known keys.

The chat-header TXT/HTML/JSON download is a *transcript*, separate from the
full v1/v2 migration archive. It contains settled messages and recall
tombstones but not temporary stream, error or tool-status rows. TXT/HTML
describe attachments; transcript JSON retains settled message and generated
file fields. The Settings full Web archive retains the original storage
records, including legacy bookmark snapshots and runtime history as stored.
Use that full archive for native migration; a transcript is not an import
contract and does not certify native import. No archive version, database
schema, cloud scope or iOS wire format changes.

**Web restore semantics:** Web v2 continues to carry parsed localStorage values
and explicit database/store maps. An omitted store is not an instruction to
delete it; an explicitly empty store is. The current Web importer restores JSON
string encoding for its UI/AI language keys while retaining legacy raw string
keys. It compensates already committed browser stores on recoverable write
failure and reports incomplete compensation if necessary. Browser storage
across databases cannot be made crash-atomic by this document format; reload
promptly after a successful restore and keep other app tabs closed. This does
not change the iOS wire contract or certify native import behavior.

## Feature handoff

| Capability | Web | Required before web archive |
|---|---:|---:|
| Persona configuration | Available | Import or recreate on iOS |
| One-to-one chat | Available | Required |
| Group chat | Available | Required |
| Moments | Available | Optional for first archive gate |
| Proactive messages | Available | May be deferred |
| Tool calling | Available | Must use validated, confirmed actions |
| JSON export | Available (v2) | Keep supported |
| JSON import | Available (v1/v2) | iOS importer required |
| Internationalization | English/Chinese | Define iOS scope |
| API-key storage | Session storage | Keychain required on iOS |

## Archive gate

Archive this repository only after all of the following are true:

- [ ] iOS supports basic one-to-one chat
- [ ] iOS supports group chat
- [ ] iOS supports persona configuration
- [ ] a representative web v2 backup imports successfully on iOS
- [ ] malformed/unsupported backups fail without partial writes
- [ ] README points users to a tested iOS release
- [ ] a final web tag is published

Suggested final tag: `v0.5.x-web-final` (replaces historical `v0.3.3-web-final` draft note).

## Maintenance rules

- Accept critical security, data-loss, export/import, and compatibility fixes.
- Do not add new product features to the web version.
- Never inject provider API keys into a public browser build.
- Keep export fixtures free of real conversations, credentials, and copyrighted
  character assets.

## Web v2 private archive transfer (0.5.4)

The new cloud settings transfer pairs a Web v2 browser export with a live,
membership-filtered account snapshot. Both Web and iOS can import, preview
and re-export this archive without changing its bytes. Live user-visible
conversations and messages are read under a repeatable-read snapshot with
stable keyset pagination; the account and human actor IDs are kept separate.
Deleted content and hidden AI conversations are excluded. Imported cloud
author IDs must be actual members of their archived conversations.

A single account-owned archive is stored transactionally (4 MiB document cap).
An unchanged document is an idempotent no-op; an explicitly imported
replacement only replaces the saved archive. Attachments preserve validated
inline bytes and metadata; sources that are only references are shown as
placeholders, never fetched automatically. Existing Web v1/v2 browser
restore and old account export are independent operations. This does not
merge messages, identity, or membership into the active cloud timeline.
Legacy Web v2 files with only browser data can be saved as an unbound
document into the current account's private archive.

The old red CI for default `remake` head `cfb8441`
([45945673784](https://github.com/Luckycat133/Chat_Buddy/actions/runs/45945673784))
is historical: its ESLint failures were superseded by `e64ded61` and
[green `remake` CI](https://github.com/Luckycat133/Chat_Buddy/actions/runs/45965320415).
The maintained Web branch is `remake`; no remote `main` exists at the reviewed baseline.
The separate `legacy-old-version` branch is the older application, not an alternate
sync implementation. Preserve it as historical reference; do not merge it into
`remake` or delete it as part of a protocol refactor.

Browser IndexedDB uses distinct databases: local legacy restore preflights
every present store before clear, and each individual store write rolls
back atomically. A late runtime error can interrupt a multi-store local
restore; keep the original backup. Only the server-owned archive replacement
is covered by a single transaction.

Account uploads also have JSON structure/depth budgets, one in-flight
upload per account and four per server process, a bounded upload deadline,
and rate limits for large documents. A rejected upload leaves the previous
account archive unchanged.
The deadline applies to receiving the upload, not a commit receipt. Work
holds its admission permit through commit or rollback; transaction SQL and
lock waits are bounded. If the connection drops at commit, the result may be
unknown to the client: compare the saved archive SHA before retrying.

## Explicit private cloud merge (0.5.5)

1. Use the existing signed-in Web v2 import to store a same-account archive, then open that exact archive.
2. `POST /v1/account/backup/merge/preview` with `{}` returns the archive SHA-256, five-minute plan token, insert/skip/conflict counts and up to 50 archive IDs per conflict category. It does not mutate data.
3. Only after confirmation, post `{ "previewToken": "...", "confirm": true }` to `/v1/account/backup/merge/commit`. The transaction replans under the same write locks as live sends. Archive or relevant online changes return 409: reopen/preview again. Response includes affected conversations and their first appended sequence (`affectedConversationStarts`). Fetch the existing messages endpoint using that inclusive cursor; no feed, push, generation or normal send event is emitted.
4. Only an existing active direct chat you created with yourself and optionally same-graph active accountless characters is eligible. No shared chats, other authors, deleted rows, unknown conversations, restored members, browser device payloads or arbitrary structured actions. Existing IDs (including tombstones) are never overwritten. Missing messages use stable account/conversation-scoped IDs and remap their reply references to avoid cross-account ID collisions. Only supported text/image and PNG/JPEG attachment bytes or zero-byte reference placeholders are appended. Attachment IDs/content are compared per target conversation; new attachment IDs are scoped to that target. Original archive IDs and bytes remain untouched. Existing inline data is stored per message; this is logical ID deduplication, not a global blob store.
5. Archive limit 4 MiB, merge up to 100 conversations and 2,000 messages and 8 MiB of expanded data. Unavailable archived conversations are reported as conflicts, not re-created.

6. Successful nonempty commits consume persistent quota: up to 12 commits / 5,000 rows / 16 MiB per 24-hour account window and 50,000 rows / 128 MiB cumulative. Preview, no-ops and rolled-back writes consume nothing; replacing an archive does not reset account quotas.

## Reopen verified deleted private conversations (0.5.6)

The server recognizes retained conversations marked `deleted` only when they still have the original owner, private direct membership and complete original rows. Upload is allowed after deletion for this scope. Clients opt in with `?rebuild=1` on both preview and commit; cached clients without the flag keep exactly the old append-only responses. Opted-in responses include `restoredConversationIds` and `unsupportedConversationIds`, alongside the existing counts and affected-entry cursors. Clients can use the same current conversation list with `GET /v1/conversations?ids=<comma-separated UUIDs>` (at most 100) to reconcile restored IDs older than the default list window. Explicit confirmation reopens the original ID atomically with quota accounting. A successful reopen receipt includes a trusted database-clock `restoredAt` cutoff (not a deletion timestamp); a client may treat strictly older replays for only the receipt's restored IDs as stale, preserving equal and newer tombstones. All visible original messages, including eligible assistant and system replies and attachments, must match exactly; no archive-supplied identity, metadata, or reply target is applied. Individually deleted messages, cross-account/shared conversations, partial histories and physically deleted/unverifiable rows are not restored. No new deletion or retention policy is introduced. No notification or reply generation is emitted by recovery.


The retained-row proof runs before reopening and remains read-only. The same
locked preview/commit transaction still owns eligibility, quota and visibility;
moving proof code does not change v0.5.6 response fields or tombstone cutoffs.

Live history and the portable export expose a reply identifier only if its
target is an earlier, undeleted and visible message in the same conversation.
Reopening a retained private conversation proves this same projection: redacted
reply targets compare as null, while visible links must still match exactly.
The stored pointers and tombstoned parent messages are never rewritten or
revived by that proof.

Conversation-bound events in delta sync and recent activity no longer inherit
graph-wide visibility. Actual membership and admission gate ordinary history;
an explicitly addressed proposal or invitation receipt can reach its own
pending/declined invitee, including across graphs, but grants no pre-admission
message access. Hidden conversations and orphaned event identifiers are excluded.
The established invitation type `group_invitation_sent` remains readable by
the shared schema alongside `group_invited`; no event IDs or stored logs are
rewritten. A previously decided invitation keeps its original receipt, but a
pending invitation into an inactive conversation or withdrawn membership
cannot change that state.

## Commit-safe delta cursor compatibility

`GET /v1/sync` retains the existing paths, upsert/tombstone shapes and opaque
string cursor. Keep a separate cursor for each account/device and commit the
entire page before persisting its returned cursor. Do not parse, recreate or
sort the token; delivery order now follows internal publication order, while
`payload.occurredAt` remains the event's occurrence time. An event committing
late with an earlier occurrence time is still delivered. The same-account
retry preserves the authorized published prefix and returns the same token
for the same final position; an empty page preserves its incoming cursor.

A pre-0012 time cursor continues from its old historical boundary without
automatically replaying older records or clearing the client's cache. Only
an explicit request without a cursor starts a complete replay, suitable
for intentional reconciliation by immutable event IDs. An invalid or expired
new cursor returns 422; require explicit reconciliation before resetting
rather than blindly deleting cached data. Current permissions are applied to
every response, and the new cursor does not confer access to revoked history.
See [0012 deployment and limitations](docs/CLOUD_MIGRATIONS.md#0012-commit-safe-delta-publication).
The existing Web client already handles opaque cursors; native iOS cache
and projection acceptance is not implied by the cloud tests.

## Contact lifecycle compatibility

The Web/iOS contact API keeps the existing route paths and receipt fields.
A relationship belongs to the actual two actor IDs; its original graph ID
remains storage metadata, so either participant in a cross-graph friendship can
list and manage it. Explicitly addressed contact events reach both participants
through delta sync; older `{ sender, recipient }` request policies remain
readable only by those actors. An unrelated member of either graph cannot read
the request note. The existing account export includes both directions of
authorized relationships/requests without exposing private preference or block
owner records or changing actor-directory scope. `friend_request_ignored` is an existing worker receipt type
now accepted by the shared event schema.

New or retried friend requests deduplicate only live pending/accepted
friendships, not unrelated terminal request history. An expired decision returns
its retained `expired` receipt, not an accepted friendship. Concurrent manual
and character-worker decisions return the actual first committed outcome.
Re-friending a deleted relationship preserves its original ID and history. A
single-use contact invite is atomically consumed by one human, with stable
same-redeemer replay and conflict for another human; a different valid code
for an already accepted pair resolves the existing relationship.

Blocking is bilateral for new contact, but each actor controls only their own
block. Unblocking with another outstanding block leaves the relationship
`blocked`; once the last owner unblocks, state is `deleted`, not automatically
accepted. The ID-based decision route returns the true resulting state. If
using the actor-based route, refresh `GET /v1/relationships` after an unblock
receipt. Old direct history and prior write receipts remain readable; new
direct sends or admissions cannot bypass a current block. Outstanding friend
requests are retired on blocking/unfriending so delayed decisions cannot
silently re-establish contact.

Deployment prerequisite: migration `0009_social_relationship_ownership`
changes the preference primary key to (relationship ID, owner actor ID) and
adds private block-owner records. It neither overwrites a prior directional
preference nor rewrites relationships, events, or history. A matching current
legacy block event supplies its actual owner; where old data cannot prove the
owner, both actors' possible blocks are retained fail-closed (clearing only
one does not restore contact). A contradictory legacy pair with two relationship
rows must be reconciled separately rather than destructively merged.

Stop old server/worker writers, take and verify a database backup, then run
`npm run db:migrate` with the appropriate deployment configuration before
starting the new server/workers. Do not roll old and new writers against the
same migrated schema: the old single-column preference upsert and unlocked
social transitions are not compatible. The production migration command
verifies the recorded journal and schema and is a no-op when already current.

## First contact and proactive delivery consistency

The existing onboarding routes keep their receipt fields. First-contact
initialization serializes Mira selection within a graph and checks retained
private contact state before accepting a new relationship or writing the
welcome. A blocked/deleted/declined retained relationship cannot be bypassed
by bootstrap selecting another Mira. A completed welcome may be read and
replayed by its still-active owner without creating another message; a
withdrawn membership or inactive conversation cannot create/reopen it.
Concurrent advances merge facts from the committed onboarding snapshot under
the conversation write lock.

Proactive intent creation validates the actual accepted pair and the target's
directional direct/proactive consent. Intent and creation event commit
together; an existing dedupe key returns its prior receipt without new
contact. The creation event (including legacy empty-policy receipts) follows its actual intent participants, and the
due/inspector projections do not expose private context, dedupe keys or
worker lease fields. A participant may cancel either pending or claimed work.
Blocking/unfriending, explicit owner consent revocation and account deletion
retire outstanding work without erasing sent history. Quiet windows are
evaluated in the real local timezone across DST: an all-day/no-viable window
does not create a fabricated send time. The worker rechecks deadline,
quiet policy, accounts, accepted pair and current owner consent before its
message transaction, even when generation took place earlier.

Migration `0010_proactive_claim_lease` adds two nullable internal columns:
`claim_token` and `claim_expires_at`. Existing rows, timestamps, dedupe keys,
private context and statuses are retained. This lease is needed because the
old `claimed` state had neither an owner nor start/deadline evidence: a retry
could not distinguish a crashed worker from one still generating. The bounded
lease avoids holding database transactions or locks across model generation.
New claims have unique tokens and a 60-second lease (never beyond intent
expiry). A stale owner cannot commit or requeue a successor's work. A new
worker may recover an expired, fenced claim. Historic unleased `claimed`
rows with a matching committed delivery event reconcile as `sent`; unresolved
ones fail closed (or expire), including older message-only ambiguous
receipts, with **no automatic regeneration/re-send**.
A valid message, its event and `sent` status commit in one transaction.
A post-commit push is permission-gated (active account, accepted pair,
directional consent, quiet/deadline, notification/mute and granted device)
and bounded. A failed, timed-out or uncertain push/audit receipt never requeues
the message; it remains readable in chat. No real push can be retracted after
delivery, and this protocol deliberately does not promise exactly-once
transport across an external push-provider failure.

As with the previous schema change, stop old workers/server writers and
verify a backup before applying `npm run db:migrate`; do not mix older
unfenced workers with the new lease protocol. Applying the migration again is
a no-op. The ordinary server startup still does not automatically start this
worker or enable a model/push transport. Tick/claim/receipt tests use synthetic
model text and a stub push port; this is not production APNs, hosted scheduling
or iOS notification acceptance.

## Ordinary reply lifecycle (no new migration)

The currently used Web chat pipeline keeps the existing local send/forward
receipt contract and direct-chat busy refusal. Every dispatched user turn now
owns its own callback authority and persona snapshot; repeated dispatch of the
same accepted message does not start another ordinary provider request.
Group turns retain the legacy responder-selection behavior. A new turn may
supersede the old one for that responder; a stale stream, tool result, final
bubble, indicator or error cannot mutate the successor's state. Removing a
persona (or replacing its configuration), including possible delegated tool
recipients, changing membership, withdrawing
a source message/group, clearing/deleting a chat and destroying the engine
cancel affected work. Retry targets the original failing character, not a
newly randomized group responder. Streaming drafts are never persisted as
accepted history; a stopped or recovered unfinished tool card is marked as
an unconfirmed result, not successful external execution.

The raw authenticated Web completion proxy preserves its provider-response
shape, with cancellation on downstream close and a bounded UTF-8 response
reader shared by the server model gateway. The caller's deadline/abort
propagates through model fetch, body reading, retry backoff and ordinary
generation tool rounds; private provider credentials are not forwarded to
the browser in successful or error payloads.

The existing, separately callable server character-generation service now
requires a closed human burst and the actual active audience. Each eligible
character has isolated in-process turn ownership, current account/contact
and prompt-source checks before model/tool/follow-up requests, and the
existing locked atomic message, event and memory commit. Concurrent
invocations through the same process-local database handle do not run the
same character turn twice.
Cross-process/connection replay still relies on the durable message/event
idempotency receipts; older message-only reserved character receipts are
treated as ambiguous delivery and are not regenerated. Revocation and
intentional silence retire a turn in a bounded in-process registry. This
does **not** introduce durable attention decisions, a distributed provider
claim, persistent cancellation tombstones or a newly started queue/worker.
A process restart may require a fresh caller decision; it cannot infer a
durable silent/withdrawn decision from an absent message receipt. The
existing server startup and proactive transport switches are unchanged.
No DB migration or public API schema change is required in this round.

### Legacy voice markers and transient speech

The original local Web `[VOICE:Ns]` records contain a duration string, not microphone audio. Preserve the exact legacy record in Web v2 and the existing migration projection; iOS must not infer a recoverable audio attachment from the marker. Existing portable attachment bytes and contracts are unchanged. Read Aloud is a separate, explicit speech-provider request; synthesized Blob caches, playback state, and object URLs are ephemeral and are not added to archives. The Web read-only restored cloud page does not offer a new synthesis request.


### Local profile and avatar receipts

The existing `chat-buddy-user-profile` key retains the original record and unknown historical fields in the Web v1/v2 archive; no additional profile key or archive version is introduced. The local editor stages nickname, signature and avatar and patches only explicitly edited fields on confirmed storage success. Preset avatar paths and persisted inline image URLs remain readable; new uploads use bounded, decoded raster images and the existing JPEG outputs (quick resize up to 200 px, centered crop 256×256). Failed historical images use a display fallback without rewriting their raw record. A new chat bubble uses only a local or inline avatar; older remote references keep their original profile-display and archive compatibility without new chat-bubble fetches. The local sender identity remains `user-me`; local profile values are not the hosted actor/account profile.


### Browser-local friend grouping and remarks

The existing `chat-buddy-friend-data` localStorage record keeps its Web v1/v2 archive shape (`groups`, `friendMeta`, `interactions` and unknown historical fields). A missing `groups` field retains the legacy default groups; an explicit empty array remains empty. An orphaned or ambiguous assignment is displayed as ungrouped without rewriting the raw archive; malformed rows are not silently replaced. New assignments must reference an unambiguous existing group. Group deletion removes that group and unassigns only its current members in the same confirmed record write. Remarks are staged until the explicit Save remark action, not saved on blur. These browser-local labels, stars, and histories are not hosted relationship or actor data and are not synchronized as such.


### Browser-local sticker preferences

Keep the existing `chat-buddy-stickers` record (`favorites`, `recentlyUsed`, unknown retained fields), common pack/sticker IDs, literal legacy AI pack `ai` and `[STICKER:emoji]` chat marker. Reused recent rows retain their canonical identity; an old missing-ID row may be resolved only by a unique matching catalog emoji within its original pack. Explicit unknown IDs and ambiguous/malformed rows remain raw and exportable. Favorite and recent limits remain 50 and 20 selectable identities. Local sends update recents only after a confirmed local append/save-queue receipt, not on an unknown or rejected send. A subsequent preference write failure does not undo that queued chat message.


### Browser UI and portable presentation preferences

The portable preference format stays `chat-buddy.preferences` version 1 with the same six preference values, and the three original Web keys remain `chat-buddy-lang`, `chat-buddy-ai-lang`, and `chat-buddy-theme`. Known legacy plain locale strings are readable without rewriting them; a system UI language remains a device-resolved choice rather than being stored as an explicit language. Partial or malformed presentation values use display defaults without silently rewriting retained Web records. Explicit theme changes patch only their fields and preserve unknown local settings, including old background references. Portable preference import refreshes mounted language and appearance immediately; the existing full Web backup reload recommendation remains for other restored stores. No new account synchronization, archive shape or iOS contract is introduced.

### Local learning records and concept catalog

The historically tool-owned browser record `sensei_learner_profile` retains
its original ID fields, mastered/in-progress/difficulty arrays, quiz history,
preferences and unknown fields. Its explicitly exported Web v2 map entry is
`chat-buddy:sensei-learner-profile` (the existing prefix-compatible namespace).
The Web reader accepts an explicit old alias and restores the actual historical
key; a portable value supplied alongside that exact old alias takes precedence.
The separate legacy report `chat-buddy-sensei-progress` and local custom concept
catalog `chat-buddy-custom-kg-nodes` retain their original shapes and are not
merged with the learner record. Omitted records are not deletion instructions.
Reports project recorded states and scored attempts only; old malformed and
unknown records are retained, not silently reconstructed from chat history or
treated as model-memory consent. Custom concepts remain local and do not extend
the existing model-facing built-in graph. No new archive version, server schema,
cloud actor authority or native iOS import claim is introduced.
