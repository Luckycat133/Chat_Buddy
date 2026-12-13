---
name: chat-buddy-web-demo-development
description: Implement, refactor, review, and test the cloud-first Chat Buddy Web Demo and its shared companion runtime. Use when working on the React Web client, hosted backend, social graph, human/AI friend requests, mixed groups, Moments, proactive messages, character memory, relationship continuity, actor identity linking, weather/calendar/search capabilities, cloud sync, or demo acceptance.
metadata:
  author: Luckycat133
  version: "2026-11-15-audit-1"
  contract_version: "2026-08-18-demo-v1"
  product: chat-buddy
  platform: web-cloud
---

# Chat Buddy Web Demo Development

Build the Web client and the single shared cloud runtime for Chat Buddy's TestFlight/Web demo.

## Product outcome

Chat Buddy is a WeChat-style social app where human users and AI characters are first-class contacts. Characters have fixed public identities, separate relationships, memories with provenance, social agency, offline life, Moments, and friend-level capabilities. The demo succeeds when users voluntarily return because a character or shared social event continued without them.

Do not reinterpret the product as:

- a generic chatbot shell
- a professional multi-Agent workspace
- a visible affection game
- a visual novel or navigable cross-dimensional world
- a panel where every AI answers every user message

## Read the references

Load only what the task requires:

- Current delivery facts, reviewed CI evidence, gaps, and source anchors: [references/DELIVERY_STATUS.md](references/DELIVERY_STATUS.md). Read this first for reviews, status updates, or hosted-runtime work.
- Current implementation priorities and exit gates: [../../../ROADMAP.md](../../../ROADMAP.md)
- Product behavior and non-negotiable rules: [references/PRODUCT_CONTRACT.md](references/PRODUCT_CONTRACT.md)
- Complete demo flows and screens: [references/DEMO_EXPERIENCE.md](references/DEMO_EXPERIENCE.md)
- Shared data model, runtime, API, sync, and privacy: [references/DOMAIN_ARCHITECTURE.md](references/DOMAIN_ARCHITECTURE.md)
- Web/backend implementation plan: [references/WEB_IMPLEMENTATION.md](references/WEB_IMPLEMENTATION.md)
- Acceptance scenarios and release gates: [references/ACCEPTANCE.md](references/ACCEPTANCE.md)

When behavior changes, update both the Web and iOS project skills to the same contract version. The November 2026 audit changes delivery evidence, not the product contract; it does not certify the iOS repository.

Before choosing product behavior or scope, apply the [settled decisions](references/product-decisions.md). Keep one hosted Web/iOS runtime, independent consent, private memories and truthful external actions.

## Locate the implemented path

For a cloud/runtime fix, read [references/DELIVERY_STATUS.md](references/DELIVERY_STATUS.md) and the source-and-test map at the end of [references/WEB_IMPLEMENTATION.md](references/WEB_IMPLEMENTATION.md) before following its target architecture. The older source map is navigation, not a delivery certificate. Product contracts remain unchanged; source presence alone does not prove a wired or deployed service.

The reviewed baseline is `remake@be4d237eeeaf80b7116b0445b01bfcc4c0933fcb` (2026-11-12). It has substantive cloud APIs and domain regressions, but independent attention, complete social-event-to-memory continuity, and release acceptance remain incomplete. Never import the legacy 15-theme roadmap's Done labels into the hosted-demo status.

For status, testing, CI or release, apply the [evidence protocol](references/delivery-evidence.md). Keep implementation, tests, acceptance and deployment separate. Use npm ci and package-lock.json only.

## Working method

### 1. Inspect before editing

Read the nearest owning files, tests, migrations, and relevant reference. Confirm whether the code is:

- legacy local-only behavior
- Web cloud client
- shared contract
- server runtime
- migration/import compatibility

Do not extend legacy local authority when the change belongs in the cloud path. Trace the selected browser mode and the actual server/worker entrypoint; a provider-key proxy is not a server-authoritative social runtime. At the reviewed baseline, `cloudEnabled()` requires `VITE_USE_CLOUD=true` or `1`; missing flags retain legacy behavior.

### 2. Classify the change

Choose one primary class:

- product contract
- shared schema/API
- social graph and authorization
- conversation/realtime/sync
- companion runtime
- memory/relationship
- Moments/world events
- proactive scheduler
- capabilities
- Web UI
- migration/data rights
- tests/observability

Load the matching reference sections before implementation.

### 3. Protect invariants first

Before model or UI work, verify:

- which actor is acting
- who may see the source event
- which memories may enter the prompt
- whether each invitee accepted
- whether the target allows direct/proactive contact
- whether a client action requires confirmation
- whether an identity link changes only public projection

Authorization is server-side. Client filtering is never sufficient.

Apply audience authorization to every prompt section, including relationship narratives and derived memories. Model-generated memory must inherit its source conversation/relationship and disclosure constraints; an empty policy or `relationshipId: null` is not evidence that a human secret is actor-global knowledge. Revalidate deletion, supersession, grants, block state, and actual observation when projecting and recalling it.

### 4. Implement a vertical slice

For a user-visible behavior, include:

- contract/schema
- database migration
- repository/service
- event emission
- runtime behavior when relevant
- API/realtime delivery
- Web cache/state
- UI states
- observability
- tests

Do not land a UI-only mock for a behavior that must survive another device or app closure. Show worker registration, restart recovery, job ownership, and replay behavior; exported tick functions and in-process timers alone are not durable offline delivery.

### 5. Keep AI output subordinate to domain rules

Model output proposes actions. Validate:

- actor and target IDs
- membership
- visibility
- share policy
- external-action state
- duplicate/cascade guards
- character template/canon compatibility

Persist approved actions and source events. Never store or expose chain-of-thought.

An eligible actor is not automatically a speaking actor. Persist an independently attributable decision before executing it; distinguish intentional wait/no_action from provider failure. Carry cascade identity, budgets, retry state, and wait wake-up conditions across jobs. A failed actor must not prevent independent peers from completing.

Human, AI, and proactive message writers must share safe per-conversation sequence allocation and stable operation-derived idempotency. Resolve the real social graph from authorized domain state, never a demo UUID. Commit the authoritative message and its required event atomically or through a transactional outbox; swallowing event failures is not a reliable continuity contract.

### 6. Test the social consequence

Do not stop at “message rendered.” Test later effects:

- group event becomes authorized private memory
- unauthorized memory stays absent
- Moment affects only actual viewers
- invitation refusal changes relationship history
- offline event is recalled consistently
- proactive intent sends once
- same-template link avoids duplicate public actors
- group cascade becomes dormant without a visible reply cap

Include negative paths for uninvited/declined members, non-viewers, unrelated humans, private narrative summaries, newly generated memories, replay after restart, and concurrent human/AI writes. Test schema-valid but unauthorized model actions, not just malformed JSON.

### 7. Finish cleanly

Run relevant checks, inspect diffs, update fixtures/contracts, and report:

- behavior added or changed
- product invariant preserved
- migrations/contracts changed
- tests run, environment, and skipped cases
- implementation/test/acceptance/deployment status separately
- known limitation

Do not run billable providers, send real invitations/messages, or perform destructive account operations merely to refresh documentation. Use controlled fixtures and obtain explicit authorization for live acceptance actions.

## Current-repository corrections

The current project began as a browser-local React app. For hosted demo work:

- do not keep provider keys in `VITE_*` production variables
- do not call hosted models directly from the browser
- do not use local timers as durable proactive messages
- do not persist cloud-authoritative chats as one localStorage array
- do not let `ChatEngine` or `AIPipeline` remain the only source of behavior in `src/`
- do not copy one global memory summary into every persona
- do not select one random group responder as the final social model
- do not disable the composer while AI replies
- do not preserve visible affinity/progress mechanics in the new experience
- do preserve legacy import compatibility until migration is complete

## Default design choices

When the references do not specify a low-level detail, choose the simplest design that preserves:

1. privacy and information provenance
2. relationship continuity
3. natural chat UX
4. server authority
5. cross-platform contracts
6. testability
7. demo delivery speed

Do not ask the product owner to decide routine implementation details already implied by these priorities. Record a reversible assumption and proceed.

## Quality bar

A change is not done unless:

- denied and failure states are designed
- English and Simplified Chinese are complete
- accessibility is preserved
- current and offline/reconnect paths are covered
- model/provider failure is visible and truthful
- no private cross-user data is exposed
- no hidden AI transcript reaches human APIs
- no uncontrolled AI cascade remains
- tests match [references/ACCEPTANCE.md](references/ACCEPTANCE.md)

For commands and platform-specific definition of done, follow [references/WEB_IMPLEMENTATION.md](references/WEB_IMPLEMENTATION.md). For what has actually been verified, use [references/DELIVERY_STATUS.md](references/DELIVERY_STATUS.md), not the target architecture or legacy completion labels.
