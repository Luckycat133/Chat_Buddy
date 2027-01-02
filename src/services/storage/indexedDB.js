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

export const imageStoreSchema = {
    dbName: 'chat-buddy-images',
    version: 1,
    storeName: 'images',
    ensureSchema: db => {
        if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
    }
};

export const agentStoreSchema = {
    dbName: 'chat-buddy-agents',
    version: 1,
    storeName: 'custom-agents',
    ensureSchema: db => {
        if (!db.objectStoreNames.contains('custom-agents')) {
            const store = db.createObjectStore('custom-agents', { keyPath: 'id' });
            store.createIndex('byCreatedAt', 'createdAt', { unique: false });
        }
    }
};

export const memoryStoreSchema = {
    dbName: 'chat-buddy-memories',
    version: 1,
    storeName: 'memories',
    ensureSchema: db => {
        if (!db.objectStoreNames.contains('memories')) {
            const store = db.createObjectStore('memories', { keyPath: 'id' });
            store.createIndex('byCharacter', 'characterId', { unique: false });
            store.createIndex('byCharacterAndImportance', ['characterId', 'importance'], { unique: false });
        }
    }
};

export function isBrowserIndexedDBAvailable() {
    return typeof window !== 'undefined' && Boolean(window.indexedDB);
}

export function openDatabase(schema, { rejectBlocked = false } = {}) {
    return new Promise((resolve, reject) => {
        if (!isBrowserIndexedDBAvailable()) {
            resolve(null);
            return;
        }

        const request = indexedDB.open(schema.dbName, schema.version);
        let abandoned = false;
        request.onblocked = () => {
            if (!rejectBlocked) return;
            abandoned = true;
            reject(new Error(`backup_database_blocked:${schema.dbName}`));
        };
        request.onupgradeneeded = (event) => {
            // An open request cannot be cancelled while blocked. If it later
            // acquires the upgrade lock, do not change an abandoned database.
            if (abandoned) event.target.transaction.abort();
            else schema.ensureSchema?.(event.target.result);
        };
        request.onsuccess = (event) => {
            if (abandoned) event.target.result.close();
            else resolve(event.target.result);
        };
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
