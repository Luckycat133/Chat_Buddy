import { newId } from '../../../../shared/contracts/ids';
import { normalizeQuoteId } from './cloudQuoteProjection';

// Only current-tab, explicitly submitted operations. Never persist a queue
// or dispatch from a mount, timer, account event or reconciliation.
const liveBooks = new Map();
const PAGE_LIMIT = 100;

function failure(error) {
    return { success: false, error };
}

function errorText(error) {
    return error?.message || String(error);
}

function validReceipt(result) {
    return typeof result?.id === 'string' && result.id.length > 0 &&
        Number.isSafeInteger(result.sequence) && result.sequence >= 0;
}

function localRow(operation) {
    const { actorId, conversationId, key, content, replyToMessageId, createdAt, phase, receipt, error } = operation;
    return {
        id: receipt?.id ?? `local-${key}`,
        conversationId,
        senderActorId: actorId,
        sequence: receipt?.sequence ?? -1,
        clientIdempotencyKey: key,
        kind: 'text',
        content,
        structuredPayload: null,
        replyToMessageId,
        burstId: null,
        status: phase,
        createdAt,
        editedAt: null,
        deletedAt: null,
        localOperation: true,
        canRetry: phase === 'failed',
        operationError: error ?? null,
    };
}

export function normalizeMessagePage(items, conversationId) {
    if (!Array.isArray(items)) throw Error('Invalid cloud message page');
    const ids = new Map();
    const keys = new Map();
    const sequences = new Map();
    for (const row of items) {
        if (!row || row.conversationId !== conversationId || typeof row.id !== 'string' ||
            typeof row.clientIdempotencyKey !== 'string' ||
            !Number.isSafeInteger(row.sequence) || row.sequence < 0) {
            throw Error('Invalid cloud message page');
        }
        const duplicate = ids.get(row.id) ?? keys.get(row.clientIdempotencyKey) ?? sequences.get(row.sequence);
        if (duplicate && (duplicate.id !== row.id || duplicate.clientIdempotencyKey !== row.clientIdempotencyKey ||
            duplicate.senderActorId !== row.senderActorId || duplicate.sequence !== row.sequence)) {
            throw Error('Inconsistent cloud message page');
        }
        // A repeated row is never rendered twice.
        ids.set(row.id, row);
        keys.set(row.clientIdempotencyKey, row);
        sequences.set(row.sequence, row);
    }
    return Array.from(ids.values()).sort((a, b) => a.sequence - b.sequence);
}

/** Server rows win over local receipts. Keep a pending/failed operation in
 * its submission slot while unknown; sort all known sequences, not the
 * order in which concurrent HTTP requests happen to finish. */
export function mergeMessageRows(serverRows, localRows) {
    const serverIds = new Set(serverRows.map(row => row.id));
    const serverKeys = new Set(serverRows.map(row => JSON.stringify([row.senderActorId, row.clientIdempotencyKey])));
    const serverSequences = new Set(serverRows.map(row => row.sequence));
    const combined = [
        ...serverRows.filter(row => !row.deletedAt),
        ...localRows.filter(row => !serverIds.has(row.id) &&
            !serverKeys.has(JSON.stringify([row.senderActorId, row.clientIdempotencyKey])) &&
            (row.sequence < 0 || !serverSequences.has(row.sequence))),
    ];
    const known = combined.filter(row => row.sequence >= 0).sort((a, b) => a.sequence - b.sequence);
    let index = 0;
    return combined.map(row => row.sequence >= 0 ? known[index++] : row);
}

export { PAGE_LIMIT };

function createBook(scope, conversationId, actorId) {
    const operations = new Map();
    const listeners = new Set();
    let mounts = 0;
    let version = 0;
    let snapshot = { rows: [], sendStatus: 'idle', sendError: null };

    function publish() {
        version++;
        const entries = [...operations.values()];
        const failed = entries.filter(op => ['failed', 'conflicted', 'rejected'].includes(op.phase));
        snapshot = {
            rows: entries.map(localRow),
            sendStatus: entries.some(op => op.phase === 'pending') ? 'sending' : failed.length ? 'error' : 'idle',
            sendError: failed.at(-1)?.error ?? null,
        };
        listeners.forEach(listener => listener());
    }

    function releaseUnused() {
        if (mounts === 0) {
            // A fresh view must read server truth before displaying history.
            // Only unresolved operations survive navigation within this tab.
            for (const [key, op] of operations) {
                if (op.phase === 'accepted') operations.delete(key);
            }
            if (operations.size === 0 && liveBooks.get(scope) === book) liveBooks.delete(scope);
        }
    }

    function completeAttempt(op, result) {
        const attempt = op.attempt;
        op.attempt = null;
        attempt?.resolve(result);
    }

    function acknowledge(op, receipt, authoritative = false) {
        op.phase = 'accepted';
        op.receipt = receipt;
        op.receiptVersion = version + 1;
        op.error = null;
        try {
            op.draft?.acknowledgeReceipt?.();
        } catch {
            // A local editor/storage follow-up must not invalidate or strand
            // the real server receipt. The operation key is still consumed.
            console.warn('Cloud message confirmed; local draft cleanup failed');
        }
        completeAttempt(op, { success: true });
        if (authoritative || mounts === 0) operations.delete(op.key);
    }

    function fail(op, message, phase = 'failed') {
        op.phase = phase;
        op.error = message;
        completeAttempt(op, failure(message));
    }

    function start(op, dispatch) {
        if (op.phase === 'accepted') return Promise.resolve({ success: true });
        if (op.phase === 'conflicted' || op.phase === 'rejected') return Promise.resolve(failure(op.error));
        if (op.attempt) return op.attempt.promise;

        let resolve;
        const promise = new Promise(done => { resolve = done; });
        const attempt = { promise, resolve };
        op.attempt = attempt;
        op.phase = 'pending';
        op.error = null;
        publish();

        function failed(error) {
            if (op.attempt !== attempt) return;
            // 409 means the server rejected this key. Keep the immutable
            // operation and require a new draft revision for new content.
            const phase = error?.status === 409 ? 'conflicted' :
                [400, 422].includes(error?.status) ? 'rejected' : 'failed';
            fail(op, errorText(error), phase);
            releaseUnused();
            publish();
        }

        // The caller supplied a scope-checked dispatch for this explicit
        // user action. Do not schedule a later retry with another session.
        try {
            const dispatched = dispatch(op.payload);
            Promise.resolve(dispatched).then(receipt => {
                if (op.attempt !== attempt) return;
                if (!validReceipt(receipt)) {
                    failed(Error('Unconfirmed message receipt'));
                    return;
                }
                acknowledge(op, { id: receipt.id, sequence: receipt.sequence });
                releaseUnused();
                publish();
            }, failed);
        } catch (error) {
            failed(error);
        }
        return promise;
    }

    const book = {
        connect() {
            mounts++;
            if (scope) liveBooks.set(scope, book);
        },
        disconnect() {
            mounts = Math.max(0, mounts - 1);
            releaseUnused();
            publish();
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        getSnapshot: () => snapshot,
        stamp: () => version,

        submit(content, submission, dispatch) {
            let key;
            try { key = submission?.clientIdempotencyKey ?? newId(); }
            catch (error) { return Promise.resolve(failure(errorText(error))); }
            if (typeof key !== 'string' || key.length < 8 || key.length > 128 || key.includes('\u0000') || !actorId || !scope ||
                (submission && submission.scope !== scope)) {
                return Promise.resolve(failure('Conversation changed'));
            }
            const replyToMessageId = normalizeQuoteId(submission?.quotedMessageId);
            if (submission?.quotedMessageId != null && !replyToMessageId) {
                return Promise.resolve(failure('Invalid quoted message'));
            }
            let op = operations.get(key);
            if (op) {
                if (op.content !== content || op.replyToMessageId !== replyToMessageId) {
                    return Promise.resolve(failure('Message operation changed'));
                }
            } else {
                op = {
                    key, content, replyToMessageId, conversationId, actorId, createdAt: new Date().toISOString(),
                    phase: 'pending', error: null, attempt: null, receipt: null, draft: submission,
                    payload: Object.freeze({ clientIdempotencyKey: key, kind: 'text', content,
                        ...(replyToMessageId ? { replyToMessageId } : {}) }),
                };
                submission?.retainReceipt?.();
                operations.set(key, op);
            }
            return start(op, dispatch);
        },

        retry(key, dispatch) {
            const op = operations.get(key);
            // A UI callback supplies only a local operation key. Never build a
            // retry from a server row, stale bubble content or arbitrary ID.
            if (!op) return Promise.resolve(failure('Message operation unavailable'));
            return start(op, dispatch);
        },

        reconcile(rows, startedAt, covers = () => true, quoteProjection) {
            const byKey = new Map(rows.map(row => [row.clientIdempotencyKey, row]));
            const byId = new Set(rows.map(row => row.id));
            const bySequence = new Set(rows.map(row => row.sequence));
            const visibleQuoteIds = new Set(rows.filter(row => !row.deletedAt).map(row => row.id));
            for (const id of quoteProjection?.replyPreviews?.keys() ?? []) visibleQuoteIds.add(id);
            if (quoteProjection?.quoteTarget) visibleQuoteIds.add(quoteProjection.quoteTarget.id);
            let changed = false;
            for (const [key, op] of operations) {
                const row = byKey.get(key);
                if (row) {
                    if (op.phase === 'accepted') {
                        operations.delete(key);
                    } else if (row.senderActorId === actorId && row.kind === 'text' &&
                        (row.content === op.content || row.editedAt || row.deletedAt) &&
                        ((row.replyToMessageId ?? null) === op.replyToMessageId ||
                            (op.replyToMessageId !== null && row.replyToMessageId === null && !visibleQuoteIds.has(op.replyToMessageId)))) {
                        // A formerly visible reply target can be redacted
                        // after deletion/re-admission. The unique own key
                        // still corroborates the recorded send, not a
                        // readable quote; never restore it from local data.
                        // A different visible target (or a null link while
                        // the intended target is visibly present) conflicts.
                        // A durable queued/sending/accepted row proves the
                        // operation was recorded. Do not present a persisted
                        // rejected/conflicted row as a successful receipt.
                        if (row.deletedAt || ['accepted', 'queued', 'sending'].includes(row.status)) {
                            acknowledge(op, { id: row.id, sequence: row.sequence }, true);
                        } else {
                            fail(op, 'Server recorded a failed message operation', 'rejected');
                        }
                    } else {
                        fail(op, 'Message operation conflicts with an existing row', 'conflicted');
                    }
                    changed = true;
                } else if (op.phase === 'accepted' && (byId.has(op.receipt.id) || bySequence.has(op.receipt.sequence) || (op.receiptVersion <= startedAt && covers(op.receipt.sequence)))) {
                    // Only a newer authorized page covering this sequence
                    // can use absence as negative evidence (deleted or no
                    // longer visible). A different window proves nothing.
                    operations.delete(key);
                    changed = true;
                }
            }
            releaseUnused();
            if (changed) publish();
        },
    };

    return book;
}

export function cloudMessageBook(scope, conversationId, actorId) {
    return (scope && liveBooks.get(scope)) || createBook(scope, conversationId, actorId);
}
