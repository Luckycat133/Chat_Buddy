/**
 * Infrastructure Layer: Image Storage Service
 * Stores large image data (base64) in IndexedDB to avoid localStorage size limits.
 * Provides migration path from legacy localStorage base64 storage.
 */
import { storage } from './StorageService.js';

const DB_NAME = 'chat-buddy-images';
const DB_VERSION = 1;
const STORE_NAME = 'images';

class ImageStorageService {
    constructor() {
        this._db = null;
        this._initPromise = null;
    }

    async init() {
        if (this._db) return this._db;
        if (this._initPromise) return this._initPromise;

        this._initPromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                }
            };

            request.onsuccess = (event) => {
                this._db = event.target.result;
                resolve(this._db);
            };

            request.onerror = (event) => {
                console.error('[ImageStorageService] Failed to open IndexedDB:', event.target.error);
                reject(event.target.error);
            };
        });

        return this._initPromise;
    }

    async saveImage(id, base64) {
        try {
            const db = await this.init();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                // The request may succeed before the transaction commits. Only publish a
                // reference to the image once its bytes are durable.
                tx.oncomplete = () => resolve(id);
                tx.onabort = () => reject(tx.error || new Error('Image save transaction aborted'));
                store.put({ id, data: base64, savedAt: Date.now() });
            });
        } catch (err) {
            console.error('[ImageStorageService] saveImage failed:', err);
            throw err;
        }
    }

    async getImage(id) {
        try {
            const db = await this.init();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const store = tx.objectStore(STORE_NAME);
                const request = store.get(id);
                request.onsuccess = () => resolve(request.result?.data || null);
                request.onerror = () => reject(request.error);
            });
        } catch (err) {
            console.error('[ImageStorageService] getImage failed:', err);
            return null;
        }
    }

    async deleteImage(id) {
        try {
            const db = await this.init();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                const request = store.delete(id);
                request.onsuccess = () => resolve();
                request.onerror = () => reject(request.error);
            });
        } catch (err) {
            console.error('[ImageStorageService] deleteImage failed:', err);
        }
    }

    /**
     * One-time migration: moves base64 images from localStorage into IndexedDB.
     * Checks globalTheme and chatBackgrounds for custom type entries.
     */
    async migrateFromLocalStorage() {
        try {
            const migrationKey = 'chat-buddy:bg-idb-migrated';
            if (localStorage.getItem(migrationKey)) return;

            const globalKey = 'background:global-theme';
            const chatsKey = 'background:chat-backgrounds';
            const isInline = cfg => cfg?.type === 'custom' && typeof cfg.value === 'string' && cfg.value.startsWith('data:');
            const saveInline = async cfg => {
                const suffix = typeof globalThis.crypto?.randomUUID === 'function'
                    ? globalThis.crypto.randomUUID()
                    : Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
                const id = `img-${Date.now()}-${suffix}`;
                await this.saveImage(id, cfg.value);
                return id;
            };

            const globalTheme = storage.get(globalKey);
            if (isInline(globalTheme)) {
                const id = await saveInline(globalTheme);
                // Theme settings can change while IndexedDB is committing.
                const current = storage.get(globalKey);
                if (isInline(current) && current.value === globalTheme.value) {
                    storage.set(globalKey, { ...current, value: id });
                } else {
                    await this.deleteImage(id);
                }
            }

            const pending = [];
            for (const [chatId, cfg] of Object.entries(storage.get(chatsKey, {}))) {
                if (isInline(cfg)) pending.push([chatId, cfg.value, await saveInline(cfg)]);
            }
            if (pending.length) {
                // Rebase once after all asynchronous saves; only replace still-matching
                // image values. Keep new/removed chats and unrelated setting edits intact.
                const current = storage.get(chatsKey, {});
                const next = { ...current };
                const unused = [];
                let changed = false;
                for (const [chatId, previousValue, id] of pending) {
                    const cfg = current?.[chatId];
                    if (isInline(cfg) && cfg.value === previousValue) {
                        next[chatId] = { ...cfg, value: id };
                        changed = true;
                    } else {
                        unused.push(id);
                    }
                }
                if (changed) storage.set(chatsKey, next);
                const orphanCleanupErrors = [];
                for (let i = 0; i < unused.length; i += 4) {
                    const batch = unused.slice(i, i + 4);
                    const results = await Promise.allSettled(batch.map((id) => this.deleteImage(id)));
                    results.forEach((res, idx) => {
                        if (res.status === 'rejected') {
                            orphanCleanupErrors.push({ id: batch[idx], reason: res.reason });
                        }
                    });
                }
                if (orphanCleanupErrors.length) {
                    console.warn('[ImageStorageService] Orphan image cleanup errors:', orphanCleanupErrors);
                }
            }

            // A newer inline image (or failed config write) needs another attempt.
            if (!isInline(storage.get(globalKey)) && !Object.values(storage.get(chatsKey, {}) ?? {}).some(isInline)) {
                localStorage.setItem(migrationKey, '1');
            }
        } catch (err) {
            console.warn('[ImageStorageService] Migration error (non-fatal):', err);
        }
    }
}

export default new ImageStorageService();
