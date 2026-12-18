import { normalizeChat } from './ChatNormalizer';
import { dedupeDirectSocialChats } from './ChatDeduplicator';

export const DEFAULT_CHAT_STORAGE_KEY = 'chat-buddy-chats';
export const DEFAULT_CHAT_STORAGE_CANDIDATES = [
    'chat-buddy-chats',
    'chat-buddy:chat-buddy-chats',
];
export const DEFAULT_MIGRATION_META_KEY = 'migrations';
export const DEFAULT_CHAT_MIGRATION_FLAG = 'chatStorageV2';

/**
 * Pure domain persistence coordinator for ChatEngine:
 * - Synchronous localStorage load with legacy key migration metadata
 * - Asynchronous IndexedDB hydration guarded by generation & mutation revision
 * - Debounced dual-store writes and deterministic teardown flush
 */
export function loadChatsWithMigration({
    storage,
    storageKey = DEFAULT_CHAT_STORAGE_KEY,
    storageKeyCandidates = DEFAULT_CHAT_STORAGE_CANDIDATES,
    migrationMetaKey = DEFAULT_MIGRATION_META_KEY,
    chatMigrationFlag = DEFAULT_CHAT_MIGRATION_FLAG,
}) {
    let selectedKey = null;
    let loadedChats = [];

    for (const key of storageKeyCandidates) {
        const value = storage.get(key, null);
        if (Array.isArray(value)) {
            selectedKey = key;
            loadedChats = value;
            break;
        }
    }

    const normalized = loadedChats.map(normalizeChat).filter(Boolean);

    // Canonical write-back keeps storage source consistent.
    storage.set(storageKey, normalized);

    if (selectedKey && selectedKey !== storageKey) {
        const migrationMeta = storage.get(migrationMetaKey, {});
        storage.set(migrationMetaKey, {
            ...migrationMeta,
            [chatMigrationFlag]: {
                from: selectedKey,
                to: storageKey,
                migratedAt: new Date().toISOString(),
            },
        });
    }

    return normalized;
}

export async function hydrateChatsFromIndexedDB({
    chatStorage,
    storage,
    storageKey = DEFAULT_CHAT_STORAGE_KEY,
    storageKeyCandidates = DEFAULT_CHAT_STORAGE_CANDIDATES,
    isCurrentGeneration,
    hasConcurrentMutation,
    getCurrentChats,
    personas,
    currentUserId = 'user-me',
}) {
    await chatStorage.migrateFromLocalStorage(storageKeyCandidates);
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };

    const hydrated = await chatStorage.loadChats({ strict: true });
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
    if (!Array.isArray(hydrated)) return { status: 'empty', chats: null };

    const normalized = hydrated.map(normalizeChat).filter(Boolean);
    const currentChats = getCurrentChats();
    if (JSON.stringify(normalized) === JSON.stringify(currentChats)) {
        return { status: 'unchanged', chats: null };
    }

    // A user mutation that occurred while IndexedDB was loading is newer than
    // the persisted snapshot. Persist the in-memory state instead of clobbering it.
    if (hasConcurrentMutation()) {
        if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
        const latestChats = getCurrentChats();
        storage.set(storageKey, latestChats);
        await chatStorage.saveChats(latestChats);
        if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
        return { status: 'preserved_local_mutation', chats: latestChats };
    }

    const dedupedChats = dedupeDirectSocialChats(normalized, personas, currentUserId).chats;
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
    if (hasConcurrentMutation()) {
        const latestChats = getCurrentChats();
        storage.set(storageKey, latestChats);
        await chatStorage.saveChats(latestChats);
        if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
        return { status: 'preserved_local_mutation', chats: latestChats };
    }

    storage.set(storageKey, dedupedChats);
    return { status: 'replaced', chats: dedupedChats };
}

export function scheduleDebouncedChatSave({
    previousTimer,
    storage,
    chatStorage,
    storageKey,
    getChats,
}) {
    clearTimeout(previousTimer);
    return setTimeout(() => {
        const chats = getChats();
        storage.set(storageKey, chats);
        void chatStorage.saveChats(chats);
    }, 0);
}

export function flushPendingChatSave({
    pendingTimer,
    storage,
    chatStorage,
    storageKey,
    chats,
}) {
    if (!pendingTimer) return false;
    clearTimeout(pendingTimer);
    storage.set(storageKey, chats);
    void chatStorage.saveChats(chats);
    return true;
}
