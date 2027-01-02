/** Existing browser-local memory records; one native transaction is the
 * authority for selection, writes and durable receipts. No schema change. */
import { memoryStoreSchema, isBrowserIndexedDBAvailable, openDatabase } from '../../services/storage/indexedDB.js';
import { withLocalDataMutation } from '../../config/localBackupStore.js';
import { notifyMemoryChanged } from './memoryAuthority.js';
import { rotateMemoryConsent, listMemoryConsentEpochs, memoryEpochMatches } from './memoryConsent.js';

const DAYS_PER_IMPORTANCE = 3;
const CATEGORIES = new Set(['preference', 'fact', 'event']);
const validId = value => typeof value === 'string' && Boolean(value.trim());
const weight = value => typeof value === 'number' && Number.isFinite(value) ? value : 5;
const time = value => typeof value === 'number' && Number.isFinite(value) ? value : 0;
const usable = (record, characterId = record?.characterId) => Boolean(record && validId(record.id) &&
    validId(characterId) && record.characterId === characterId && typeof record.fact === 'string' && record.fact.trim() && !record.isForgotten);
const sorted = (rows, characterId) => rows.filter(row => usable(row, characterId))
    .sort((a, b) => weight(b.importance) - weight(a.importance) || time(b.lastRecalledAt) - time(a.lastRecalledAt));

function requireCharacter(id) {
    if (!validId(id)) throw new Error('memory_character_required');
    return id;
}

/** Request success is never a transaction receipt. A cancellation can
 * abort an active transaction, but not pretend an already-committed write
 * failed. Revocation is checked before enqueue and at each read callback. */
function memoryTransaction(db, mode, enqueue, { signal, capture, characterId } = {}) {
    if (!db) return Promise.reject(new Error('memory_storage_unavailable'));
    const allowed = () => !signal?.aborted && (!capture || capture.isCurrent(characterId));
    const cancelled = () => Object.assign(new Error('memory_capture_cancelled'), { name: 'AbortError' });
    if (!allowed()) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
        const tx = db.transaction(memoryStoreSchema.storeName, mode);
        let value, failure, settled = false, unsubscribe;
        const complete = (error) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', revoke);
            unsubscribe?.();
            if (error) reject(error); else resolve(value);
        };
        const abort = error => {
            if (settled) return;
            try {
                tx.abort();
                failure ??= error;
            } catch (abortError) {
                // At commit, abort() legitimately throws InvalidStateError;
                // let the native complete/abort event settle the receipt.
                if (abortError?.name !== 'InvalidStateError') complete(error);
            }
        };
        const revoke = () => abort(cancelled());
        const guarded = callback => (...args) => {
            if (!allowed()) { revoke(); return; }
            try { callback(...args); } catch (error) { abort(error); }
        };
        tx.oncomplete = () => complete(failure);
        tx.onabort = () => complete(failure || tx.error || new Error('memory_transaction_aborted'));
        tx.onerror = event => abort(event?.target?.error || tx.error || new Error('memory_transaction_failed'));
        signal?.addEventListener('abort', revoke, { once: true });
        unsubscribe = capture?.onInvalidate(characterId, revoke);
        guarded(() => enqueue(tx.objectStore(memoryStoreSchema.storeName), result => { value = result; }, guarded))();
    });
}

function characterRows(store, characterId, setResult, guard, project = rows => rows) {
    const request = store.index('byCharacter').getAll(requireCharacter(characterId));
    request.onsuccess = guard(() => {
        if (!Array.isArray(request.result)) throw new Error('memory_storage_invalid');
        setResult(project(request.result));
    });
}

function recallUpdate(record, now) {
    return { ...record, lastRecalledAt: Math.max(now, time(record.lastRecalledAt)) };
}

/** A recall timestamp may legitimately change while the panel is open.
 * The memory's displayed identity/content, not that bookkeeping timestamp,
 * is what authorizes forgetting the selected record. */
function sameSelection(record, expected) {
    return ['id', 'characterId', 'fact', 'category', 'importance', 'timestamp'].every(key => Object.is(record?.[key], expected?.[key]));
}

function decayEligible(row, characterId, now) {
    return usable(row, characterId) && Number.isFinite(row.importance) && row.importance >= 1 &&
        row.importance <= 10 && Number.isFinite(row.lastRecalledAt) &&
        (now - row.lastRecalledAt) / 86_400_000 > row.importance * DAYS_PER_IMPORTANCE;
}

/** During startup, inspect only the indexed, explicitly consented scopes.
 * The readonly pass returns candidate IDs, never facts or a write receipt.
 * A subsequent guarded write revalidates current rows and consent epochs. */
function scanDecay(store, finish, guard, epochs, write) {
    const affected = new Set(), now = Date.now();
    let remaining = epochs.size;
    if (!remaining) { finish(affected); return; }
    for (const [characterId, epoch] of epochs) {
        const request = store.index('byCharacter').getAll(characterId);
        request.onsuccess = guard(() => {
            if (!Array.isArray(request.result)) throw new Error('memory_storage_invalid');
            if (memoryEpochMatches(characterId, epoch)) {
                for (const row of request.result) {
                    if (!decayEligible(row, characterId, now)) continue;
                    if (write) store.put({ ...row, isForgotten: true });
                    affected.add(characterId);
                }
            }
            if (--remaining === 0) finish(affected);
        });
    }
}

export class MemoryStore {
    constructor() {
        this._db = null;
        this._initPromise = null;
    }

    async init() {
        if (this._db) return this._db;
        if (!isBrowserIndexedDBAvailable()) return null;
        if (!this._initPromise) {
            const opening = openDatabase(memoryStoreSchema, { rejectBlocked: true });
            this._initPromise = opening;
            const reset = () => {
                if (this._initPromise === opening) { this._db = null; this._initPromise = null; }
            };
            opening.then(db => {
                if (!db) { reset(); return; }
                this._db = db;
                db.onversionchange = () => { db.close(); reset(); };
                db.onclose = reset;
            }, reset);
        }
        return this._initPromise;
    }

    /** Insert one new fact or return null for a duplicate/empty/cancelled
     * capture. Old forgotten records are retained and not overwritten.
     * A new legitimate turn can still learn a fact again. */
    async saveFact(characterId, fact, importance = 5, category = 'fact', options = {}) {
        requireCharacter(characterId);
        if (typeof fact !== 'string' || !fact.trim()) return null;
        const normalizedFact = fact.trim();
        const signal = options?.signal, capture = options?.capture;
        if (signal?.aborted || (capture && !capture.isCurrent(characterId))) return null;
        try {
            const id = await withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readwrite', (store, finish, guard) => {
                const request = store.index('byCharacter').getAll(characterId);
                request.onsuccess = guard(() => {
                    if (!Array.isArray(request.result)) throw new Error('memory_storage_invalid');
                    const duplicate = request.result.some(row => usable(row, characterId) &&
                        (row.fact === normalizedFact || this._similarity(row.fact, normalizedFact) > 0.78));
                    if (duplicate) { finish(null); return; }
                    const timestamp = Date.now();
                    const record = {
                        id: this._uuid(), characterId, fact: normalizedFact,
                        category: CATEGORIES.has(category) ? category : 'fact',
                        importance: Math.min(10, Math.max(1, Math.round(weight(importance)))),
                        timestamp, lastRecalledAt: timestamp, isForgotten: false,
                    };
                    // Insert only: even an ID collision must not replace a
                    // previously committed record.
                    const insertion = store.add(record);
                    insertion.onsuccess = guard(() => finish(record.id));
                });
            }, { signal, capture, characterId }));
            if (id) notifyMemoryChanged(characterId);
            return id;
        } catch (error) {
            if (error?.name === 'AbortError' && (signal?.aborted || (capture && !capture.isCurrent(characterId)))) return null;
            throw error;
        }
    }

    async getFactsByCharacter(characterId) {
        requireCharacter(characterId);
        return withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readonly', (store, finish, guard) => {
            characterRows(store, characterId, finish, guard, rows => sorted(rows, characterId));
        }));
    }

    /** Recall and its bookkeeping touch are one committed read/write
     * transaction. No previously selected row can be returned after a late
     * transaction abort, nor touched in a second stale transaction. */
    async getRelevantFacts(characterId, limit = 10, { beforeTimestamp } = {}) {
        try {
            requireCharacter(characterId);
            if (!Number.isInteger(limit) || limit <= 0) return [];
            const top = await withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readwrite', (store, finish, guard) => {
                characterRows(store, characterId, finish, guard, rows => {
                    const selected = sorted(rows, characterId).filter(row => !Number.isFinite(beforeTimestamp) || time(row.timestamp) < beforeTimestamp).slice(0, limit);
                    const now = Date.now();
                    for (const record of selected) store.put(recallUpdate(record, now));
                    return selected;
                });
            }));
            if (top.length) notifyMemoryChanged(characterId);
            return top;
        } catch (error) {
            console.warn('[MemoryStore] Memory recall unavailable:', error);
            return [];
        }
    }

    /** Management reads are strict: unavailable/aborted storage is not an
     * empty library. Valid raw records are returned without rewriting them. */
    async getAllFactsForUI(characterId) {
        requireCharacter(characterId);
        return withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readonly', (store, finish, guard) => {
            characterRows(store, characterId, finish, guard, rows => rows.filter(row => usable(row, characterId)).sort((a, b) => time(b.timestamp) - time(a.timestamp)));
        }));
    }

    /** Include retired character IDs so their old records remain
     * manageable even after the local assistant catalog changes. */
    async getCharacterIdsForUI() {
        return withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readonly', (store, finish, guard) => {
            const request = store.getAll();
            request.onsuccess = guard(() => {
                if (!Array.isArray(request.result)) throw new Error('memory_storage_invalid');
                finish([...new Set(request.result.filter(row => row && validId(row.characterId) && !row.isForgotten).map(row => row.characterId))].sort());
            });
        }));
    }

    async forgetFact(factId, { expectedRecord } = {}) {
        if (!validId(factId)) throw new Error('memory_fact_required');
        const characterId = await withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readwrite', (store, finish, guard) => {
            const request = store.get(factId);
            request.onsuccess = guard(() => {
                const record = request.result;
                if (expectedRecord && (!usable(record, expectedRecord.characterId) || !sameSelection(record, expectedRecord))) {
                    throw new Error('memory_conflict');
                }
                if (!record || record.isForgotten || !validId(record.characterId)) return;
                rotateMemoryConsent(record.characterId);
                store.put({ ...record, isForgotten: true });
                finish(record.characterId);
            });
        }));
        if (characterId) notifyMemoryChanged(characterId, { invalidated: true });
    }

    async forgetAllFacts(characterId) {
        requireCharacter(characterId);
        await withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readwrite', (store, finish, guard) => {
            characterRows(store, characterId, finish, guard, rows => {
                rotateMemoryConsent(characterId);
                for (const record of rows) {
                    if (record?.characterId === characterId && !record.isForgotten) store.put({ ...record, isForgotten: true });
                }
            });
        }));
        // Even an already empty scope has intentionally been invalidated:
        // pending model results must not refill it.
        notifyMemoryChanged(characterId, { invalidated: true });
    }

    async applyDecay() {
        try {
            const epochs = listMemoryConsentEpochs();
            if (!epochs.size) return;
            // No consent or no actually due memory means there is no startup
            // mutation. This committed, read-only scan may overlap a restore:
            // it never publishes rows and is not evidence of write authority.
            const candidates = await memoryTransaction(await this.init(), 'readonly',
                (store, finish, guard) => scanDecay(store, finish, guard, epochs, false));
            if (!candidates.size) return;
            const due = new Map([...epochs].filter(([id, epoch]) => candidates.has(id) && memoryEpochMatches(id, epoch)));
            if (!due.size) return;
            const affected = await withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readwrite',
                (store, finish, guard) => scanDecay(store, finish, guard, due, true)));
            for (const characterId of affected) notifyMemoryChanged(characterId, { invalidated: true });
        } catch (error) {
            console.warn('[MemoryStore] Memory decay unavailable:', error);
        }
    }

    /** Preserve the safe touch-only helper for existing callers/tests: it
     * re-reads each current active row rather than rewriting a snapshot. */
    async _touchFacts(facts) {
        await withLocalDataMutation(async () => memoryTransaction(await this.init(), 'readwrite', (store, _finish, guard) => {
            const now = Date.now();
            for (const { id, characterId } of facts) {
                if (!validId(id) || !validId(characterId)) continue;
                const request = store.get(id);
                request.onsuccess = guard(() => {
                    const current = request.result;
                    if (usable(current, characterId)) store.put(recallUpdate(current, now));
                });
            }
        }));
    }

    _uuid() {
        if (typeof globalThis.crypto?.randomUUID === 'function') {
            return 'mem-' + globalThis.crypto.randomUUID();
        }
        if (typeof globalThis.crypto?.getRandomValues === 'function') {
            const bytes = new Uint8Array(8);
            globalThis.crypto.getRandomValues(bytes);
            const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
            return 'mem-' + Date.now().toString(36) + '-' + hex;
        }
        throw new Error('Secure random UUID generator is unavailable');
    }

    /**
     * Simple Jaccard-like similarity check to avoid duplicate facts.
     * Returns 0-1 where 1 = identical.
     */
    _similarity(a, b) {
        const normalize = (value) => String(value || '')
            .toLocaleLowerCase()
            .replace(/[\s\p{P}\p{S}]+/gu, '');
        const normalizedA = normalize(a);
        const normalizedB = normalize(b);
        if (!normalizedA || !normalizedB) return 0;
        if (normalizedA === normalizedB) return 1;
        if (normalizedA.includes(normalizedB) || normalizedB.includes(normalizedA)) {
            const coverage = Math.min(normalizedA.length, normalizedB.length)
                / Math.max(normalizedA.length, normalizedB.length);
            if (coverage >= 0.7) return 0.9;
        }

        const tokenize = (value) => {
            const tokens = value.match(/[a-z0-9]+|[\p{Script=Han}]/gu) || [];
            const result = [];
            let cjkRun = '';
            const flushCjk = () => {
                if (!cjkRun) return;
                if (cjkRun.length === 1) result.push(cjkRun);
                for (let index = 0; index < cjkRun.length - 1; index += 1) {
                    result.push(cjkRun.slice(index, index + 2));
                }
                cjkRun = '';
            };
            for (const token of tokens) {
                if (/^\p{Script=Han}$/u.test(token)) cjkRun += token;
                else {
                    flushCjk();
                    result.push(token);
                }
            }
            flushCjk();
            return result;
        };

        const setA = new Set(tokenize(normalizedA));
        const setB = new Set(tokenize(normalizedB));
        const intersection = [...setA].filter((w) => setB.has(w)).length;
        const union = new Set([...setA, ...setB]).size;
        return union === 0 ? 0 : intersection / union;
    }
}

export const memoryStore = new MemoryStore();
