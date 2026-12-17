/**
 * ChatStorageService
 * Primary chat persistence in IndexedDB with localStorage compatibility fallback.
 */

import { MainKeyValueStore } from './indexedDB.js';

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
            // A failed read is not evidence that the migration target is empty.
            const current = await this.loadChats({ strict: true });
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
