import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { storage } from '../../../services/storage/StorageService';
import { newId } from '../../../../shared/contracts/ids';

const DRAFTS_KEY = 'message-drafts';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SAVE_DELAY_MS = 500;
const READ_FAILED = Symbol('unreadable drafts');
// Entries exist only for mounted editors or an outstanding send receipt.
// They do not form a second, indefinite browser cache.
const liveDrafts = new Map();

function readDrafts() {
    const value = storage.get(DRAFTS_KEY, {}, READ_FAILED);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function ownRecord(drafts, chatId) {
    return drafts && chatId && Object.hasOwn(drafts, chatId) ? drafts[chatId] : null;
}

function recordMarker(drafts, chatId) {
    return drafts ? JSON.stringify(ownRecord(drafts, chatId)) : READ_FAILED;
}

function isFresh(record) {
    const savedAt = Date.parse(record?.savedAt);
    return Number.isFinite(savedAt) && Date.now() - savedAt < MAX_AGE_MS;
}

function readDraft(chatId, drafts) {
    const saved = ownRecord(drafts, chatId);
    const valid = saved && isFresh(saved);
    const content = valid && typeof saved.content === 'string' ? saved.content : '';
    const quotedMessageId = valid && typeof saved.quotedMessageId === 'string' && saved.quotedMessageId
        ? saved.quotedMessageId : null;
    return { content, quotedMessageId, isRestored: Boolean(content || quotedMessageId), revision: 0, pendingCount: 0 };
}

/**
 * One conversation's editor lifetime. The browser storage format is
 * unchanged; a revision is only a current-tab identity for typed content.
 * Snapshot subscription is synchronous, so a switch has no deferred
 * restoration frame that can overwrite new typing.
 */
function createDraftSession(chatId) {
    const initialDrafts = chatId ? readDrafts() : {};
    let snapshot = readDraft(chatId, initialDrafts);
    let lastStored = recordMarker(initialDrafts, chatId);
    let timer = null;
    let dirty = false;
    let mounts = 0;
    const listeners = new Set();
    const pending = new Set();
    let currentOperation = null;

    const notify = () => listeners.forEach(listener => listener());
    const matchesStorage = () => recordMarker(readDrafts(), chatId) === lastStored;

    function cancelTimer() {
        if (timer !== null) clearTimeout(timer);
        timer = null;
    }

    function flush() {
        cancelTimer();
        if (!chatId || !dirty) return;
        // Read immediately before writing so another conversation's draft
        // saved since this editor opened is retained. A broken/unreadable
        // existing store must not be replaced with a partial new object.
        const available = readDrafts();
        if (!available) return;
        const drafts = { ...available };
        const { content, quotedMessageId } = snapshot;
        if (content.trim() || quotedMessageId) {
            // Preserve exact meaningful text, including its whitespace.
            Object.defineProperty(drafts, chatId, {
                value: { content, quotedMessageId, savedAt: new Date().toISOString() },
                enumerable: true, configurable: true, writable: true,
            });
        } else {
            delete drafts[chatId];
        }
        const expected = recordMarker(drafts, chatId);
        storage.set(DRAFTS_KEY, drafts);
        // StorageService logs failures. Keep a rejected write dirty so the
        // next lifecycle flush can retry rather than claiming it was stored.
        const actual = recordMarker(readDrafts(), chatId);
        if (actual === expected) {
            lastStored = actual;
            dirty = false;
        }
    }

    function replace(content, quotedMessageId) {
        currentOperation = null;
        snapshot = {
            content, quotedMessageId, isRestored: false,
            revision: snapshot.revision + 1, pendingCount: pending.size,
        };
        dirty = true;
        notify();
    }

    function updateDraftContent(content, quotedMessageId = snapshot.quotedMessageId) {
        if (!mounts || !chatId) return;
        const text = typeof content === 'string' ? content : '';
        const quote = typeof quotedMessageId === 'string' && quotedMessageId ? quotedMessageId : null;
        if (text === snapshot.content && quote === snapshot.quotedMessageId) return;
        replace(text, quote);
        cancelTimer();
        timer = setTimeout(flush, SAVE_DELAY_MS);
    }

    function setQuotedMessageId(quotedMessageId) {
        updateDraftContent(snapshot.content, quotedMessageId);
    }

    function clearDraft(expectedRevision) {
        if (!mounts || !chatId ||
            (expectedRevision !== undefined && snapshot.revision !== expectedRevision)) return false;
        replace('', null);
        flush();
        return true;
    }

    function releaseUnused() {
        if (!mounts && pending.size === 0 && !currentOperation?.retained && liveDrafts.get(chatId) === session) {
            liveDrafts.delete(chatId);
        }
    }

    function publishPending() {
        snapshot = { ...snapshot, pendingCount: pending.size };
        notify();
    }

    function beginSubmission() {
        const submitted = snapshot;
        if (!mounts || !chatId || !submitted.content.trim() || pending.has(submitted.revision)) return null;
        const operation = currentOperation ?? {
            key: newId(), revision: submitted.revision, acknowledged: false, retained: false,
        };
        currentOperation = operation;
        pending.add(submitted.revision);
        publishPending();

        function acknowledgeReceipt() {
            if (operation.acknowledged) return;
            operation.acknowledged = true;
            operation.retained = false;
            pending.delete(operation.revision);
            if (currentOperation === operation && liveDrafts.get(chatId) === session &&
                snapshot.revision === operation.revision && (mounts > 0 || matchesStorage())) {
                replace('', null);
                flush();
            } else {
                if (currentOperation === operation) currentOperation = null;
                publishPending();
            }
            releaseUnused();
        }

        return {
            content: submitted.content,
            quotedMessageId: submitted.quotedMessageId,
            scope: chatId,
            clientIdempotencyKey: operation.key,
            retainReceipt() {
                if (currentOperation === operation && !operation.acknowledged) operation.retained = true;
            },
            acknowledgeReceipt,
            finish(success) {
                if (success) { acknowledgeReceipt(); return; }
                if (!pending.delete(operation.revision)) return;
                publishPending();
                releaseUnused();
            },
        };
    }

    const session = {
        canReuse: () => mounts > 0 || matchesStorage(),
        connect() {
            mounts++;
            if (chatId) liveDrafts.set(chatId, session);
        },
        disconnect() {
            flush();
            mounts = Math.max(0, mounts - 1);
            releaseUnused();
        },
        getSnapshot: () => snapshot,
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        flush,
        updateDraftContent,
        setQuotedMessageId,
        clearDraft,
        beginSubmission,
    };
    return session;
}

function currentDraftSession(chatId) {
    const existing = liveDrafts.get(chatId);
    // An editor remounted during a send shares the exact pending revision.
    // If storage was independently replaced while detached, start afresh.
    return existing?.canReuse() ? existing : createDraftSession(chatId);
}

/** A route may own one draft session while subscribing only to its quote;
 * the editor alone subscribes to the full text snapshot. Typing should not
 * rerender a hundred-message timeline or establish a second editor owner. */
export function useDraftSession(chatId) {
    const session = useMemo(() => currentDraftSession(chatId), [chatId]);
    useLayoutEffect(() => {
        if (!chatId) return undefined;
        session.connect();
        const onHidden = () => {
            if (document.visibilityState === 'hidden') session.flush();
        };
        window.addEventListener('pagehide', session.flush);
        document.addEventListener('visibilitychange', onHidden);
        return () => {
            window.removeEventListener('pagehide', session.flush);
            document.removeEventListener('visibilitychange', onHidden);
            session.disconnect();
        };
    }, [chatId, session]);
    return session;
}

export function useDraftQuote(session) {
    const getQuote = useMemo(() => () => session.getSnapshot().quotedMessageId, [session]);
    return useSyncExternalStore(session.subscribe, getQuote, getQuote);
}

export function useDraftState(session) {
    const draft = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
    return {
        draftContent: draft.content,
        draftQuotedMessageId: draft.quotedMessageId,
        pendingCount: draft.pendingCount,
        isRestored: draft.isRestored,
        getDraftSnapshot: session.getSnapshot,
        updateDraftContent: session.updateDraftContent,
        setQuotedMessageId: session.setQuotedMessageId,
        clearDraft: session.clearDraft,
        beginSubmission: session.beginSubmission,
        saveDraft: session.updateDraftContent,
    };
}

export function useDraft(chatId) {
    const session = useDraftSession(chatId);
    return useDraftState(session);
}
