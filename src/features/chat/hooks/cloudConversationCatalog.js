import { z } from 'zod';
import { ConversationCatalogSchema } from '../../../../shared/contracts/conversation';
import { ConversationMemberStatus } from '../../../../shared/contracts/enums';
import { openCloudSession } from '../../../api/cloud-adapter';
import { readCloudAccountScope } from './useCloudConversationScope';
import { boundedCloudRead } from './cloudReadLifecycle';

export const CATALOG_POLL_MS = 15_000;
const READ_TIMEOUT_MS = 30_000;
const PAGE_LIMIT = 100;
const INITIAL_SELECTION = Object.freeze({ cursor: null, previous: [] });
// A lost/unfinished initialization is ambiguous across route remounts. For
// the new protocol remember only that this owner attempted the write in this
// tab; a fresh authorized catalog or explicit retry decides the next action.
const attemptedCatalogInitializations = new Set();

const LegacyListSchema = z.object({
    items: z.array(z.object({
        id: z.guid(), type: z.enum(['direct', 'group', 'hidden_ai_direct']),
        publicName: z.string().nullable(), createdAt: z.string().datetime(),
        avatarAssetId: z.guid().nullable().optional(),
        lastReadSequence: z.number().int().min(0).optional(),
        memberStatus: z.nativeEnum(ConversationMemberStatus),
    })).max(200),
});
const BootstrapReceiptSchema = z.object({
    conversationId: z.guid(),
    preview: z.string().nullable(),
    unread: z.boolean(),
});

function readError(status, message) {
    return Object.assign(Error(message), { status });
}
function visibleDocument() {
    return document.visibilityState !== 'hidden';
}

async function readEnvelope(session, path, signal) {
    const response = await session.fetch(path, { method: 'GET', signal });
    const data = await response.json().catch(() => null);
    session.assertCurrent();
    if (!response.ok) throw readError(response.status, data?.error?.message || `HTTP ${response.status}`);
    return data;
}

function legacyItems(data) {
    const parsed = LegacyListSchema.safeParse(data);
    if (!parsed.success) throw Error('Invalid conversation list response');
    return parsed.data.items
        .filter(row => row.memberStatus === 'active' && row.type !== 'hidden_ai_direct')
        .map(row => ({
            ...row,
            publicName: row.publicName?.startsWith('onboarding:') ? null : row.publicName,
            latest: null, activityAt: row.createdAt,
        }));
}

function requireUnique(items, firstContact) {
    const ids = new Set(items.map(row => row.id));
    if (ids.size !== items.length || (firstContact && ids.has(firstContact.id))) {
        throw Error('Inconsistent conversation catalog');
    }
}

/** The new server's catalog is authoritative. An older server ignores
 * catalog=1; identify its old envelope instead of pretending it is a recent
 * page. A legacy first-contact receipt must still have an active visible
 * membership, including a targeted lookup when the old 200-row cap hid it. */
async function readCatalog(session, cursor, signal, receipt) {
    const params = new URLSearchParams({ catalog: '1', limit: String(PAGE_LIMIT) });
    if (cursor) params.set('cursor', cursor);
    const data = await readEnvelope(session, '/v1/conversations?' + params, signal);
    if (data && Object.hasOwn(data, 'catalog')) {
        const parsed = ConversationCatalogSchema.safeParse(data);
        if (!parsed.success) throw Error('Invalid conversation catalog response');
        const { items, catalog } = parsed.data;
        requireUnique(items, catalog.firstContact);
        if (items.length > PAGE_LIMIT || (cursor && cursor === catalog.nextCursor)) {
            throw Error('Invalid conversation catalog page');
        }
        return {
            ...catalog, legacy: false,
            // Also mask the reserved title defensively if an intermediate
            // server version accidentally includes the internal marker.
            items: items.map(row => row.publicName?.startsWith('onboarding:') ? { ...row, publicName: null } : row),
        };
    }
    if (cursor) throw Error('Cloud server does not support catalog pages');
    const items = legacyItems(data);
    requireUnique(items, null);
    let firstContact = null;
    if (receipt) {
        let member = items.find(row => row.id === receipt.conversationId);
        if (!member) {
            const targeted = await readEnvelope(session, '/v1/conversations?ids=' + encodeURIComponent(receipt.conversationId), signal);
            member = legacyItems(targeted).find(row => row.id === receipt.conversationId);
        }
        if (member?.type === 'direct') {
            firstContact = {
                ...member, publicName: null,
                legacyPreview: receipt.preview?.slice(0, 160) ?? null,
                // The old first-contact endpoint only ever advances the
                // existing welcome marker; do not invent unread counts.
                welcomeUnread: receipt.unread && !(member.lastReadSequence > 0),
            };
        }
    }
    return {
        items: firstContact ? items.filter(row => row.id !== firstContact.id) : items,
        firstContact, onboarding: firstContact ? 'active' : 'missing',
        nextCursor: null, legacy: true,
    };
}

function emptySnapshot(enabled, status = enabled ? 'loading' : 'idle') {
    return {
        enabled, status, items: [], firstContact: null, onboarding: 'unavailable',
        nextCursor: null, legacy: false, pageIndex: 0,
        error: null, refreshing: false, initializing: false, initializationIssue: null,
    };
}

/**
 * One account/backend's mounted catalog. Only the opt-in window is polled.
 * Reads and one-time first-contact initialization have independent request
 * slots: a blocked or slow bootstrap cannot prevent existing chats from
 * being rendered, and a regular refresh never retries the POST.
 */
export function createConversationCatalog(scope, enabled) {
    let active = false;
    let snapshot = emptySnapshot(enabled);
    let selection = INITIAL_SELECTION, committed = INITIAL_SELECTION;
    let pendingRead = null, pendingInit = null;
    let initAttempted = false, initializationIssue = null, legacyReceipt = null;
    let pollEnabled = false, lastReadAt = 0;
    const listeners = new Set();

    const isCurrent = () => active && enabled && readCloudAccountScope() === scope;
    const publish = value => {
        snapshot = value;
        listeners.forEach(listener => listener());
    };
    const update = value => publish({ ...snapshot, ...value });

    function finishRead(request) {
        if (pendingRead === request) pendingRead = null;
    }
    function failRead(request, error) {
        if (pendingRead !== request || !isCurrent()) return;
        if ([401, 403, 404].includes(error?.status)) {
            pollEnabled = false;
            // An already-dispatched POST cannot be undone, but its late
            // completion cannot re-open a revoked catalog or trigger reads.
            pendingInit?.controller.abort();
            pendingInit = null;
        }
        if (error?.message === 'Cloud server does not support catalog pages') {
            selection = INITIAL_SELECTION;
            pollEnabled = false;
        }
        publish({ ...emptySnapshot(enabled, 'error'), error: error?.message || String(error),
            initializing: Boolean(pendingInit), initializationIssue });
    }

    function finishInitialization(request, issue) {
        if (pendingInit !== request || !isCurrent()) return;
        pendingInit = null;
        initializationIssue = issue;
        update({ initializing: false, initializationIssue });
        // A POST receipt is not the list. Re-read after success, refusal or
        // an ambiguous/failed response; replace any older in-flight read.
        void read(undefined, { force: true });
    }

    function beginInitialization(boundSession, explicit = false) {
        if (!isCurrent() || !scope || pendingInit || snapshot.status !== 'ready' ||
            snapshot.onboarding !== 'missing' || (!explicit && (
                initAttempted || (!snapshot.legacy && attemptedCatalogInitializations.has(scope)) || !visibleDocument()
            ))) {
            return Promise.resolve();
        }
        initAttempted = true;
        const legacyAtStart = snapshot.legacy;
        if (!legacyAtStart) attemptedCatalogInitializations.add(scope);
        initializationIssue = null;
        const controller = new AbortController();
        const request = { controller };
        pendingInit = request;
        update({ initializing: true, initializationIssue: null });
        const current = () => pendingInit === request && isCurrent() && !controller.signal.aborted;
        return boundedCloudRead(controller, READ_TIMEOUT_MS, async () => {
            let issue = null;
            try {
                const session = boundSession ?? await openCloudSession(undefined, { requireExisting: true });
                if (!current()) return;
                session.assertCurrent();
                const response = await session.fetch('/v1/onboarding/bootstrap', { method: 'POST', signal: controller.signal });
                if (!current()) return;
                session.assertCurrent();
                if (response.ok) {
                    // New catalogs never use a bootstrap receipt as display
                    // authority. Only the old protocol needs its contact ID.
                    if (legacyAtStart) {
                        const receipt = BootstrapReceiptSchema.parse(await response.json());
                        session.assertCurrent();
                        if (!current()) return;
                        legacyReceipt = receipt;
                    }
                } else {
                    issue = [403, 404, 409].includes(response.status) ? 'refused' : 'failed';
                }
            } catch {
                if (!current()) return;
                issue = 'failed';
            } finally {
                if (current()) finishInitialization(request, issue);
            }
        }, () => {
            if (!current()) return;
            controller.abort();
            finishInitialization(request, 'failed');
        });
    }

    function read(requested, { force = false, autoInitialize = false } = {}) {
        if (!isCurrent()) return Promise.resolve();
        const target = requested ?? selection;
        if (pendingRead && !force && (!requested || pendingRead.target.cursor === target.cursor)) {
            return pendingRead.promise;
        }
        pendingRead?.controller.abort();
        const controller = new AbortController();
        const request = { controller, target, promise: null };
        pendingRead = request;
        selection = target;
        lastReadAt = Date.now();
        if (snapshot.status === 'ready') update({ refreshing: true });
        else publish({ ...emptySnapshot(enabled), initializing: Boolean(pendingInit), initializationIssue });
        const current = () => pendingRead === request && isCurrent() && !controller.signal.aborted;

        request.promise = boundedCloudRead(controller, READ_TIMEOUT_MS, async () => {
            try {
                // Only an initial unowned view may acquire the existing
                // dev-only session. Its owner-change event replaces this
                // store before any catalog/bootstrap use of the new lease.
                const session = await openCloudSession(undefined, { requireExisting: scope !== null });
                if (!current()) return;
                if (!scope) throw Error('Sign in to the current account');
                const data = await readCatalog(session, target.cursor, controller.signal, legacyReceipt);
                if (!current()) return;
                session.assertCurrent();
                committed = target;
                pollEnabled = !data.legacy;
                if (data.onboarding !== 'missing') initializationIssue = null;
                else if ((initAttempted || (!data.legacy && attemptedCatalogInitializations.has(scope))) &&
                    !pendingInit && !initializationIssue) initializationIssue = 'failed';
                publish({
                    ...emptySnapshot(enabled, 'ready'), ...data,
                    pageIndex: target.previous.length,
                    initializing: Boolean(pendingInit), initializationIssue,
                });
                // The old list has no first-contact metadata: one initial
                // bootstrap maintains compatibility. New servers only
                // initialize a genuinely missing contact.
                if (autoInitialize && target.cursor === null) void beginInitialization(session);
            } catch (error) {
                if (!current()) return;
                failRead(request, error);
                controller.abort();
            } finally {
                finishRead(request);
            }
        }, () => {
            if (!current()) return;
            failRead(request, Error('Conversation catalog request timed out'));
            finishRead(request);
            controller.abort();
        });
        return request.promise;
    }

    return {
        getSnapshot: () => snapshot,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        connect() { active = true; },
        disconnect() {
            active = false;
            pendingRead?.controller.abort();
            pendingInit?.controller.abort();
            pendingRead = null;
            pendingInit = null;
            pollEnabled = false;
        },
        start: () => read(INITIAL_SELECTION, { autoInitialize: true }),
        refresh: () => {
            void read(undefined, { autoInitialize: snapshot.status === 'error' && selection.cursor === null });
        },
        poll(returning = false) {
            if (pollEnabled && visibleDocument() && (returning || Date.now() - lastReadAt >= 1000)) void read();
        },
        initialize: () => beginInitialization(undefined, true),
        next() {
            if (snapshot.status !== 'ready' || !snapshot.nextCursor) return Promise.resolve();
            return read({ cursor: snapshot.nextCursor, previous: [...committed.previous, committed.cursor] });
        },
        previous() {
            if (snapshot.status !== 'ready' || !committed.previous.length) return Promise.resolve();
            return read({ cursor: committed.previous.at(-1), previous: committed.previous.slice(0, -1) });
        },
        latest() {
            return read(INITIAL_SELECTION);
        },
    };
}
