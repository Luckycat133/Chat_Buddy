export const mainStoreSchema = {
    dbName: 'chat-buddy-main',
    version: 1,
    storeName: 'kv',
    ensureSchema: (db) => {
        if (!db.objectStoreNames.contains('kv')) {
            db.createObjectStore('kv', { keyPath: 'key' });
        }
    }
};

export function isBrowserIndexedDBAvailable() {
    return typeof window !== 'undefined' && Boolean(window.indexedDB);
}

export function openDatabase(schema) {
    return new Promise((resolve, reject) => {
        if (!isBrowserIndexedDBAvailable()) {
            resolve(null);
            return;
        }

        const request = indexedDB.open(schema.dbName, schema.version);
        request.onupgradeneeded = (event) => {
            schema.ensureSchema?.(event.target.result);
        };
        request.onsuccess = (event) => resolve(event.target.result);
        request.onerror = () => reject(request.error);
    });
}

/** Shared record layout for legacy chats, documents and the RAG index. */
export class MainKeyValueStore {
    async init() {
        if (!isBrowserIndexedDBAvailable()) return null;
        this._initPromise ??= openDatabase(mainStoreSchema);
        return this._initPromise;
    }

    async get(key) {
        const db = await this.init();
        if (!db) return null;

        return new Promise((resolve, reject) => {
            const tx = db.transaction(mainStoreSchema.storeName, 'readonly');
            const store = tx.objectStore(mainStoreSchema.storeName);
            const req = store.get(key);
            req.onsuccess = () => resolve(req.result?.value ?? null);
            req.onerror = () => reject(req.error);
        });
    }

    async set(key, value) {
        const db = await this.init();
        if (!db) return;

        return new Promise((resolve, reject) => {
            const tx = db.transaction(mainStoreSchema.storeName, 'readwrite');
            const store = tx.objectStore(mainStoreSchema.storeName);
            const req = store.put({ key, value, updatedAt: Date.now() });
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }

    async loadArray(key, fallback) {
        try {
            const value = await this.get(key);
            return Array.isArray(value) ? value : fallback;
        } catch {
            return fallback;
        }
    }

    async saveArray(key, value) {
        try {
            await this.set(key, value);
        } catch {
            // IndexedDB is best effort for the local-storage-backed services.
        }
    }
}
