/**
 * ChatStorageService
 * Primary chat persistence in IndexedDB with localStorage compatibility fallback.
 */

import { mainStoreSchema, MainKeyValueStore } from './indexedDB.js';

const CHATS_KEY = 'chat-buddy-chats';

class ChatStorageService extends MainKeyValueStore {
    loadChats(options) {
        // Do not mask failed hydration reads as an absent history.
        if (options?.strict === true) return this.get(CHATS_KEY);
        return this.loadArray(CHATS_KEY, null);
    }

    saveChats(chats) {
        return this.saveArray(CHATS_KEY, chats);
    }

    async migrateFromLocalStorage(candidateKeys = [CHATS_KEY, `chat-buddy:${CHATS_KEY}`]) {
        try {
            const legacy = this.readLegacyChats(candidateKeys);
            if (legacy === null) return;
            const db = await this.init();
            if (!db) return;

            // Check and insert under the same readwrite transaction: a different
            // tab may save or intentionally clear the history during startup.
            await new Promise((resolve, reject) => {
                const tx = db.transaction(mainStoreSchema.storeName, 'readwrite');
                const store = tx.objectStore(mainStoreSchema.storeName);
                tx.oncomplete = resolve;
                tx.onabort = () => reject(tx.error || new Error('Chat migration aborted'));

                const request = store.get(CHATS_KEY);
                request.onsuccess = () => {
                    // Only absence allows migration, never an existing record.
                    if (request.result !== undefined) return;
                    try {
                        store.put({ key: CHATS_KEY, value: legacy, updatedAt: Date.now() });
                    } catch {
                        tx.abort();
                    }
                };
            });
        } catch {
            // Non-fatal migration. The original localStorage value is retained.
        }
    }

    readLegacyChats(candidateKeys) {
        for (const key of candidateKeys) {
            const raw = localStorage.getItem(key);
            if (!raw) continue;
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) return parsed;
            } catch {
                // Ignore malformed legacy values and try the next key.
            }
        }
        return null;
    }
}

export default new ChatStorageService();
