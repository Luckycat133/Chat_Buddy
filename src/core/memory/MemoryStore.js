/**
 * Domain Layer: Memory Store
 * Per-character long-term memory backed by IndexedDB.
 * Provides CRUD operations and a time-based decay mechanism.
 *
 * Memory Record schema:
 * {
 *   id: string (uuid),
 *   characterId: string,
 *   fact: string,
 *   category: 'preference' | 'fact' | 'event',
 *   importance: number (1-10),
 *   timestamp: number,
 *   lastRecalledAt: number,
 *   isForgotten: boolean
 * }
 */

const DB_NAME = 'chat-buddy-memories';
const DB_VERSION = 1;
const STORE_NAME = 'memories';

// Decay config: a memory with importance X will survive ~(X * DAYS_PER_IMPORTANCE) days
// without being recalled before it is automatically forgotten.
const DAYS_PER_IMPORTANCE = 3; // importance 1 → 3 days, 5 → 15 days, 10 → 30 days
const MIN_IMPORTANCE_TO_KEEP = 5; // facts below this are more aggressively decayed

export class MemoryStore {
    constructor() {
        this._db = null;
        this._initPromise = null;
    }

    // ─── Initialization ────────────────────────────────────────────────────────

    async init() {
        if (this._db) return this._db;
        if (this._initPromise) return this._initPromise;

        this._initPromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                    store.createIndex('byCharacter', 'characterId', { unique: false });
                    store.createIndex('byCharacterAndImportance', ['characterId', 'importance'], { unique: false });
                }
            };

            request.onsuccess = (event) => {
                this._db = event.target.result;
                resolve(this._db);
            };

            request.onerror = (event) => {
                console.error('[MemoryStore] Failed to open IndexedDB:', event.target.error);
                reject(event.target.error);
            };
        });

        return this._initPromise;
    }

    // ─── Write ─────────────────────────────────────────────────────────────────

    /**
     * Save a single memory fact for a character.
     * If an identical fact already exists for this character, it is skipped.
     * @param {string} characterId
     * @param {string} fact - The memory string
     * @param {number} importance - 1-10
     * @param {string} [category='fact']
     * @returns {Promise<string>} The saved record id
     */
    async saveFact(characterId, fact, importance = 5, category = 'fact') {
        try {
            const db = await this.init();
            const normalizedFact = fact.trim();
            if (!normalizedFact) return null;

            // Deduplicate: check if an identical or near-identical fact already exists
            const existing = await this.getFactsByCharacter(characterId);
            const normalizedCandidate = this._normalizeFactForComparison(normalizedFact);
            const isDuplicate = existing.some((m) => {
                if (m.fact === normalizedFact) return true;
                return this._similarity(m.fact, normalizedFact, normalizedCandidate) > 0.78;
            });
            if (isDuplicate) return null;

            const record = {
                id: this._uuid(),
                characterId,
                fact: normalizedFact,
                category,
                importance: Math.min(10, Math.max(1, Math.round(importance))),
                timestamp: Date.now(),
                lastRecalledAt: Date.now(),
                isForgotten: false,
            };

            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                const req = store.put(record);
                req.onsuccess = () => resolve(record.id);
                req.onerror = () => reject(req.error);
            });
        } catch (err) {
            console.error('[MemoryStore] saveFact failed:', err);
            return null;
        }
    }

    // ─── Read ──────────────────────────────────────────────────────────────────

    /**
     * Get all non-forgotten facts for a character, sorted by importance then recency.
     * @param {string} characterId
     * @returns {Promise<Array>}
     */
    async getFactsByCharacter(characterId) {
        try {
            const db = await this.init();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const store = tx.objectStore(STORE_NAME);
                const index = store.index('byCharacter');
                const request = index.getAll(characterId);
                request.onsuccess = () => {
                    const all = request.result || [];
                    const active = all.filter((m) => !m.isForgotten);
                    active.sort((a, b) => b.importance - a.importance || b.lastRecalledAt - a.lastRecalledAt);
                    resolve(active);
                };
                request.onerror = () => reject(request.error);
            });
        } catch (err) {
            console.error('[MemoryStore] getFactsByCharacter failed:', err);
            return [];
        }
    }

    /**
     * Get the top N most relevant (high importance + recently recalled) facts for prompt injection.
     * Also updates lastRecalledAt for returned facts to slow down their decay.
     * @param {string} characterId
     * @param {number} [limit=10]
     * @returns {Promise<Array>}
     */
    async getRelevantFacts(characterId, limit = 10) {
        try {
            const facts = await this.getFactsByCharacter(characterId);
            const top = facts.slice(0, limit);

            // Update lastRecalledAt to slow decay
            if (top.length > 0) {
                this._touchFacts(top).catch(() => { }); // fire-and-forget
            }

            return top;
        } catch (err) {
            console.error('[MemoryStore] getRelevantFacts failed:', err);
            return [];
        }
    }

    /**
     * Get ALL facts for a character (including forgotten ones) — for UI display.
     * @param {string} characterId
     * @returns {Promise<Array>}
     */
    async getAllFactsForUI(characterId) {
        try {
            const db = await this.init();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const store = tx.objectStore(STORE_NAME);
                const index = store.index('byCharacter');
                const request = index.getAll(characterId);
                request.onsuccess = () => {
                    const all = (request.result || []).filter((m) => !m.isForgotten);
                    all.sort((a, b) => b.timestamp - a.timestamp);
                    resolve(all);
                };
                request.onerror = () => reject(request.error);
            });
        } catch (err) {
            console.error('[MemoryStore] getAllFactsForUI failed:', err);
            return [];
        }
    }

    // ─── Delete ────────────────────────────────────────────────────────────────

    /**
     * Soft-delete a single memory fact (mark as forgotten).
     * @param {string} factId
     */
    async forgetFact(factId) {
        return this._forgetRecords((store) => store.get(factId));
    }

    /**
     * Soft-delete the active memories of one character as a single change.
     * @param {string} characterId
     */
    async forgetAllFacts(characterId) {
        // Passing an absent key directly to getAll would select every character.
        const key = IDBKeyRange.only(characterId);
        return this._forgetRecords((store) => store.index('byCharacter').getAll(key));
    }

    async _forgetRecords(read) {
        const db = await this.init();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            let failure;
            // A request can succeed and still be rolled back before commit.
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(failure || tx.error || new Error('Memory update aborted'));
            const store = tx.objectStore(STORE_NAME);
            const request = read(store);
            request.onsuccess = () => {
                const records = Array.isArray(request.result) ? request.result : [request.result];
                try {
                    for (const record of records) {
                        if (record && !record.isForgotten) store.put({ ...record, isForgotten: true });
                    }
                } catch (error) {
                    // A synchronous put failure must roll back earlier requests, too.
                    failure = error;
                    tx.abort();
                }
            };
        });
    }

    // ─── Decay ─────────────────────────────────────────────────────────────────

    /**
     * Apply decay: mark old, low-importance memories as forgotten.
     * Call this periodically (e.g., on app init or when context is compressed).
     */
    async applyDecay() {
        try {
            const db = await this.init();
            const now = Date.now();

            const forgottenCount = await new Promise((resolve, reject) => {
                // Decide and persist against one snapshot. A restore or user clear
                // must not be followed by writes from an earlier read transaction.
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                let count = 0;
                let failure;
                tx.oncomplete = () => resolve(count);
                tx.onabort = () => reject(failure || tx.error || new Error('Memory decay aborted'));
                const req = store.getAll();
                req.onsuccess = () => {
                    try {
                        for (const record of req.result || []) {
                            if (record.isForgotten) continue;
                            const daysSinceRecalled = (now - record.lastRecalledAt) / (1000 * 60 * 60 * 24);
                            if (daysSinceRecalled > record.importance * DAYS_PER_IMPORTANCE) {
                                store.put({ ...record, isForgotten: true });
                                count++;
                            }
                        }
                    } catch (error) {
                        failure = error;
                        tx.abort();
                    }
                };
            });
            if (forgottenCount) console.log(`[MemoryStore] Decay applied: ${forgottenCount} memories forgotten.`);
        } catch (err) {
            console.error('[MemoryStore] applyDecay failed:', err);
        }
    }

    // ─── Private Helpers ───────────────────────────────────────────────────────

    async _touchFacts(facts) {
        const db = await this.init();
        const now = Date.now();
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        return new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error || new Error('Memory recall update aborted'));
            for (const { id, characterId } of facts) {
                // The earlier read may predate a committed forget. Never write its snapshot back.
                const request = store.get(id);
                request.onsuccess = () => {
                    const current = request.result;
                    if (!current || current.isForgotten || current.characterId !== characterId) return;
                    try {
                        store.put({ ...current, lastRecalledAt: now });
                    } catch (error) {
                        tx.abort();
                        reject(error);
                    }
                };
            }
        });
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
