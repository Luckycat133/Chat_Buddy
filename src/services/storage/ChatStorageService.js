/**
 * ChatStorageService
 * Primary chat persistence in IndexedDB with localStorage compatibility fallback.
 */

import { MainKeyValueStore } from './indexedDB.js';

const CHATS_KEY = 'chat-buddy-chats';

class ChatStorageService extends MainKeyValueStore {
    loadChats() {
        return this.loadArray(CHATS_KEY, null);
    }

    saveChats(chats) {
        return this.saveArray(CHATS_KEY, chats);
    }

    async migrateFromLocalStorage(candidateKeys = [CHATS_KEY, `chat-buddy:${CHATS_KEY}`]) {
        try {
            const current = await this.loadChats();
            if (Array.isArray(current)) return;

            for (const key of candidateKeys) {
                const raw = localStorage.getItem(key);
                if (!raw) continue;
                try {
                    const parsed = JSON.parse(raw);
                    if (Array.isArray(parsed)) {
                        await this.saveChats(parsed);
                        return;
                    }
                } catch {
                    // Ignore malformed legacy values.
                }
            }
        } catch {
            // Non-fatal migration.
        }
    }
}

export default new ChatStorageService();
