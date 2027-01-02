# Development Guide

本文档帮助你快速搭建开发环境。

[English](#english) | [中文](#中文)

---

## English

### Prerequisites

- Node.js `^22.13.0` or `>=24.0.0`
- npm v7+

### Setup

```bash
git clone https://github.com/Luckycat133/Chat_Buddy.git
cd Chat_Buddy
npm install
cp .env.example .env
# Edit .env with your API key
npm run dev
```

### Native dependency troubleshooting (macOS Apple Silicon)

If `build/test/dev` fails with native-module errors (`rollup`, `lightningcss`, `@tailwindcss/oxide`, `esbuild`), run:

```bash
rm -rf node_modules/@rollup/rollup-darwin-arm64 \
       node_modules/lightningcss \
       node_modules/lightningcss-darwin-arm64 \
       node_modules/@tailwindcss/oxide \
       node_modules/@tailwindcss/oxide-darwin-arm64
npm install
```

### Environment Variables

```env
VITE_AI_API_URL=https://api.deepseek.com
VITE_AI_API_KEY=your_api_key
VITE_AI_MODEL=deepseek-chat
```

If you configure the provider inside the Settings panel instead of `.env`, the API key is kept only for the current browser session. Saved provider profiles keep the base URL and model, but do not persist the key.

### Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start dev server |
| `npm run build` | Production build |
| `npm run lint` | Run ESLint |
| `npm run test` | Run the Vitest suite once |
| `npm run test:watch` | Start Vitest in watch mode |
| `npm run test:coverage` | Run the same 60% coverage gate as CI and generate its coverage artifact |
| `npm run test:coverage:all` | Generate an observational whole-repository report without a threshold |
| `npm run test:e2e` | Run the Playwright end-to-end suite |
| `npm run stress` | Run the UI stress script |
| `npm run prompt:bench` | Run the prompt regression benchmark |

Coverage is intentionally layered: Vitest gates security, data-integrity, and
chat-domain logic, while Playwright + Axe gate rendered UI behavior. The
whole-repository command remains available to expose untested modules without
making the CI gate permanently red.

### Project Structure

| Directory | Purpose |
|-----------|---------|
| `src/core/` | Domain logic (no React) |
| `src/services/` | API and storage |
| `src/features/` | Feature modules |
| `src/components/` | Shared UI |

### Adding a Persona

1. Edit `src/data/personas.js`
2. Add avatar to `public/avatars/`

### Adding Translations

1. Add keys to `src/data/locales.js` (`en` / `zh` sections)
2. Use: `const { t } = useLanguage(); t('key')`

---

## 中文

### 前置要求

- Node.js `^22.13.0` 或 `>=24.0.0`
- npm v7+

### 配置

```bash
git clone https://github.com/Luckycat133/Chat_Buddy.git
cd Chat_Buddy
npm install
cp .env.example .env
# 编辑 .env 填入 API 密钥
npm run dev
```

### 原生依赖故障排查（macOS Apple Silicon）

若 `build/test/dev` 因原生模块报错（`rollup`、`lightningcss`、`@tailwindcss/oxide`、`esbuild`），执行：

```bash
rm -rf node_modules/@rollup/rollup-darwin-arm64 \
       node_modules/lightningcss \
       node_modules/lightningcss-darwin-arm64 \
       node_modules/@tailwindcss/oxide \
       node_modules/@tailwindcss/oxide-darwin-arm64
npm install
```

### 环境变量

```env
VITE_AI_API_URL=https://api.deepseek.com
VITE_AI_API_KEY=你的API密钥
VITE_AI_MODEL=deepseek-chat
```

如果你不是通过 `.env`，而是在设置面板中配置提供商，API 密钥只会保留在当前浏览器会话中。保存的服务方案只保存地址和模型，不会持久化密钥。

### 脚本

| 命令 | 说明 |
|------|------|
| `npm run dev` | 启动开发服务器 |
| `npm run build` | 生产构建 |
| `npm run lint` | 运行 ESLint |
| `npm run test` | 单次运行 Vitest 测试 |
| `npm run test:watch` | 以监听模式运行 Vitest |
| `npm run test:coverage` | 执行与 CI 相同的 60% 覆盖率检查，并生成覆盖率报告 |
| `npm run test:coverage:all` | 生成无门槛的全仓覆盖率观测报告 |
| `npm run test:e2e` | 运行 Playwright 端到端测试 |
| `npm run stress` | 运行 UI 压力脚本 |
| `npm run prompt:bench` | 运行 Prompt 回归基准 |

覆盖率采用分层策略：Vitest 对安全、数据完整性和聊天领域逻辑设置硬门禁，
Playwright + Axe 验收真实渲染后的 UI；全仓命令继续暴露未覆盖模块，但不制造必然失败的 CI。

### 目录结构

| 目录 | 用途 |
|------|------|
| `src/core/` | 领域逻辑（无 React） |
| `src/services/` | API 和存储 |
| `src/features/` | 功能模块 |
| `src/components/` | 共享 UI |

### 添加角色

1. 编辑 `src/data/personas.js`
2. 头像放入 `public/avatars/`

### 添加翻译

1. 在 `src/data/locales.js` 的 `en` / `zh` 分区添加 key
2. 使用：`const { t } = useLanguage(); t('key')`


## Mermaid and validation maintenance

The lazy `MermaidRenderer` uses Mermaid 12's global `htmlLabels: false` setting.
Its SVG sanitizer continues to reject `foreignObject`; valid labels are SVG text.
Error detection checks actual error paths/text after parsing, not the shared
`.error-icon` stylesheet present in valid diagrams.

`vite.config.js` redirects only Mermaid's `elkjs/lib/elk.bundled.js` import to
`mermaidElk.js`. It uses the official ELK API and an emitted same-origin worker,
with one serialized queue, a five-second layout deadline and five-second idle
retirement. Failure discards the worker before the next job. The JSON boundary
omits Mermaid's main-thread shape callbacks; painting still uses the original
nodes. The bundle warning limit stays at 700 kB. The layout engine is still
downloaded, and SVG measurement/painting costs remain.

Zod 4.6.7 replaces the vulnerable 3.x validator. `z.guid()` preserves existing
structural GUID inputs, including imported non-versioned IDs; record schemas now
supply their string key schema explicitly. API status codes and top-level error
envelopes remain stable. Diagnostic `details.issues` retain the validator's current
format rather than pretending to be Zod 3 internals. The KaTeX override reuses the
application's patched version, and typography's selector-parser override retains
the supported 6.x API. Review these overrides when upgrading their parent packages.

Validation commands: `npm ci`, `npm audit`, `npm run typecheck`, `npm run lint`,
`npm test`, and `npm run build`. Renderer regressions cover shared error styles,
real error SVGs and global SVG-label configuration. ELK regressions use its real
API with a controlled worker to cover JSON input, independent queued results,
success/idle retirement, errors, deadlines and recovery. A production-build Chrome
comparison additionally checks actual SVG labels, node coordinates, edge paths,
same-origin worker loading and idle termination. These checks do not certify live
provider behavior, hosted deployment or iOS acceptance.

### Conversation editor lifetime

Local and cloud composers share a synchronous draft editor, rather than
copying storage into a second input state on a delayed animation frame.
Draft changes are debounced during typing, flushed on conversation change,
editor unmount, a hidden document or page hide, and cleared only for the
revision that received an explicit successful receipt. Unconfirmed sends
retain the draft and ask the user to check before retrying. Emoji, mention and quote changes
use the same editor. A quote ID is resolved against the currently loaded
conversation; a missing or recalled target is not attached to a new message.

The existing `chat-buddy:message-drafts` map and each record's
`content`, `quotedMessageId` and `savedAt` fields remain readable.
Local conversation IDs keep their existing keys. Cloud keys are scoped by
configured backend, account, actor and conversation; only an identified
session can restore its own cloud drafts. Old unscoped cloud drafts cannot
be safely attributed to a particular account, so they remain in the local
map but are not automatically adopted. No schema or archive version changes.
Local storage remains best-effort browser data, not server-side draft sync.
These ownership keys control composer restoration; they do not purge
unrelated browser data from existing backups.

An in-flight cloud submit holds only its current tab's draft revision until
the receipt settles. Reopening the same unchanged draft cannot submit it a
second time while its receipt is pending. A late successful receipt clears
that same revision even after navigation; it does not clear newer typing,
another owner/backend, or independently replaced detached storage. The
ordinary server message API and its retry/receipt contract are unchanged.

Conversation-keyed windows discard old menus, quotes, modal state, and
cloud timeline state when the conversation or cloud owner changes. Local
and cloud timelines follow their tails while readers stay near the bottom;
incoming messages, streaming updates and delayed layout do not yank readers
out of history. Explicit focus targets suspend following and their highlight
expires independently of acknowledgement by the router.

### Cloud message submission and receipt ledger

The Web cloud conversation keeps authoritative message pages separate from
explicitly submitted local operations. A draft revision receives one opaque
client idempotency key; both a failed-bubble retry and re-submission of that
unchanged draft use the same key and immutable text and optional reply ID. Repeated pending
clicks share the same attempt. Editing the draft starts a new operation, not
a silent change to the existing key. The user can continue composing while
other sends are pending.

The ledger is scoped to the known backend, account, actor and conversation.
Only an admitted, live (not restored/read-only) view dispatches a send or a
retry. It never sends automatically on navigation, reconnect, account change,
refresh or mount. Unresolved operations may remain in the current tab across
navigation; another owner never sees or retries them. A settled local
receipt is not an indefinite cache of server history. The ledger and
operation keys are memory-only, not a durable outbox: closing or reloading
the whole tab loses that in-memory attempt identity. The existing draft
storage format is unchanged; do not assume exactly-once delivery across a
browser process restart or blindly resend an ambiguous old draft.

Message refresh reads the current server-authorized window. The exact
own sender/conversation/key and persisted message identity can reconcile a
lost response, resolve the matching draft (only if still unchanged) and
replace the local bubble with server fields. Conflicting sender/identity,
invalid receipts and permanent API rejections are not treated as success.
A page requested before a successful receipt cannot overwrite that receipt;
a newer authorized window can remove an absent receipt only if it actually
covers that receipt's sequence. Failed history reads hide the window and
local retry actions until an authorized read succeeds. Known messages are
ordered by the server sequence, not HTTP response order, and a single
operation keeps its bubble identity after receipt.

### Live cloud history windows (Web)

The existing `GET /v1/conversations/:conversationId/messages` without a
window retains its ascending, inclusive `cursor` and exact `{ items }`
envelope. In particular, existing clients and the restored/read-only viewer
do not opt into the new behavior. The optional Web window protocol is:

| Query | Selection (ordered ascending in the response) |
| --- | --- |
| `window=latest&limit=100` | Latest visible messages |
| `window=older&anchor=N&limit=100` | Latest visible messages strictly before sequence N |
| `window=newer&anchor=N&limit=100` | Earliest visible messages strictly after sequence N |
| `window=through&anchor=N&limit=100` | Latest visible messages through sequence N, inclusive; pins a reader's current window |

Every explicit window returns `{ items, page: { window, anchor?, hasOlder,
hasNewer } }`. Anchors are nonnegative PostgreSQL integer sequences;
`latest` has no anchor. `cursor` and window parameters cannot be combined.
The existing maximum limit of 200 remains in force. Page flags are based on
actual visible rows, not sequence arithmetic, and do not describe
pre-admission/deleted messages. The page, active membership, group admission
boundary, reply target redaction and both flags are read in one read-only
repeatable-read transaction. The existing conversation/sequence index serves
both forward and backward scans. There is no schema migration or change to
write authorization, authentication, or the cloud feature flag.

The live Web view keeps one bounded authoritative page (100 rows), with
explicit Earlier, Newer and Latest controls. It does not concatenate pages
admitted at different times, guess missing sequences, or cache old pages
after a switch. While following the tail it refreshes the latest window;
scrolling away pins the displayed upper boundary on the next read, so
incoming bursts cannot silently evict the messages being read. Each historical
refresh replaces that window, including edits, deletions and an emptied
window after group re-admission. A reader can always return to Latest.
The timeline preserves a visible bubble offset where a surviving anchor
exists; a changed page moves to its intended edge instead of reusing a
different page's numeric scroll position. A deliberate send from history
returns to Latest; outstanding operations are not inserted into older pages.

Only the current authorized live view polls (10-second interval while the
document is visible, with a refresh on return/focus), coalesces simultaneous
refreshes, and aborts/discards superseded reads. A 30-second read deadline
clears unverified data and releases even a stuck transport, so the next
foreground poll can recover. Actor metadata is refreshed
separately when needed or periodically rather than on every page read.
Authorization denial stops automatic polling and clears visible data;
transient read failures also hide the unverified window, and a subsequent
authorized read can recover. No background send/retry is scheduled. The
existing welcome-message read receipt is emitted only when its bubble is
rendered in a visible tab. This is bounded page polling, not a WebSocket or
global delta-sync consumer, and does not claim immediate revocation delivery
between reads.

Deploy the server first when possible. New Web code distinguishes the old
server's legacy envelope from a window response, retains its first-page
behavior with a clear update notice, and does not interpret the first page
as a latest window or silently advance an unsupported cursor. Old clients
may continue using their existing inclusive ascending contract.

### Cloud quoted messages (Web)

The optional `replyPreviews=1` query augments either a live message window
or an existing inclusive-cursor read. The server adds `replyPreviews`, an
array of distinct targets referenced by the **returned** visible messages,
not by the extra navigation sentinel. Each target contains only
`{ id, sequence, kind, preview }`: at most 160 Unicode characters of text,
or `null` for a nontext message. It never includes attachment content,
structured payloads, or additional actor-directory information. A reply
whose target is deleted, from another conversation, after the source, or
outside the caller's group admission has its existing `replyToMessageId`
redacted to null and supplies no preview.

The same opt-in can include exactly one `quoteId=<UUID>`, the existing
scoped draft's selected message. The response then also includes
`quoteTarget` with the same projection, or null. This is a read-only lookup
inside the **same active conversation and current admission**: unknown,
unrelated, deleted and pre-admission IDs are indistinguishable. Membership,
page, ordinary referenced previews, selected target and navigation flags
come from one repeatable-read snapshot. Calls without `replyPreviews=1`
retain their original item and envelope shape; unsupported or ambiguous
quote query values are rejected.

A live user can quote an accepted authoritative bubble. The composer keeps
the ID in its existing backend/account/actor/conversation-scoped draft;
preview text is never persisted or retained from another page's authorization.
Typing does not rerender the entire timeline: the route shares the draft
session but subscribes only to its quote identity. Explicit navigation and
the next foreground refresh verify the selected quote independently of the
current page, and a late result for another selection cannot replace it.
When a preview is unavailable, the composer shows that state rather than a
raw UUID. It does not silently remove an intended quote from a POST; the user
may explicitly remove it, or send/retry the unchanged valid ID and let the
existing write-side rules check visibility. An invalid legacy/local-only ID
cannot be submitted until removed.

The existing POST contract already accepts `replyToMessageId`; the Web
submission ledger now includes it in the frozen request for an operation.
Editing only the quote starts a new revision/key, and a late receipt or
explicit retry of the older operation cannot erase the newer draft.
An exact persisted own-key/text/visible-quote match can reconcile a lost
response. If a previously selected target is now redacted and is not
otherwise visible in that same read, the durable own-key/text receipt
confirms the send, not the original quote's continued visibility. Its
server-redacted state wins over the local overlay; no hidden ID is recovered
and no automatic retry is performed. A different visible reference (or a
missing link while the intended target is visibly present) conflicts.
The server's legacy idempotency-key replay and write authorization are
unchanged; in particular, a confirmed old operation can be replayed even
after its target is removed, while a new reply must still be authorized.

A present-page preview can focus the original bubble without a read. An
off-page live quote can request a fresh `through` window using the sequence
from the current authorized reply projection. The client verifies the
returned target's exact ID and sequence before focusing it; if the target
has since disappeared, it shows an unavailable notice and only the
freshly authorized page. No arbitrary raw ID is treated as a navigation
anchor. Restored views can display previews and focus an original on their
present page, but never open a live cross-page jump, select a sending quote,
or dispatch a send. Old deployments that ignore the additive query still
support present-page quotes and the existing POST, but out-of-page previews
and jumps are unavailable instead of being rendered as raw UUIDs. Deploy the
server first for full functionality. The current bounded-page polling and
current-tab receipt limitations above remain unchanged; no migration, new
write route, authentication change, or durable outbox is introduced.

### Hosted Contacts and local compatibility

When cloud mode is selected, the existing Friends route reads the current
account's actor directory, relationships and friend requests from the three
existing endpoints. It does not read or rewrite legacy
`chat-buddy-friend-data`, synthesize friends from local personas, display a
local private remark/affinity as hosted information, or bootstrap a demo
account from a contacts read. The local mode and its existing chat creation
and group editing remain available when the cloud flag is off; local list
sorting no longer mutates the shared persona array.

Only an authoritative accepted relationship is shown as an accepted friend;
public directory membership, a pending request, or a terminal request from
history alone is not friendship. An authorized relationship or request may
refer to a peer absent from the current directory. The UI retains that
record with an explicitly unnamed identity suffix, not an expanded actor
lookup or a fabricated profile. Contradictory retained relationships are
not writable, and a server response at its 200-record limit does not prove
the absence of older relationships or requests.

The account/backend-scoped in-memory directory, request view and pending
operations are discarded on explicit session/account replacement, including
replacement of the same identity. Reads and writes have bounded lifetimes;
late responses cannot repopulate another account. A request, decision or
relationship change uses only an existing authorized endpoint and current
record, waits for the actual receipt and then reconciles the three lists.
A crossed/deduplicated request, expired decision or remaining independent
block is shown using the returned state rather than the attempted action.
An unconfirmed response withdraws the stale view and requires a fresh read
before the next action; no mutation is automatically retried.

The hosted contact screen does not expose the old local group, star, remark,
or direct-chat creation controls. There is no claim to read current
relationship preferences or block ownership, and the current conversation
catalog does not offer a peer-addressed get-or-create direct chat operation.
Use the Chats list for existing conversations. The existing relationship
decision endpoint can remove a friendship, block it, or release only one's
own possible block with explicit confirmation; the other party's block can
remain. No server endpoint, response field, migration or visibility policy
is added by this Web repair.

### Hosted Moments feed and local compatibility

The Moments provider keeps the hosted feed, cursor, pending operations and
text draft in memory for one current account, actor and configured backend.
An explicit account/session replacement (including sign-out and a replacement
of the same identity) invalidates the old read/write lifetime; delayed
responses cannot reappear in a new feed or clear its draft. Unauthenticated
Moments reads do not bootstrap a demo account. A new page is requested only
once while pending, uses the existing cursor, and retains the server's order
and distinct rows. Explicit refresh revalidates the first page, and a denied
request withdraws stale content rather than keeping an editable cache.

The legacy `chat-buddy-moments` data is not used, cleared or updated by hosted
Moments. Older hosted rows mistakenly persisted there have no trusted owner;
legacy mode hides those rows without deleting the original data. Hosted
account archives come from the explicit account-and-browser export / live
server snapshot. Local-only AI/holiday posting and simulated comments and
reactions run only in legacy mode. Hosted AI events, including any observed
Moment and later memory projection, still belong to the server runtime; the
browser does not manufacture them.

The hosted composer sends the exact entered text (trimmed) and supports three
existing server audience classes: this social graph, accepted friends, and
only me (an empty restricted allowlist). Selected-friend/hide-from controls
without a hosted picker, images and location must not silently become public
text. This Web path has no hosted media upload; media references received
from the server are shown as unavailable rather than fetched incorrectly.
The draft is scoped in memory and cleared only after a valid post receipt.
A failed/unconfirmed post leaves the text available for editing; refresh the
feed before an explicit retry. There is no automatic posting retry or new
post-idempotency protocol for an ambiguous server response.

Likes/reactions and comments use bounded optimistic operations, with one
current mutation per post and a unique client interaction key. Matching
rapid reactions coalesce; other overlapping operations are declined. A
failed operation rolls back only its own post; ambiguous interaction retries
after refresh retain the original key. The feed reports aggregate counts,
while comment text and reaction identities describe only the viewer's own
rows (the endpoint does not return all comment bodies). A reply uses a
confirmed comment/reply parent from the same post. The existing API adds
reactions but cannot remove them, delete a comment, or perform a hosted
repost/forward, so these controls must not claim a local-only success.
Deleting an own post waits for the existing server DELETE receipt.

The server keeps the existing UUID cursor and schemas. The pagination
boundary uses native PostgreSQL timestamp precision, including multiple
visible rows inside one millisecond, with continuation still possible from a
retained same-graph row. Concurrent deletes serialize to one tombstone and
one event; the second reports the existing not-found outcome. A final
interaction insert cannot proceed after the moment is deleted, and a supplied
reply parent must be a comment/reply on that moment. These changes do not
broaden an audience policy or add a public feed. Native PG regression and
real Chromium acceptance use only synthetic accounts; they do not certify a
hosted service deployment or the iOS app.

### Local documents, file intake and chat notes

The Settings knowledge base and the local chat file picker use the same
bounded text/code intake. The existing 5 MiB file limit applies before
reading. The entire accepted byte snapshot is checked for NUL bytes and
valid UTF-8; JSON is parsed in full, including for absent browser MIME.
Supported JSX/TSX remain text formats. Invalid or unreadable inputs do not
write a document or derived index. Historical larger or malformed raw
records are preserved in storage and backups rather than silently
truncated or deleted.

Document metadata and index keep the existing `chat-buddy-documents` and
`chat-buddy-rag-index` records in the main IndexedDB store. Reads settle only
on completion of one readonly transaction; edit receipts settle only when
both writes commit. A failed read is not an empty knowledge base. Normal
document writes/migration share the existing cross-tab maintenance lock,
so two document transactions can serialize in IndexedDB but do not race an
exclusive backup restore/clear where Web Locks are available. Browsers without
Web Locks retain the same-tab guard and native IDB transaction atomicity;
no cross-tab restore exclusion is claimed there. The view withdraws stale search results on
storage notifications and refreshes after cross-tab changes or focus.

The search view is derived from uniquely identified current documents.
Current stored text outranks inconsistent old chunks; an orphan index cannot
create a document. Valid owned metadata-only legacy index text remains
available for local search, while conflicting/malformed records are not
retrieved. Long unbroken sentences, CJK and paragraph boundaries obey the
chunk-size bound. Derived repairs in the view do not overwrite original
historical bytes. The RAG preference and local search are retained;
this Web upload path does not automatically attach document text to an AI
prompt or send it to a hosted service.

Legacy migration copies only when both document keys are absent and the
main document authority has not already been established. Internal
browser-local authority metadata is outside the exported Web v1/v2 format.
An explicitly replaced main store (including an empty one) sets this receipt
within the existing restore compensation boundary, preventing preserved but
stale localStorage keys from resurrecting documents at reload. An explicit
legacy-only restore can initiate the old first-migration path when the
document keys are absent, but a derived index-only import cannot reopen
cleared document authority. Unknown or malformed old data is not silently
overwritten. The original legacy document and index keys remain available
to the compatibility export.

A local chat file upload first saves the document in this browser, then
attempts to queue an ordinary chat metadata note. The existing `[FILE]`
message is a name/size reference, not a byte-bearing attachment. A busy
chat permits an explicit note-only retry against the same still-present
document, without saving a second copy. An unconfirmed note cannot be
blindly resent. Closing the uploader or switching conversations before the
note is queued fences the late callback; a document already committed
remains in the local knowledge base. None of these receipts claims remote
delivery or native iOS document import.

### Browser-local backgrounds and image receipts

Custom backgrounds still use the existing `chat-buddy-images` IndexedDB
store and the global/per-chat configuration keys. The 10 MiB input limit,
1920×1080 JPEG canvas bound and existing quality are unchanged. Upload and
migration publish a reference only after the image transaction commits and
the selected configuration is actually stored. A failed config write or a
superseded upload compensates only the newly generated, unreferenced image;
old or shared rows are never garbage-collected. A failed compensation retains
that row rather than claiming deletion. The source document backup is unchanged.

Image reads and deletes settle on transaction completion, and blocked/closed
connections may be reopened. An unresolved local image ID is not a URL. A
missing or unreadable row leaves a transparent layer and an explicit retry
state, including when stored image bytes fail browser decoding. Restoring an image store with the same ID but different bytes, clearing
it, or changing configuration in another tab invalidates old rendered bytes.
Background image/config work shares the existing backup-maintenance lock;
short config edits serialize separately so a newer selection need not wait
for an old image write. A delayed file selection rechecks the original
manual type/value under that lock even if the other tab’s notification
has not yet arrived. In browsers without Web Locks this only guarantees
the same-tab guard and individual IndexedDB transaction atomicity.

The old `chat-buddy:bg-idb-migrated` value is only a historical hint: an
explicitly restored inline image can still migrate. A clear removes the two
known unprefixed legacy background settings as well as app-owned keys,
without touching unrelated browser keys. If either old key cannot be removed,
the clear is reported incomplete and its fallback is suppressed if possible.
The original configured background and its per-chat override are retained;
time-of-day selection is a derived view (including known preset IDs), not
an interval that rewrites the saved manual configuration.

The separate version-one **Export Config** feature exports visual settings,
never custom image IDs or bytes. Importing that custom style requires an
already selected custom image in this browser; the style-only JSON input is bounded to 64 KiB. Missing image data is not a
successful new background. A complete Web v2 backup is the existing way to
transfer the actual image rows, and remains compatible with historical
inline and referenced configurations. No schema or archive version changes.

### Local custom task assistants and independent topics

The browser-local task assistant catalog still uses the existing
`chat-buddy-agents` / `custom-agents` IndexedDB store and its original row
shape. It is not the hosted actor directory. Read/write/delete receipts wait
for native transaction completion; creates use fresh insert-only IDs, and
edits/deletes compare the editor's original structured-cloned record in the
same transaction, including a restored row with an unchanged timestamp.
Only editor fields are patched; existing ID, creation time, old avatar and
unknown record fields remain. A stale editor cannot overwrite or re-create a
removed assistant. No new tool authority is inferred from an absent setting.

The global chat provider reads the committed local catalog before engine
startup, regardless of entry route. The same published persona snapshot is
used by list, workspace and engine; visiting the Moments share sheet does
not start a second engine. Reconciliation preserves unchanged persona object
identities, while edit/delete/restore retires affected turns, late callbacks
and schedules. A catalog read error is not a valid empty result. Malformed
or duplicate/immutable-ID-conflicting imported rows stay in raw backups but
cannot replace the live built-in catalog. An unavailable assistant's previous
conversations remain viewable through a retained-topics link in the assistant
catalog, even when the hosted Chats landing screen is active. Local custom assistant IDs are recognized as
task topics even when their catalog record is absent; an incomplete catalog
cannot authorize merging unknown peers' separate histories. This prevents
future incorrect consolidation, not reconstruction of topics merged by an
older build. Switching workspaces cannot retain another assistant's topic.

Local assistant mutation cooperates with the browser backup-maintenance
lock. An explicitly replaced or cleared assistant store invalidates the
current runtime catalog, including same-ID replacements. Same-origin
notifications carry only the affected identifier; without Web Locks the
same-tab guard and per-IDB-transaction atomicity remain, and focus refresh
provides best-effort recovery without cross-tab exclusion. The Web v1/v2
archive format and hosted runtime remain unchanged.

### Browser-local long-term memory and user consent

Local long-term memory is not a hosted account feature or a new database.
The existing `chat-buddy-memories` / `memories` IndexedDB v1 row shape,
character indexes, historical IDs and forgotten records remain compatible
with Web v1/v2 backups. The former capture path called a missing
normalization helper; a normal new fact can now actually be committed.
A native transaction, not a request success, is the write/read receipt.
Selection/deduplication and insert execute in one read/write transaction;
recall selection and timestamp update also share one transaction. Unknown
or malformed records remain raw and exportable rather than becoming prompt
text. A read failure is not an empty library. Forgetting an individual
record checks its current identity/content, and clearing one character
does not mutate another's rows.

**No automatic activation.** Settings → Character Memory shows a separate
device-local, per-character opt-in (off by default), even for a persona
whose configuration declares a capability. Existing records remain
inspectable/forgettable with capture off, including retained records from
a removed local character. Opt-in applies only to future newly accepted
local user messages. A retry, old history, a question asking for a memory,
or a non-opted-in participant does not authorize another extraction.
Turning it off stops new learning and use without physically deleting old
records. If enabled, new messages can be sent to the configured AI model
for optional fact extraction, and a bounded selection of that character's
already-remembered facts can accompany later reply requests. Group capture
resolves only the latest shared user message (not another character's
private library), once for the opted-in participants; each store receipt
is per character. The existing cross-character memory-request capability
requires the requester's prior capability plus both characters' current
opt-in and the target's separate sharing choice, off by default.

An explicit forget, clear or memory-store restore rotates the local
admission epoch and cutoff before the destructive operation. Native writes
cooperate with the existing Web Locks backup-maintenance guard and recheck
the epoch in their transaction, including request success. A successful
explicit consent change takes the existing exclusive maintenance guard; it
reports busy instead of racing a short outstanding native mutation. An old optional model response cannot
refill a forgotten scope even if its tab has not yet received the change
notification. Same-origin notifications contain only character identity
and invalidation status, never fact text. Without Web Locks, the browser
retains same-tab exclusion, native IDB transaction atomicity and
best-effort same-origin notifications; it does not claim cross-tab
maintenance exclusion. The epoch is also checked at the next model request,
when a memory tool result would enter another request, and at streamed or
late-typing publication. An already submitted model request cannot be
retroactively unsent. Existing explicit device choices are preserved on
unchanged roles in a successful replacement; changed/replaced or deleted
local personas do not inherit another role's opt-in. If an attempted
destructive update or its compensation fails after a consent has been
withdrawn, it remains conservatively withdrawn rather than automatically
re-granting the former permission. Device-local consent is intentionally excluded from
portable exports and ignored if present in a supplied archive; imported
facts do not implicitly activate capture. Clear app data also removes that
device's authorization. Neither hosted services nor archive version changes.

### Local Web v1/v2 backup maintenance

The Settings **Export Data** download and cloud account-and-browser export
both require every local IndexedDB store to be read successfully. A successful
`getAll` request alone is not enough: the owning read transaction must commit,
and every maintenance database connection is closed on success or failure.
The optional partial snapshot helper omits unreadable stores, never represents
a failed read as an empty deletion instruction. The full Web v2 wire shape and
version are unchanged.

A local import validates the document, including explicit empty stores, and
opens all named destinations before writing. Missing stores are not cleared;
an invalid or unavailable explicit store is rejected. For each named store,
restore captures the exact preceding records inside the same IndexedDB
read/write transaction that replaces them. Local storage raw bytes and
committed stores are compensated in reverse order if a later write fails. The
in-memory rollback budget is a conservative size estimate of 100 MiB and at
most 100,000 records per store. A previous state that cannot be safely
snapshotted is not replaced. Existing Web v1/v2 JSON-backed UI and AI language
preferences are re-encoded as JSON strings for their actual readers; other
legacy raw string keys keep their established representation.

Five separate databases and localStorage do not provide a shared durable
transaction. This is runtime compensation, not crash-atomic recovery. It
checks the imported state before compensating a committed store/key and never
clobbers a later independent edit. When any compensation cannot be completed,
the Settings screen explicitly reports **incomplete rollback**; review or
export current data before retrying. As before, changing an imported endpoint
clears the current tab's provider-key fallback before the local writes, even
if a later write fails. Session and cloud account data are not part of this
local migration. Keep other tabs closed, avoid edits during restore and reload
promptly on success so stale in-memory app state does not write old data back.

Local import/export/clear operations reject overlapping requests in the same
tab and, on browsers with Web Locks, cooperating same-origin tabs. Ordinary
app writers do not acquire this maintenance lock. Privacy clear/log out retain
their best-effort deletion semantics: independently available data is cleared
and failures are reported, not rolled back.

`e2e/local-backup.spec.js` exercises the real Settings file picker, download,
reload and native Chromium IndexedDB/localStorage, including transaction abort
after request success, real localStorage quota, callback completion, failed
compensation, overlapping maintenance, explicit empty versus omitted stores,
and exact language/record round-trips. The prior cloud/private archive
acceptances remain separate. These are isolated browser fixtures, not
production backups or device migration certification.

### Restored history and embedded attachments (Web)

A restored link is an explicitly read-only route. The absence of
`restoredFrom` enters the live chat; an existing but malformed, duplicate,
negative, or out-of-range cursor produces an invalid-link screen without
mounting the composer or issuing a history read. Sequence zero is legal old
history. A reopened private conversation is read from zero because the
complete retained thread is visible again; an append-only merge still uses
the first affected sequence returned by the server. The existing
positive-only `affectedConversationStarts` receipt is unchanged for older
clients. Reopening sequence zero requires the same exact server-retained
authors, messages, reply chains, attachments and complete proof as higher
sequences; it does not insert or rewrite the retained message rows.

Each restored page reads the existing inclusive cursor with a limit of 101,
renders at most 100 visible messages, and offers Next only if the authorized
lookahead row actually exists. The lookahead and any quote preview referenced
only by it are not rendered. The next inclusive cursor is the last displayed
sequence plus one, so sparse histories do not duplicate or skip messages. A
page switch replaces the view and starts at its beginning, not the live
tail. The reader keeps its visible anchor during scrolling and late image
layout rather than automatically following the end. There is no polling,
draft restoration, sending or automatic live navigation from this route.

Backup inspection and live/restored cloud message bubbles share the same
read-only media projection. Only bounded embedded PNG/JPEG data URIs may
be decoded by the browser; unknown/missing references, other file types,
bad byte counts and actual decoder failures display a labeled attachment
placeholder. Older inline image data remains readable without showing its
raw encoded bytes. Images remain lazy and decode when the reader reaches
them; do not force every attachment on a long page to load eagerly. Nothing
about viewing or a decoder error changes the stored backup or its re-export
bytes. Remote attachment references never trigger a remote image request.

The CI Chromium acceptance uses production Vite preview explicitly on
loopback, the locked Playwright browser, and no external font/provider
traffic. The archive scenarios check actual in-viewport position and
`naturalWidth` in Chromium, lazy decoding after reader scroll, decoder
failure placeholders, exact-100 versus 101-row pagination, browser back,
invalid restored links, retained sequence-zero history, and original backup
bytes. A19 uses two distinct synthetic humans that accept a real invite and
share a normal direct conversation, a real message event as the durable
intent source, rejected self/unadmitted contact, dedupe and revocation. Its
browser test verifies the recipient's ordinary chat and reply; the related
PostgreSQL worker regression invokes the actual worker with recording-only
generator/push ports and checks message commit before push, exact identity,
expiry and revoked contact. This does not enable production generation or
claim real push delivery.

### Local message search, bookmarks and transcript export

The background migration stage needs a mutation permit only when actual inline
background bytes require migration (the old hint alone is not work or
authority). Optional local memory decay returns before opening the database
when there is no explicit valid device consent. With consent, a native
indexed read-only pass identifies actually due scopes; only a coordinated,
epoch-checked read/write transaction can soft-forget them. Thus fresh local
memories and no-op migration do not compete for the exclusive backup permit.
Real destructive imports/clears and genuinely active mutations still refuse
a conflict immediately, without queued or automatic retry. The ordinary
Chromium import fixtures check that the native maintenance lock has no held
or pending requests before submitting the single operation; explicit shared
and exclusive lock-contention tests bypass that readiness check and retain
the original busy assertion and explicit retry after release.

The existing chat-header search, Settings global search and Ctrl/Cmd+K
use the same local history text projection. It searches only hydrated
browser-local chats, not hosted conversations. Trimmed keywords select
settled, non-recalled messages by their exact conversation/message pair.
The media filters can browse without keywords; image/sticker payloads and
generated file bytes are never inserted into search previews. Generated
file names and visible descriptions are searchable. The list is capped at
50 recent matches, shows bounded excerpts near the keyword, and never offers
an old result while the next debounced query is pending. Selection owns its
navigation; cancelling a search must not replace a selected other-chat route.

The bookmark shelf preserves its existing localStorage representation. New
actual browser edits serialize against cooperating tabs via the Web Locks
bookmark lock and share the existing backup-maintenance permit; failed reads
or writes are not empty shelves or successful edits. Without Web Locks only
the same-tab queue is guaranteed. The separate saved copy remains in the
legacy migration archive until the user removes it, but the shelf resolves a
unique source against the loaded local history (one indexed pass per referenced
conversation, not a fresh scan per saved bookmark) before displaying a preview or
offering "View Message". Missing or recalled sources remain removable and
are not silently retargeted. Storage/focus and direct mutation notifications
refresh an open shelf; this is not live cross-tab synchronization of the
entire local chat engine. As for other Web restore operations, close other
tabs and reload to use restored chat records.

Chat-header TXT/HTML/JSON downloads use the same settled-message set and the
current local display name. A recalled row becomes a bodyless tombstone, and
transient stream/error/tool status rows are not transcript entries. Human
readable formats use descriptions rather than attachment bytes; transcript
JSON retains complete settled message fields. The UI identifies this as a
transcript and points to Settings for the original Web v2 storage archive.
An export begins directly on the user's action, not a delayed timeout that
can outlive a closed dialog. The default and cloud-flag Chromium CI runs
exercise local synthetic route/focus, attachment browsing, concurrent native
Web Lock bookmark commands, downloaded contents, and historical backup
alias/clear round trips; they do not access real hosted data or certify
native iOS import.

### Cloud landing conversation catalog (Web)

The production `/chats` cloud route uses the scoped conversation catalog
hook. An explicitly requested `GET /v1/conversations?catalog=1&limit=100`
returns a recent-activity page:

- `items`: active, non-hidden memberships, sorted by visible activity
  descending with a deterministic conversation-ID tie-breaker. The latest
  message is selected by sequence under the existing group-admission
  visibility predicate. Deleted or pre-admission messages never contribute
  to the preview, activity order or continuation.
- `catalog.nextCursor`: opaque continuation, or `null`. Pass it as
  `cursor` alongside `catalog=1`. The key retains PostgreSQL microsecond
  precision. Page size is bounded to 200 (Web requests 100); the Web keeps
  one authoritative page and a stack of *cursor values*, not previous page
  contents. An activity update can move a conversation between pages;
  returning to Recent chats reads the new ordering, not a stale cache.
- `catalog.firstContact`: the authorized direct onboarding contact owned
  by the caller, outside the ordinary page limit and excluded from
  `items`. Its `welcomeUnread` is the existing welcome-message marker
  only, **not** a count of unread normal messages.
- `catalog.onboarding`: `active`, genuinely `missing`, or
  `unavailable` (including a retained deleted or withdrawn first contact).

The latest text preview and ordinary title are bounded to 160 and 120
Unicode characters respectively. Images and structured attachments carry
only their message kind/status/sequence/date in this projection, never an
inline data URL or attachment payload. Internal `onboarding:` snapshots
are not display titles. Membership, first contact, its welcome marker,
visible previews and continuation are evaluated in one read-only
repeatable-read transaction. The cursor is a selection boundary, not
authorization. There is no schema migration or new normal-message read
or write endpoint.

Existing clients without `catalog=1` retain their original newest-by-
creation `{ items }` shape, limit and targeted `ids` lookup. For the
reserved legacy `onboarding:` marker only, the direct conversation's
creator still receives the original string (compatibility with old owner
clients); a non-creator member or a non-direct conversation now receives
`publicName: null` instead of another owner's serialized onboarding
facts. Ordinary titles and legacy membership selection are unchanged.

The Web catalog is scoped to backend + account + actor; changing that
scope immediately replaces the rendered view and discards old navigation
cursors. Revalidation coalesces concurrent reads, aborts superseded
requests and hides a failed/revoked page. The new catalog polls every
15 seconds only while visible, and refreshes on return/focus; a stuck
read is bounded by a 30-second deadline. It does not accumulate stale
membership pages or create a background message-send or read-receipt
queue.

First-contact bootstrap is deliberately separate from list reads. The
initial foreground catalog may make one implicit existing bootstrap POST
only when the new server reports a genuinely missing contact (at most one
attempt per owner/backend in this tab, without persisted credentials or
contact content). A slow, refused or ambiguous bootstrap does not block
other already-authorized chats; a subsequent read-only catalog response,
not the POST receipt, determines which first contact is displayed. Ordinary
polls do not retry a write. A failed attempt can be explicitly retried
after the user chooses to; an unavailable historical contact is not
recreated by refreshing. Authorization denial aborts outstanding
initialization and clears the view.

Deploy the server first when possible. A legacy server ignores the
opt-in query and returns the old list. Web identifies that fallback,
preserves compatible display with an update notice, and uses the old
one-time-per-mount bootstrap to identify the contact. Its receipt is
rechecked against an active visible membership (using the existing
targeted lookup if it fell outside the old cap). The legacy fallback
does not claim recent-activity paging, automatically poll or repeatedly
POST. Normal feature flags, local chats, authentication and the server's
existing onboarding write invariants remain unchanged.

### Read Aloud and legacy voice regression

`src/services/speechPlayback.js` owns one active media lease across the visible controls and older hook. Exact effective requests are bounded by the existing UI excerpt limit and cached as Blobs (at most 50 entries / 32 MiB); media URLs are per playback and revoked. Account replacement, local data restore/clear, source change, unmount and cancellation invalidate the corresponding owner. Never advertise a provider cancellation/refund merely because the browser aborted its request.

`e2e/speech-playback.spec.js` uses real Chromium media decoding of synthetic silent WAV bytes and intercepts only the speech capability response; no provider key or billable request is needed. The local voice-marker case runs in the default build; the cloud cases also require the disposable PostgreSQL/server acceptance fixture.


### Local profile and avatar workflow

`src/services/storage/profileStore.js` owns the existing localStorage record. A browser-local editor records its original source, stages all three editable fields, and commits the actual patched current record under the shared backup-maintenance permit and a profile-specific Web Lock. Disjoint field edits can merge; conflicting/deleted/replaced records and unavailable storage remain explicit failures with the draft intact. Cancel aborts a queued native lock; without Web Locks the same-tab queue remains, not cross-tab atomicity. Profile changes refresh views using same-tab receipts, native storage events, identifier-free BroadcastChannel notices and focus refresh. Restore/clear invalidates open editors; clear does not recreate default profile storage. Cross-tab replacement notices are asynchronous, so retained-record/field checks also run at commit.

Both avatar pickers share the abortable FileReader/Image pipeline; crop serializes only after synchronously drawing the actual decoded image, with centered bounds matching the visible zoom. Encoded budgets remain 2 MiB (quick) and 5 MiB (advanced); decoded raster pixel count is bounded. Presets/close/reselection cancel old decodes; errors are visible and retry is explicit. No microphone, camera, external upload or provider request is added.

`e2e/local-profile.spec.js` uses disposable browser profile data, native canvas-generated color bands and actual Web Locks; its hosted Moments self-projection case uses the disposable PostgreSQL/server fixture.


### Browser-local friend data

`friendDataStore.js` projects display-safe groups, metadata and activity history without migrating the original key. Explicit mutations re-read the current record under the existing shared maintenance permit and a friend-specific Web Lock. Group and remark draft fields are compared to their initial snapshot; disjoint edits merge, conflicting or replaced records fail with the draft retained. New groups use distinct IDs; deletion and member unassignment share one write. Same-origin native storage events, local notifications, identifier-free BroadcastChannel notices and focus/visibility refresh keep the views current. A queued lock is aborted when its form or route closes. Without Web Locks only same-tab serialization is guaranteed; cross-tab replacement notices are asynchronous, so the raw field/record checks also execute at commit.

Run `npm run build` in default local mode, then `CI=true npx playwright test --project=chromium e2e/local-friend-data.spec.js`. It runs separately from the hosted build, exercising real localStorage, native Web Locks, old backup restore and stale form cancellation with synthetic data. The separate existing hosted Contacts acceptance continues to verify that local groups and private remarks are not hosted contact state.


### Browser-local stickers and recent history

`src/data/stickers.js` supplies the common and existing AI catalog identities. `stickerStore.js` owns the same localStorage key, projects usable records without migrating the raw archive, and serializes explicit favorite/accepted-recent updates under the common backup-maintenance permit and a sticker-specific Web Lock. The same-tab queue remains the fallback without Web Locks. Native storage/focus and identifier-free notices refresh views; same-document restore/clear and cross-tab replacement notifications invalidate stale menus, with an additional current-record check at commit. Unavailable historical rows remain exportable, even when known history is limited.

The picker exposes explicit favorite buttons (no send) as well as the old right-click menu, preserves source/pack identity, and reuses `queueLocalMessage` for accepted local sticker sends. This is a local append/save-queue receipt, not proof of server delivery or durable IndexedDB completion. If recent history cannot be stored, the UI reports the separate preference failure without retrying the message. Run the default production build and `CI=true npx playwright test --project=chromium e2e/local-stickers.spec.js` for actual synthetic local chat, Web Lock, restore and narrow-viewport coverage.


### Browser presentation preference authority

The existing UI language, AI language and theme keys share a read projection and lock-backed write commands in `uiPreferencesStore.js`. Language follows the navigator only in system mode (never persists the detected language as an explicit choice); theme system mode tracks real media-query changes. Mode, OLED, accent palette, animation and bubble tokens derive only from committed normalized values. Superseded native ViewTransition callbacks cannot reapply an old mode; optional animation failures do not prevent the current DOM from updating. The native color picker owns its initial field receipt, advances only acknowledged changes and stops an obsolete sequence after replacement or a conflicting color edit.

Preference writes share the existing backup-maintenance permit and a specific native Web Lock; the fallback is a same-tab queue. Storage and same-document events, identifier-free cross-tab notices and focus refresh reconcile views. Portable import compensates previously successful writes in reverse, attempts independent reversals even when one is denied, preserves a detected non-cooperating writer and reports incomplete compensation truthfully. The original portable version and full Web archive formats remain unchanged; no cloud settings are added. Verify the default production build with `CI=true npx playwright test --project=chromium e2e/presentation-preferences.spec.js`.

### Browser modal keyboard authority

Both original focus-trap hooks now register the actual committed panel in one document-scoped modal stack. Only the top connected panel owns Escape, Tab boundaries, focus recovery and `aria-modal`; lower panels can remain mounted. The first layer acquires the body-scroll lease and the last releases it, preserving independent later style edits. A cleanup restores only a still-available captured opener or the resumed modal's focus, never a removed element; stale frames and restores cannot supersede a later registration. Dynamic form controls that disappear are reconciled after their commit. Native sequential candidates exclude disabled/hidden/inert and negative-tabindex controls, handle fixed-position geometry and positive tab order, and retain radio-group and editable stops. Existing intentional initial text entry uses a `data-autofocus` marker after registration rather than mount-time focus that loses the opener.

The global navigation/search/help shortcuts honor the top modal, already-consumed keys, repeat, IME composition, Alt/AltGraph, exact modifiers and editable controls. A held Escape cannot dismiss a sequence of layers; an in-dialog widget can consume its own Escape first. The same authority covers existing settings, avatar, chat/history, group, Moments, weather, image-viewer and live local game dialogs. Non-modal popovers, the highlighted onboarding tour, and unused legacy components retain their original interactions. Existing click/backdrop close callbacks, data permissions, save semantics, local game logic and APIs are unchanged. An already-issued consent update may settle after dismissing its sheet but its completion cannot close a new opening; retired sharing-sheet timers are cleared. This is browser UI behavior, not a new synchronization mechanism. Native default-build `e2e/modal-keyboard.spec.js` checks actual browser focus, keyboard-only group/media activation, nested Escape, and opener recovery; `e2e/cloud-first-contact.spec.js` covers the hosted weather sheet against a disposable backend.

### Browser-local social reward ledger

The original `chat-buddy-social` archive key and fields remain the local authority, with the original rewards, cost tables, UTC day key and local-hour early-bird rule. `SocialLedger.js` owns the pure record transitions; `socialAuthority.js` reads the current record only under the common backup mutation permit and a dedicated Web Lock (`chat-buddy:local-social`), or a serialized same-document fallback when native Web Locks are absent. A command first proves its opened snapshot is current. After shared maintenance admission, cooperative routine writes can be re-read under the social lock; conflicting pre-admission replacements and unavailable/malformed inputs remain explicit refusals. All award, balance, task, gift, achievement and intimacy updates write once per admitted action, never from React render, without silently rewriting incompatible legacy/unknown data. Native storage, identifier-free same-document/cross-tab notices, focus and UTC-day refresh reconcile mounted views. Full restore or clear invalidates outstanding UI intents even if it omits the social key, without synthesizing or deleting a missing key. The old chat-intimacy cooldown remains in-memory per document, not a new cross-device receipt. Cooperating Web Locks and observed notifications do not provide a compare-and-swap against arbitrary noncooperating scripts or instantaneous detection of an identical-byte replacement before another tab receives its notification; no durable epoch or extra archive field is invented.

Check-in and gift controls await committed receipts. The UTC calendar marks only recorded check-ins and refreshes at the UTC day boundary without altering historical dates. A saved gift's optional 800ms chat notice belongs to its original live conversation session and revalidates its gift record/lifetime under the mutation permit; closing/reopening the same form does not discard a confirmed gift notice, nor may an old notice close a newer form. Conversation retirement, backup replacement, cancellation or uncertain delivery never cause automatic resend/recharge. Existing local mini-games award only the acknowledged combined points/daily-task transition; game result markers retain their existing behavior and are not re-issued if a reward write fails. No new reward or external model path is added; the legacy decorative red-packet path and unused game implementation are not redefined. Run the default production build and `CI=true npx playwright test --project=chromium e2e/local-social-ledger.spec.js` for real same-origin Web Locks, quota refusal, day rollover, legacy backup and independent-tab balance coverage.

### Browser-local Moments lifecycle

The existing `chat-buddy-moments` record remains independent from the hosted feed. Its local projection keeps unusable/ambiguous historical rows out of active controls while preserving unmodified archive data and excluding retained hosted rows. The known legacy image-provider key remains session-only and is omitted from parsed full-archive copies or restores. Routine writes receive the common maintenance permit and dedicated native Web Lock before re-reading the current record; absent native locks, only a same-document queue is promised. Matching an opened post's identity or draft's field receipt permits independent interaction changes to merge without overwriting another document's draft. Invalid records or conflicting state fail explicitly. Native storage and identifier-free notifications refresh mounted views. Full restore or clear invalidates outstanding local forms and delayed template interactions, even for a byte-identical or omitted Moments key. Asynchronous cross-document notifications cannot detect an identical-byte replacement before it becomes observable; there is no new durable epoch or archive field.

Local post publication and clearing the admitted draft share one write. Closing a form flushes the current draft (or offers an explicit close without overwriting on refusal); comment, like, delete and repost controls reflect acknowledged local writes. Reposting adds the new row and source count together. Sharing to an existing chat uses its local append/save-queue receipt, not a server delivery guarantee: busy or unknown append outcomes do not increment the share count; a committed append with a refused independent counter is reported separately and never automatically repeated. Photos are decoded locally with the existing abortable raster pipeline (20 MiB selected file and 32 Mi decoded-pixel cap); the original 800px JPEG output and nine-photo limit remain. Failed selections are visible and are not silently published.

The legacy local template simulation creates its initial sample batch only when opening a genuinely new feed, not when opening Settings or restoring an empty historical archive. Only committed fresh public posts and accepted comments schedule delayed local template interaction; reopening or importing historical rows does not. Simulated likes/reactions/replies revalidate their current source and receipt, are not model calls, and do not narrow a user-selected visibility restriction into a public share or interaction. Existing periodic template timing windows remain; cooldowns, generated posts and story-day receipts now commit together. Old unmounted or restored callbacks cannot recreate cleared records. Hosted Moments APIs, account scope, flags and authoritative server behavior remain unchanged.

Run the default production build and `CI=true npx playwright test --project=chromium e2e/local-moments.spec.js` for native Web Locks, quota, draft ownership, same-byte v1 restore/clear, retained rows and synthetic canvas decoding. No provider key, external service or billable generation is used.

### Local group details and ballots

The existing in-memory ChatEngine admits local detail commands against an opened conversation-incarnation receipt. Ordinary message updates preserve the receipt; hydration replacement, deletion, history clear and engine retirement do not. Native cross-document chat snapshot changes and observed full chat/main-store restore or clear withdraw this document's group command authority until reloaded. A detail command's receipt still acknowledges an in-memory whole-snapshot enqueue, not a durable write or an instantaneous detection of an unobserved replacement. The separate archive publication authority below now coordinates the actual native save transaction and does not create a cross-tab chat merge protocol.

Group name, member nickname and local preference edits validate their actual opened field and merge only that field on the current record. Explicit conflicting drafts remain available. Group announcement publication, admitted member addition and poll creation prepare the updated conversation and existing ordinary activity marker before enqueuing one combined snapshot. A rejected/busy marker publishes neither half; an acknowledged queue receipt cannot be made retryable by a later observer error. The existing reply dispatch and local archive field shapes remain. Explicit stored admin lists govern those local group admin forms; old local records without an admin list retain the original owner behavior. The legacy reaction/image/mute/admin-only flags remain local settings, not new hosted permissions or a new server moderation implementation.

The composer retires its floating plus menu before opening the poll editor, returning keyboard focus through the still-mounted opener and leaving the eventual ballot unobstructed. Both poll entry points use the same command, immutable form identity, trimmed distinct choices and original 100/50-character and 2–10 option limits. Blank/zero expiration means no timer; positive expiry is 1–168 whole hours. The active vote validates the currently retained unique poll and option, the actual opened definition and source transcript marker, membership and real expiry before altering votes. Single-choice switching/adding cannot accumulate another vote; multi-choice toggles retain separate selections. Ambiguous or malformed older records remain in their archive but cannot receive votes. Existing readable historical poll labels (including older label-only options) remain readable without claiming they can be voted on. Prompt history expands only a unique matching ballot and never asks for votes on a closed or unavailable one; no new model path is introduced.

Run the default production build and `CI=true npx playwright test --project=chromium e2e/local-group-lifecycle.spec.js` for actual route hydration, maintenance refusal, queued marker/metadata pairs, assembled local group actions, countdown and retained historic ballots, and an observed archive replacement. Tests use synthetic chat histories and loopback-only fixtures.

### Local chat archive publication and recovery

The existing `chat-buddy-chats` array and IndexedDB main-store row retain their formats. The browser opens a read-only provisional mirror first; ordinary screen actions wait for hydration. Startup migration and snapshot writes hold the existing shared maintenance permit and one local-chat Web Lock until the primary transaction completes. A strict read/write receipt comes from transaction completion, never the individual request's success. The admitted document compares the primary value it actually read inside the read/write transaction; a newer or malformed primary, changed observed archive or incompatible provisional edit does not get replaced by an old whole-chat snapshot. No cross-tab chat merging or new server authorization is introduced. A document with a detached archive is read-only until explicitly reloaded; existing reply/schedule authority and queued writes are withdrawn. Archive notices belong to local chat routes and workspaces, not the independent friend-group, Moments or hosted conversation editors.

Ordinary UI message receipts remain enqueue receipts. A true primary write abort or unavailable maintenance permit retains the current unsaved in-memory snapshot, reports it, and offers an explicit local-save retry (never another message send/model request). Writes coalesce behind outstanding native receipts. A primary success remains successful even if its optional mirror cannot be updated. A divergent, malformed or denied older mirror stays recoverable in the existing full backup; startup and later primary saves do not destroy those bytes. Genuine IndexedDB absence can still use a verified, current localStorage fallback, but a failed native transaction cannot be relabeled as a successful fallback. The old browser can still close before an asynchronous write commits; there is no claim that in-memory data or an unobserved identical-byte cross-document replacement is durably protected. Native locked checks and observed same-origin invalidations are conservative rather than a cross-document merge protocol.

A legacy Web v1 (or local-only v2) chat import explicitly patches its one primary row and effective canonical local key, even when it names only the historical alias. Other main-store records remain untouched; the existing compensation boundary rolls back that exact row if a later local write fails. Explicit v2 main-store replacement is authoritative, including an empty store. A device-local fallback suppression receipt prevents omitted raw legacy chat bytes from reseeding that primary; it is not a backup field or schema migration. Explicit later chat-only import can intentionally restore the history. An incomplete privacy clear that could not remove a known chat fallback suppresses remigration when the primary was actually cleared. Existing wire versions, count of supplied archive rows, normal hosted APIs and database migrations are unchanged.

Run the default production build and `CI=true npx playwright test --project=chromium e2e/local-chat-archive.spec.js` for actual synthetic legacy/native archives, same-ID replacement, independent primary CAS, late put-abort and maintenance refusal, one explicit persistence retry, compensation, and partial clear. No provider request or real data is used.

### Browser-local Sensei learning records and concept catalog

The existing authorized local education-tool path writes the historical
`sensei_learner_profile` record. Ordinary progress and quiz-attempt commands
read and patch the current owned record under the shared maintenance permit
and a dedicated Web Lock (same-page serialization when native locks are
unavailable). The old 80% mastery threshold and quiz row fields stay
unchanged; the high-score mastery update and quiz history are one confirmed
write. Default reads never share mutable arrays. A malformed or unreadable
record is not a new empty writable one; a denied save does not produce a
successful progress card or a hidden provider retry. Cancellation before
admission or commit rejects the command. Requests keep the existing tool
capabilities and request routing. No new model access or automatic session,
chat-history, memory or grading collection is added.

The built-in graph presents its existing bilingual title fields, actual node
count and direct prerequisite labels. Multi-hop checks traverse unique
edges by actual depth and check all reachable prerequisites; ambiguous
labels are not guessed as a built-in topic. Negated mastery intent becomes a difficulty record; a new explicit
difficulty receipt withdraws that topic’s old active mastery claim but
retains prior quiz history and unrelated records. Custom concept rows remain a separate user-managed
browser-local catalog, not a new model-facing graph, and unresolved old
references are displayed honestly. Failed, conflicted or cancelled writes
do not create phantom concepts. Retained malformed/colliding records remain
portable. The report renders the actual learner record and the older
`chat-buddy-sensei-progress` report as separate sources. Scores are derived
only from valid stored attempts, status-only topics do not gain fictional
mastery percentages, and the explicit text download uses the same projection.
No existing quiz-generation action invents a grade or session count. A
completed local quiz is delivered as one coherent question/choices/self-check
receipt instead of delayed independent conversation bubbles. Its literal
labels are not narrative control instructions. Explicit mastery
inquiries do not offer the mutating progress tool through the preflight/native
intent path.

Web v1/v2 still uses the same JSON map and database schemas. The effective
legacy learner record is exported as `chat-buddy:sensei-learner-profile` to
fit the existing portable namespace; the actual historical unprefixed key
is consulted first, including an explicit empty record. A precise incoming
legacy alias is accepted and an explicit portable value wins if both appear.
Restore writes the original reader key and retires the redundant imported
fallback inside the existing compensation sequence. Full clear owns those
two exact keys plus the existing graph and historical report; a denied
fallback removal is reported incomplete and may be suppressed without
removing unrelated keys. Opening or exporting never migrates old bytes or
turns imported records into a model permission. Hosted settings/actor
authority, database migrations and remote archive validation are unchanged.

Run the default production build and
`CI=true npx playwright test --project=chromium e2e/local-education.spec.js`
for the existing Settings panels, native quota refusal, two-tab restore,
maintenance and cancellation locks, actual learner report/export/clear and
the existing Sensei direct local tool. Synthetic loopback only; no provider
request or native iOS behavior is claimed.
