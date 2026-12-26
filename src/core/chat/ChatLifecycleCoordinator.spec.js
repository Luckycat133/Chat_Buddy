import { describe, expect, it, vi, beforeEach } from 'vitest';

const aiClientMocks = vi.hoisted(() => ({
    post: vi.fn(),
    getConfig: vi.fn(() => ({
        apiKey: 'sk-test-key',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-test',
    })),
}));

vi.mock('../../services/api/aiClient', () => ({
    getAIClient: () => ({
        baseURL: 'https://api.example.com/v1',
        post: aiClientMocks.post,
    }),
    getAIConfiguration: aiClientMocks.getConfig,
}));

vi.mock('../memory/MemoryStore', () => ({
    memoryStore: {
        getFactsByCharacter: vi.fn(async () => []),
        getRelevantFacts: vi.fn(async () => []),
        saveFact: vi.fn(async () => 'mem-1'),
    },
}));

import {
    ChatTurnControllerRegistry,
    buildDeletedMessageChatUpdate,
    prepareAppendedMessageChatUpdate,
    resolveBookmarkRecord,
    resolveOrCreateChatRecord,
} from './ChatLifecycleCoordinator';
import { deliverFinalResponse } from './AIPipelineResponseSender';
import { executeAuthorizedToolCall } from './AIPipelineToolExecution';
import { hydrateChatsFromIndexedDB } from './ChatPersistenceStore';
import { ChatEngine } from './ChatEngine';
import { callAI } from '../../features/chat/services/chatService';

describe('ChatLifecycleCoordinator & AbortSignal / Hydration Race Guards', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('supersedes overlapping turns per (chatId, aiId), tracks monotonic epochs, and avoids colon-prefix collisions', () => {
        const registry = new ChatTurnControllerRegistry();
        const first = registry.beginTurn('room:1', 'ai-1');
        const second = registry.beginTurn('room:1', 'ai-1');
        const prefixedSibling = registry.beginTurn('room:1:sub', 'ai-1');

        expect(second.epoch).toBeGreaterThan(first.epoch);
        expect(registry.isCurrentTurn('room:1', 'ai-1', first.epoch)).toBe(false);
        expect(registry.isCurrentTurn('room:1', 'ai-1', second.epoch)).toBe(true);
        expect(first.signal.aborted).toBe(true);
        expect(first.signal.reason).toBe('superseded_turn');
        expect(registry.finishTurn('room:1', 'ai-1', first.controller)).toBe(false);
        expect(second.signal.aborted).toBe(false);
        expect(registry.size).toBe(2);

        // Aborting 'room' or 'room:1' must never collide with 'room:1:sub'.
        expect(registry.abortChatTurns('room')).toBe(0);
        expect(registry.abortChatTurns('room:1')).toBe(1);
        expect(second.signal.aborted).toBe(true);
        expect(second.signal.reason).toBe('chat_reset');
        expect(prefixedSibling.signal.aborted).toBe(false);

        registry.abortAllTurns();
        expect(prefixedSibling.signal.aborted).toBe(true);
        expect(prefixedSibling.signal.reason).toBe('engine_destroyed');
        expect(registry.size).toBe(0);
    });

    it('propagates AbortSignal to both memory-extraction and SSE chat stream, cancelling cleanly on clearChatMessages', async () => {
        let cancelCalled = false;
        let releaseStreamRead;
        const streamReadGate = new Promise((resolve) => {
            releaseStreamRead = resolve;
        });

        aiClientMocks.post.mockImplementation(async (_endpoint, body, opts) => {
            expect(opts?.signal).toBeInstanceOf(AbortSignal);
            if (!body?.stream) {
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => 'application/json' },
                    json: async () => ({
                        choices: [{ message: { content: '{"facts":[]}' } }],
                    }),
                };
            }
            return {
                ok: true,
                status: 200,
                headers: { get: () => 'text/event-stream' },
                body: {
                    getReader: () => ({
                        read: async () => {
                            await streamReadGate;
                            return { done: true, value: undefined };
                        },
                        cancel: vi.fn(async () => {
                            cancelCalled = true;
                            releaseStreamRead();
                        }),
                    }),
                },
            };
        });

        const engine = new ChatEngine();
        engine.personas = [
            {
                id: 'ai-1',
                name: 'Luna',
                readDelay: { min: 0, max: 0 },
                responseDelay: { min: 0, max: 0 },
            },
        ];
        engine.chats = [
            {
                id: 'chat-1',
                name: 'Luna',
                participants: ['user-me', 'ai-1'],
                messages: [{ id: 'm0', senderId: 'ai-1', content: 'x'.repeat(600), timestamp: new Date().toISOString() }],
                polls: [],
            },
        ];
        engine.aiPipeline._wait = (_ms, signal) => {
            if (signal?.aborted) {
                return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            }
            return Promise.resolve();
        };

        const sendResult = engine.sendMessage('chat-1', 'I live in Singapore and please stream an answer');
        expect(sendResult?.success).toBe(true);

        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(aiClientMocks.post).toHaveBeenCalledTimes(2);

        engine.clearChatMessages('chat-1');
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(cancelCalled).toBe(true);
        expect(engine.chats[0].messages).toEqual([]);
        expect(engine.typingIndicators['chat-1']).toBeUndefined();
        expect(engine.editingIndicators['chat-1']).toBeUndefined();
        engine.destroy();
    });

    it('reports cancelled with aborted=true when callAI receives an already-aborted signal', async () => {
        const controller = new AbortController();
        controller.abort('user_cancelled');
        let reported = null;
        const result = await callAI([{ role: 'user', content: 'hi' }], {
            signal: controller.signal,
            onError: (details) => {
                reported = details;
            },
        });
        expect(result).toBeNull();
        expect(reported).toEqual({ code: 'cancelled', aborted: true });
        expect(aiClientMocks.post).not.toHaveBeenCalled();
    });

    it('guards IndexedDB hydration against generation changes during saveChats microtasks', async () => {
        let generationCurrent = true;
        let mutated = false;
        const storageSet = vi.fn();
        const chatStorage = {
            migrateFromLocalStorage: vi.fn(async () => {}),
            loadChats: vi.fn(async () => [
                {
                    id: 'chat-old',
                    name: 'Old',
                    participants: ['user-me', 'ai-1'],
                    messages: [],
                },
            ]),
            saveChats: vi.fn(async () => {
                generationCurrent = false;
            }),
        };

        mutated = true;
        const outcome = await hydrateChatsFromIndexedDB({
            chatStorage,
            storage: { set: storageSet },
            isCurrentGeneration: () => generationCurrent,
            hasConcurrentMutation: () => mutated,
            getCurrentChats: () => [
                { id: 'chat-new', name: 'New', participants: ['user-me', 'ai-1'], messages: [] },
            ],
            personas: [{ id: 'ai-1', name: 'Luna' }],
        });
        expect(outcome).toEqual({ status: 'aborted', chats: null });
    });

    it('suppresses blank bubbles on schedule-only replies and redacts tool error credentials with default abort predicates', async () => {
        const sentMessages = [];
        const schedules = [];
        const typingEvents = [];
        const fakePipeline = {
            callbacks: {
                onMessage: (_c, text) => sentMessages.push(text),
                onSchedule: (_c, _ai, mins) => schedules.push(mins),
                onTyping: (_c, _id, active) => typingEvents.push(active),
                onToolStart: () => 'tool-msg-1',
                onToolEnd: vi.fn(),
            },
            _sleep: async () => {},
            _random: () => 0,
        };
        await deliverFinalResponse(fakePipeline, 'chat-1', { id: 'ai-1' }, '[SCHEDULE:10] [SCHEDULE:25]');
        expect(schedules).toEqual([25]);
        expect(sentMessages).toEqual([]);
        expect(typingEvents.at(-1)).toBe(false);

        const unauthorizedOutcome = await executeAuthorizedToolCall(
            fakePipeline,
            'chat-1',
            { id: 'ai-1', tools: [] },
            'web_search',
            { query: 'Bearer secret_token_123456789' }
        );
        expect(unauthorizedOutcome.ok).toBe(false);
        expect(fakePipeline.callbacks.onToolEnd).toHaveBeenCalledOnce();
    });

    it('builds pure message appends, custom currentUserId admins, no-op deletes, and reused direct chats deterministically', () => {
        const baseChat = {
            id: 'chat-1',
            name: 'Luna',
            updatedAt: '2026-12-20T00:00:00.000Z',
            participants: ['user-me', 'ai-1'],
            messages: [
                { id: 'err-1', type: 'ai_error', senderId: 'ai-1', content: 'err', timestamp: '2026-12-19T00:00:00.000Z' },
            ],
        };
        const unchangedDelete = buildDeletedMessageChatUpdate(baseChat, 'non-existent');
        expect(unchangedDelete.updatedAt).toBe('2026-12-20T00:00:00.000Z');

        const createdCustom = resolveOrCreateChatRecord([], {
            name: 'Group',
            participantIds: ['ai-1', 'ai-2'],
            currentUserId: 'actor-custom',
        });
        expect(createdCustom.mode).toBe('create');
        expect(createdCustom.chat.admins).toEqual(['actor-custom']);

        const busy = prepareAppendedMessageChatUpdate({
            chat: baseChat,
            content: 'Hi',
            senderId: 'user-me',
            personas: [],
            cleanMessageContent: (s) => s,
            cleanPersonaMessageContent: (s) => s,
            isAIResponding: true,
        });
        expect(busy).toEqual({ status: 'busy', response: { success: false, error: 'ai_busy' } });

        const appended = prepareAppendedMessageChatUpdate({
            chat: baseChat,
            content: '  Hello there  ',
            senderId: 'user-me',
            personas: [],
            cleanMessageContent: (s) => s,
            cleanPersonaMessageContent: (s) => s,
            isAIResponding: false,
        });
        expect(appended.status).toBe('appended');
        expect(appended.updatedChat.messages).toHaveLength(1);
        expect(appended.updatedChat.messages[0].content).toBe('Hello there');

        const bookmark = resolveBookmarkRecord(
            [appended.updatedChat],
            [{ id: 'ai-1', name: 'Luna' }],
            'chat-1',
            appended.newMessage.id
        );
        expect(bookmark.ok).toBe(true);
        expect(bookmark.payload.senderName).toBe('You');

        const reused = resolveOrCreateChatRecord(
            [{ id: 'chat-1', name: 'New Chat', avatar: null, participants: ['user-me', 'ai-1'], messages: [] }],
            {
                name: 'Luna',
                participantIds: ['ai-1'],
                avatar: '/luna.png',
                personas: [{ id: 'ai-1', name: 'Luna' }],
            }
        );
        expect(reused).toEqual({
            mode: 'reuse',
            chatId: 'chat-1',
            updates: { avatar: '/luna.png', name: 'Luna' },
        });
    });
});
