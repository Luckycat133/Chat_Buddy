import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    flushPendingChatSave,
    hydrateChatsFromIndexedDB,
    loadChatsWithMigration,
    scheduleDebouncedChatSave,
} from './ChatPersistenceStore';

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
            storageKey: 'chat-buddy-chats',
            chats,
        });
        expect(flushed).toBe(true);
        expect(storage.set).toHaveBeenCalledWith('chat-buddy-chats', chats);

        vi.runAllTimers();
        expect(chatStorage.saveChats).not.toHaveBeenCalled();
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
