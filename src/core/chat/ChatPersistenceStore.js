import { normalizeChat } from './ChatNormalizer';
import { dedupeDirectSocialChats } from './ChatDeduplicator';
import { settleReplyArtifacts } from './ChatAIOperator';

const durableChats = chats => chats.map(chat => settleReplyArtifacts(chat, null, false));

export const DEFAULT_CHAT_STORAGE_KEY = 'chat-buddy-chats';
export const DEFAULT_CHAT_STORAGE_CANDIDATES = [
    'chat-buddy-chats',
    'chat-buddy:chat-buddy-chats',
];
export const DEFAULT_MIGRATION_META_KEY = 'migrations';
export const DEFAULT_CHAT_MIGRATION_FLAG = 'chatStorageV2';
const MISSING = Symbol('missing chat snapshot');
const UNREADABLE = Symbol('unreadable chat snapshot');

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
        const value = storage.get(key, MISSING, UNREADABLE);
        if (value === MISSING) continue;
        // Only absence permits fallback to an older alias.
        if (!Array.isArray(value)) return [];
        selectedKey = key;
        loadedChats = value;
        break;
    }

    if (selectedKey === null) return [];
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

async function persistLocalMutationIfCurrent({
    isCurrentGeneration,
    getCurrentChats,
    storage,
    chatStorage,
    storageKey,
}) {
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
    const latestChats = durableChats(getCurrentChats());
    storage.set(storageKey, latestChats);
    await chatStorage.saveChats(latestChats);
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
    return { status: 'preserved_local_mutation', chats: latestChats };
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
    getPersonas = () => personas,
    requireKnownPeer = Boolean(personas?.length),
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
        return persistLocalMutationIfCurrent({
            isCurrentGeneration,
            getCurrentChats,
            storage,
            chatStorage,
            storageKey,
        });
    }

    const dedupedChats = dedupeDirectSocialChats(normalized, getPersonas(), currentUserId, { requireKnownPeer }).chats;
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
    if (hasConcurrentMutation()) {
        return persistLocalMutationIfCurrent({
            isCurrentGeneration,
            getCurrentChats,
            storage,
            chatStorage,
            storageKey,
        });
    }

    // Successful IDB recovery may populate memory. Preserve unreadable local bytes
    // for recovery instead of overwriting them as a side effect of app startup.
    const mirror = storage.get(storageKey, MISSING, UNREADABLE);
    if (mirror === MISSING || Array.isArray(mirror)) storage.set(storageKey, dedupedChats);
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
        const chats = durableChats(getChats());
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
    const snapshot = durableChats(chats);
    storage.set(storageKey, snapshot);
    void chatStorage.saveChats(snapshot);
    return true;
}
