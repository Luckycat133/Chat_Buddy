import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    flushPendingChatSave,
    hydrateChatsFromIndexedDB,
    loadChatsWithMigration,
    scheduleDebouncedChatSave,
} from './ChatPersistenceStore';
import chatStorageService from '../../services/storage/ChatStorageService.js';

function createMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        map,
        get: vi.fn((key, fallback = null) => (map.has(key) ? map.get(key) : fallback)),
        set: vi.fn((key, value) => map.set(key, value)),
    };
}

describe('ChatPersistenceStore', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it('migrates legacy storage key and records migration metadata', () => {
        const storage = createMemoryStorage({
            'chat-buddy:chat-buddy-chats': [
                { id: 'c1', participants: ['user-me', 'ai-1'], messages: [] },
            ],
        });

        const chats = loadChatsWithMigration({ storage });

        expect(chats).toHaveLength(1);
        expect(storage.map.get('chat-buddy-chats')).toHaveLength(1);
        expect(storage.map.get('migrations')).toEqual(
            expect.objectContaining({
                chatStorageV2: expect.objectContaining({
                    from: 'chat-buddy:chat-buddy-chats',
                    to: 'chat-buddy-chats',
                }),
            })
        );
    });

    it('aborts IndexedDB hydration when generation changes mid-flight', async () => {
        const storage = createMemoryStorage();
        let activeGeneration = true;
        const chatStorage = {
            migrateFromLocalStorage: vi.fn(async () => {
                activeGeneration = false;
            }),
            loadChats: vi.fn(),
            saveChats: vi.fn(),
        };

        const result = await hydrateChatsFromIndexedDB({
            chatStorage,
            storage,
            isCurrentGeneration: () => activeGeneration,
            hasConcurrentMutation: () => false,
            getCurrentChats: () => [],
            personas: [],
        });

        expect(result).toEqual({ status: 'aborted', chats: null });
        expect(chatStorage.loadChats).not.toHaveBeenCalled();
    });

    it('preserves newer in-memory mutations when IndexedDB snapshot finishes late', async () => {
        const storage = createMemoryStorage();
        const latestLocal = [{ id: 'c-new', participants: ['user-me', 'ai-1'], messages: [{ id: 'm1', content: 'hi' }] }];
        const chatStorage = {
            migrateFromLocalStorage: vi.fn().mockResolvedValue(undefined),
            loadChats: vi.fn().mockResolvedValue([{ id: 'c-stale', participants: ['user-me', 'ai-1'], messages: [] }]),
            saveChats: vi.fn().mockResolvedValue(undefined),
        };

        const result = await hydrateChatsFromIndexedDB({
            chatStorage,
            storage,
            isCurrentGeneration: () => true,
            hasConcurrentMutation: () => true,
            getCurrentChats: () => latestLocal,
            personas: [],
        });

        expect(result.status).toBe('preserved_local_mutation');
        expect(storage.set).toHaveBeenCalledWith('chat-buddy-chats', latestLocal);
        expect(chatStorage.saveChats).toHaveBeenCalledWith(latestLocal);
    });

    it('debounces dual-store saves and flushes pending timer on teardown', () => {
        const storage = createMemoryStorage();
        const chatStorage = { saveChats: vi.fn().mockResolvedValue(undefined) };
        const chats = [{ id: 'c1' }];

        const timer1 = scheduleDebouncedChatSave({
            previousTimer: null,
            storage,
            chatStorage,
            storageKey: 'chat-buddy-chats',
            getChats: () => chats,
        });
        expect(storage.set).not.toHaveBeenCalled();

        const flushed = flushPendingChatSave({
            pendingTimer: timer1,
            storage,
            chatStorage,
            storageKey: 'chat-buddy-chats',
            chats,
        });
        expect(flushed).toBe(true);
        expect(storage.set).toHaveBeenCalledWith('chat-buddy-chats', chats);

        vi.runAllTimers();
        expect(chatStorage.saveChats).toHaveBeenCalledTimes(1);
        expect(chatStorage.saveChats).toHaveBeenCalledWith(chats);
    });
});

it('recovers preview and activity from valid history when a saved preview is incomplete', async () => {
    const message = { id: 'm1', senderId: 'ai-1', content: 'retained answer', timestamp: '2026-12-17T09:00:00Z' };
    const storage = createMemoryStorage();
    const result = await hydrateChatsFromIndexedDB({
        chatStorage: {
            migrateFromLocalStorage: async () => {},
            loadChats: async () => [{
                id: 'c1', participants: ['user-me', 'ai-1'], createdAt: '2026-12-16T09:00:00Z',
                lastMessage: { id: 'm1', timestamp: message.timestamp },
                messages: [message, { id: 'incomplete' }],
            }],
        },
        storage,
        isCurrentGeneration: () => true,
        hasConcurrentMutation: () => false,
        getCurrentChats: () => [],
        personas: [],
    });
    expect(result.status).toBe('replaced');
    expect(result.chats[0].lastMessage).toMatchObject(message);
    expect(result.chats[0].updatedAt).toBe(message.timestamp);
    expect(storage.map.get('chat-buddy-chats')[0].lastMessage).toMatchObject(message);
});

it.each([
    { name: 'retry after one failed read', failures: 1, initial: 'newer', expected: 'newer', writes: 0 },
    { name: 'concurrent newer primary', failures: 0, initial: null, concurrent: 'newer', expected: 'newer', writes: 0 },
    { name: 'concurrent intentional deletion', failures: 0, initial: null, concurrent: 'empty', expected: null, writes: 0 },
    { name: 'populated database', failures: 0, initial: 'newer', expected: 'newer', writes: 0 },
    { name: 'genuinely absent record', failures: 0, initial: null, expected: 'legacy', writes: 1 },
    { name: 'write transaction aborts', failures: 0, initial: null, abort: true, expected: null, writes: 0 },
    { name: 'explicitly empty history', failures: 0, initial: 'empty', expected: null, writes: 0 },
    { name: 'read still failing after migration', failures: 2, initial: 'newer', expected: 'newer', writes: 0 },
])('keeps migration non-destructive: $name', async ({ failures, initial, concurrent, abort, expected, writes }) => {
    const chats = (id) => [{ id, participants: ['user-me'], messages: [], createdAt: '2026-12-17T09:00:00Z' }];
    const legacy = chats('legacy');
    let row = initial === 'empty' ? [] : initial === null ? null : chats(initial);
    let reads = 0;
    const write = vi.fn((record) => { row = record.value; });
    const readError = new Error('IndexedDB read failed');
    const init = vi.spyOn(chatStorageService, 'init').mockResolvedValue({
        transaction: (_name, mode) => {
            const tx = {};
            let pendingWrite;
            tx.objectStore = () => ({
                get(key) {
                    const request = {};
                    queueMicrotask(() => {
                        if (++reads <= failures) {
                            request.error = readError;
                            tx.error = readError;
                            request.onerror?.();
                            tx.onabort?.();
                            return;
                        }
                        request.result = row === null ? undefined : { key, value: row };
                        request.onsuccess();
                        queueMicrotask(() => {
                            if (abort && mode === 'readwrite') {
                                tx.onabort?.();
                            } else {
                                if (pendingWrite) write(pendingWrite);
                                tx.oncomplete?.();
                            }
                        });
                    });
                    return request;
                },
                put(record) {
                    pendingWrite = record;
                    return {};
                },
            });
            return tx;
        },
    });
    vi.stubGlobal('localStorage', { getItem: () => {
        // Another tab persisted a newer snapshot while the app read its local fallback.
        if (concurrent) row = concurrent === 'empty' ? [] : chats(concurrent);
        return JSON.stringify(legacy);
    } });
    try {
        const storage = createMemoryStorage();
        const hydration = hydrateChatsFromIndexedDB({
            chatStorage: chatStorageService,
            storage,
            isCurrentGeneration: () => true,
            hasConcurrentMutation: () => false,
            getCurrentChats: () => legacy,
            personas: [],
        });
        if (failures === 2) {
            await expect(hydration).rejects.toBe(readError);
            expect(storage.set).not.toHaveBeenCalled();
        } else if (abort) {
            await expect(hydration).resolves.toEqual({ status: 'empty', chats: null });
            expect(storage.set).not.toHaveBeenCalled();
        } else {
            const result = await hydration;
            expect(result.status).toBe('replaced');
            expect(result.chats.map(chat => chat.id)).toEqual(expected ? [expected] : []);
        }
        expect(reads).toBe(2);
        expect(write).toHaveBeenCalledTimes(writes);
        expect(row?.map(chat => chat.id) ?? []).toEqual(expected ? [expected] : []);
    } finally {
        vi.unstubAllGlobals();
        init.mockRestore();
    }
});

it.each([false, true])('preserves canonical mute preferences when deduping in either order (%s)', async (reverse) => {
    const makeChat = (id, timestamp, muteValues) => ({
        id, participants: ['user-me', 'ai-1'],
        messages: [{ id: `${id}-message`, senderId: 'ai-1', timestamp, content: id }],
        settings: { muteValues },
    });
    const older = makeChat('older', '2026-12-16T00:00:00Z', { 'user-me': true, 'ai-1': true });
    const newer = makeChat('newer', '2026-12-17T00:00:00Z', { 'user-me': false });
    const storage = createMemoryStorage();
    const result = await hydrateChatsFromIndexedDB({
        chatStorage: {
            migrateFromLocalStorage: async () => {},
            loadChats: async () => reverse ? [newer, older] : [older, newer],
        },
        storage,
        isCurrentGeneration: () => true,
        hasConcurrentMutation: () => false,
        getCurrentChats: () => [],
        personas: [],
    });
    expect(result.status).toBe('replaced');
    expect(result.chats).toHaveLength(1);
    const [chat] = result.chats;
    expect(chat.id).toBe('newer');
    expect(chat.messages.map(message => message.id)).toEqual(['older-message', 'newer-message']);
    expect(chat.settings.muteValues).toEqual({ 'user-me': false, 'ai-1': true });
    expect(storage.map.get('chat-buddy-chats')).toEqual(result.chats);
});


it('retains teardown edits after IndexedDB hydration', async () => {
    vi.useFakeTimers();
    try {
        const key = 'chat-buddy-chats';
        const old = [{ id: 'c1', name: 'Old', participants: ['user-me', 'ai-1'], messages: [] }];
        const latest = [{ ...old[0], name: 'Renamed', messages: [
            { id: 'm1', senderId: 'user-me', content: 'latest' },
        ] }];
        const storage = createMemoryStorage({ [key]: old });
        let primary = old;
        const chatStorage = {
            saveChats: vi.fn(async (chats) => { primary = chats; }),
            loadChats: async () => primary,
            migrateFromLocalStorage: async () => {},
        };
        const pendingTimer = scheduleDebouncedChatSave({
            storage, chatStorage, storageKey: key, getChats: () => latest,
        });
        flushPendingChatSave({ pendingTimer, storage, chatStorage, storageKey: key, chats: latest });
        await hydrateChatsFromIndexedDB({
            storage, chatStorage, storageKey: key, isCurrentGeneration: () => true,
            hasConcurrentMutation: () => false, getCurrentChats: () => storage.get(key), personas: [],
        });
        expect(storage.get(key)[0]).toMatchObject({ name: 'Renamed', messages: [{ content: 'latest' }] });
    } finally {
        vi.useRealTimers();
    }
});
