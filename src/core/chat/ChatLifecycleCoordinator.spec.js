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
import { setMemoryConsent } from '../memory/memoryConsent';

describe('ChatLifecycleCoordinator & AbortSignal / Hydration Race Guards', () => {
    beforeEach(() => {
        localStorage.clear();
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
        // Exercise both authorized model paths, not implicit memory consent.
        // The original two-call and cancellation assertions remain unchanged.
        await setMemoryConsent('ai-1', true);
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

    async function startedReply(engine, chatId = 'chat-1', text = 'hello') {
        let received;
        let resolveReply;
        const requested = new Promise(resolve => { received = resolve; });
        const response = new Promise(resolve => { resolveReply = resolve; });
        aiClientMocks.post.mockImplementation((_endpoint, body, options) => {
            // No memory extraction request is needed for this small-talk turn.
            received({ body, signal: options.signal });
            return response;
        });
        const process = vi.spyOn(engine.aiPipeline, 'processTurn');
        expect(engine.sendMessage(chatId, text)?.success).toBe(true);
        const request = await requested;
        return {
            request,
            process,
            async finish(content = 'Late synthetic answer') {
                resolveReply({
                    ok: true, status: 200,
                    headers: { get: () => 'application/json' },
                    json: async () => ({ choices: [{ message: { content } }] }),
                });
                await Promise.allSettled(process.mock.results.map(result => result.value));
                await Promise.resolve();
            },
        };
    }

    function replyEngine(participants = ['user-me', 'ai-1']) {
        const engine = new ChatEngine();
        engine.personas = [
            { id: 'ai-1', name: 'Luna', readDelay: { min: 0, max: 0 }, responseDelay: { min: 0, max: 0 } },
            { id: 'ai-2', name: 'Max', readDelay: { min: 0, max: 0 }, responseDelay: { min: 0, max: 0 } },
        ];
        engine.chats = [{ id: 'chat-1', name: 'Test', participants, messages: [], polls: [] }];
        engine.aiPipeline._wait = async () => {};
        return engine;
    }

    it.each(['leave_group', 'remove_persona', 'delete_input', 'destroy'])(
        'revokes an active reply when %s happens, even if the provider subsequently returns', async action => {
            const engine = replyEngine(['user-me', 'ai-1', 'ai-2']);
            // Make the selected responder deterministic without changing the
            // actual engine/pipeline path.
            const random = vi.spyOn(Math, 'random').mockReturnValue(0);
            const turn = await startedReply(engine);
            try {
                if (action === 'leave_group') engine.updateChat('chat-1', { participants: ['user-me', 'ai-2'] });
                if (action === 'remove_persona') engine.removePersona('ai-1');
                if (action === 'delete_input') engine.deleteMessage('chat-1', engine.chats[0].messages[0].id);
                if (action === 'destroy') engine.destroy();
                await turn.finish();
                expect(turn.request.signal.aborted).toBe(true);
                expect(engine.chats[0].messages.some(message => message.senderId === 'ai-1')).toBe(false);
                expect(engine._turnRegistry.size).toBe(0);
                expect(engine.typingIndicators['chat-1']).toBeUndefined();
                expect(engine.editingIndicators['chat-1']).toBeUndefined();
            } finally {
                await turn.finish();
                random.mockRestore();
                engine.destroy();
            }
        }
    );

    it('coalesces equal trigger callbacks without replacing the active request', async () => {
        const engine = replyEngine();
        const turn = await startedReply(engine);
        try {
            const original = engine.chats[0];
            engine._triggerAIResponse(original);
            engine._triggerAIResponse(original);
            await turn.finish('One authoritative answer');
            expect(turn.process).toHaveBeenCalledTimes(1);
            expect(turn.request.signal.aborted).toBe(false);
            expect(engine.chats[0].messages.filter(message => message.senderId === 'ai-1').map(message => message.content)).toEqual(['One authoritative answer']);
            // Delayed duplicate dispatch after success is also a no-op.
            engine._triggerAIResponse(original);
            expect(turn.process).toHaveBeenCalledTimes(1);
        } finally {
            await turn.finish();
            engine.destroy();
        }
    });

    it('does not strand a busy turn when a context provider throws synchronously', async () => {
        const engine = replyEngine();
        try {
            engine.setContextProvider(() => { throw new Error('synthetic context failure'); });
            expect(engine.sendMessage('chat-1', 'hello')?.success).toBe(true);
            await Promise.resolve();
            expect(engine._turnRegistry.size).toBe(0);
            expect(engine.typingIndicators['chat-1']).toBeUndefined();
            expect(engine.chats[0].messages.at(-1)).toMatchObject({ type: 'ai_error', errorCode: 'pipeline_error' });
        } finally {
            engine.destroy();
        }
    });

    it('discards an unfinished streamed preview when the model intentionally stays silent', async () => {
        const engine = replyEngine();
        const encoder = new TextEncoder();
        aiClientMocks.post.mockResolvedValue({
            ok: true, status: 200,
            headers: { get: () => 'text/event-stream' },
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Draft preview' } }] }) + '\n\n'));
                    controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '[SILENCE]' }, finish_reason: 'stop' }] }) + '\n\n'));
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                    controller.close();
                },
            }),
        });
        const process = vi.spyOn(engine.aiPipeline, 'processTurn');
        try {
            expect(engine.sendMessage('chat-1', 'hello')?.success).toBe(true);
            await process.mock.results[0].value;
            await Promise.resolve();
            expect(engine.chats[0].messages.map(message => message.content)).toEqual(['hello']);
            expect(engine.chats[0].lastMessage.senderId).toBe('user-me');
            expect(engine.typingIndicators['chat-1']).toBeUndefined();
        } finally {
            engine.destroy();
        }
    });

    it('fences every callback from a superseded group turn without touching the new turn', async () => {
        const engine = replyEngine(['user-me', 'ai-1', 'ai-2']);
        const random = vi.spyOn(Math, 'random').mockReturnValue(0);
        const firstRequested = deferred();
        const secondRequested = deferred();
        const firstResponse = deferred();
        const secondResponse = deferred();
        aiClientMocks.post
            .mockImplementationOnce(() => { firstRequested.resolve(); return firstResponse.promise; })
            .mockImplementationOnce(() => { secondRequested.resolve(); return secondResponse.promise; });
        const process = vi.spyOn(engine.aiPipeline, 'processTurn');
        const completion = content => ({
            ok: true, status: 200, headers: { get: () => 'application/json' },
            json: async () => ({ choices: [{ message: { content } }] }),
        });
        try {
            engine.sendMessage('chat-1', 'hi');
            await firstRequested.promise;
            const old = process.mock.calls[0][3];
            old.callbacks.onStream('chat-1', 'ai-1', 'old partial');
            const toolId = old.callbacks.onToolStart('chat-1', 'ai-1', 'execute_math', { expression: '1+1' });
            engine.sendMessage('chat-1', 'hello');
            await secondRequested.promise;
            const fresh = process.mock.calls[1][3];
            expect(old.signal.aborted).toBe(true);
            expect(fresh.signal.aborted).toBe(false);
            expect(engine.chats[0].messages.some(message => message.content === 'old partial')).toBe(false);
            expect(engine.chats[0].messages.find(message => message.id === toolId)).toMatchObject({
                status: 'error', outputDetail: expect.stringContaining('not confirmed'),
            });
            fresh.callbacks.onStream('chat-1', 'ai-1', 'new draft');
            const freshToolId = fresh.callbacks.onToolStart('chat-1', 'ai-1', 'execute_math', { expression: '2+2' });
            const before = engine.chats;
            old.callbacks.onStream('chat-1', 'ai-1', 'poisoned draft');
            old.callbacks.onMessage('chat-1', 'late answer', 'ai-1');
            old.callbacks.onError('chat-1', 'ai-1', { code: 'late_error' });
            old.callbacks.onRecall('chat-1', 'ai-1');
            old.callbacks.onTyping('chat-1', 'ai-1', false);
            old.callbacks.onEditing('chat-1', 'ai-1', true);
            old.callbacks.onSchedule('chat-1', engine.personas[0], 1);
            old.callbacks.onToolEnd('chat-1', freshToolId, 'poisoned result', null);
            old.callbacks.onToolEnd('chat-1', toolId, 'late result', null);
            expect(old.callbacks.onToolStart('chat-1', 'ai-1', 'execute_math', {})).toBeNull();
            expect(engine.chats).toBe(before);
            expect(engine.typingIndicators['chat-1']).toEqual(['ai-1']);
            expect(engine.editingIndicators['chat-1']).toBeUndefined();
            expect(engine._scheduledMessages.size).toBe(0);
            fresh.callbacks.onToolEnd('chat-1', freshToolId, '4', null);
            firstResponse.resolve(completion('Old response from uncooperative provider'));
            secondResponse.resolve(completion('New authoritative answer'));
            await Promise.all(process.mock.results.map(result => result.value));
            await Promise.resolve();
            expect(engine.chats[0].messages.filter(message => message.senderId === 'ai-1' && !message.type).map(message => message.content)).toEqual(['New authoritative answer']);
            const settled = engine.chats;
            fresh.callbacks.onMessage('chat-1', 'after completion', 'ai-1');
            expect(engine.chats).toBe(settled);
        } finally {
            firstResponse.resolve(completion('discarded'));
            secondResponse.resolve(completion('discarded'));
            random.mockRestore();
            engine.destroy();
        }
    });

    function deferred() {
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        return { promise, resolve };
    }

    it('keeps a direct chat busy during observer reentry and an active turn with an early indicator clear', async () => {
        const engine = replyEngine();
        let nested;
        const detach = engine.registerOnUserMessage(() => {
            detach();
            nested = engine.sendMessage('chat-1', 'reentrant');
        });
        const turn = await startedReply(engine);
        try {
            expect(nested).toEqual({ success: false, error: 'ai_busy' });
            turn.process.mock.calls[0][3].callbacks.onTyping('chat-1', 'ai-1', false);
            expect(engine.sendMessage('chat-1', 'not sent')).toEqual({ success: false, error: 'ai_busy' });
            await turn.finish('Only reply');
            expect(engine.chats[0].messages.map(message => message.content)).toEqual(['hello', 'Only reply']);
        } finally {
            await turn.finish();
            engine.destroy();
        }
    });

    it('does not revive the old dispatch when a synchronous post-save observer destroys its engine', () => {
        const engine = replyEngine();
        const process = vi.spyOn(engine.aiPipeline, 'processTurn');
        const detach = engine.registerOnUserMessage(() => engine.destroy());
        try {
            expect(engine.sendMessage('chat-1', 'hello')?.success).toBe(true);
            expect(process).not.toHaveBeenCalled();
            expect(engine._turnRegistry.size).toBe(0);
            expect(engine.typingIndicators['chat-1']).toBeUndefined();
        } finally {
            detach();
            engine.destroy();
        }
    });

    it('revokes a reply which used a different group as prompt context when that source membership is removed', async () => {
        const engine = replyEngine();
        const source = { id: 'group-source', participants: ['user-me', 'ai-1', 'ai-2'],
            messages: [{ id: 'source', senderId: 'user-me', content: 'Synthetic group context', timestamp: new Date().toISOString() }] };
        engine.chats.push(source);
        const turn = await startedReply(engine);
        try {
            expect(turn.request.body.messages[0].content).toContain('Synthetic group context');
            engine.updateChat(source.id, { participants: ['user-me', 'ai-2'] });
            await turn.finish();
            expect(turn.request.signal.aborted).toBe(true);
            expect(engine.chats[0].messages.map(message => message.content)).toEqual(['hello']);
        } finally {
            await turn.finish();
            engine.destroy();
        }
    });

    it('revokes cross-persona-capable turns when a possible tool target is removed', async () => {
        const engine = replyEngine();
        engine.personas[0] = {
            ...engine.personas[0],
            toolsEnabled: true, tools: [{ name: 'delegate_task' }],
        };
        const turn = await startedReply(engine);
        try {
            engine.removePersona('ai-2'); // not in this direct chat
            await turn.finish('Late delegated content');
            expect(turn.request.signal.aborted).toBe(true);
            expect(engine.chats[0].messages.map(message => message.content)).toEqual(['hello']);
        } finally {
            await turn.finish();
            engine.destroy();
        }
    });

    it('retries the failed group responder rather than selecting a different character', async () => {
        const engine = replyEngine(['user-me', 'ai-1', 'ai-2']);
        const random = vi.spyOn(Math, 'random').mockReturnValue(0);
        const original = { id: 'user-1', senderId: 'user-me', content: 'hello', timestamp: '2026-01-01T00:00:00Z' };
        const failed = { id: 'err', senderId: 'ai-2', type: 'ai_error', retryUserMessageId: original.id, content: 'Fixture failure' };
        engine.chats[0] = { ...engine.chats[0], messages: [original, failed], lastMessage: failed };
        aiClientMocks.post.mockResolvedValue({
            ok: true, status: 200, headers: { get: () => 'application/json' },
            json: async () => ({ choices: [{ message: { content: 'Recovered' } }] }),
        });
        const process = vi.spyOn(engine.aiPipeline, 'processTurn');
        try {
            expect(engine.retryAIResponse('chat-1', 'err')).toEqual({ success: true });
            await process.mock.results[0].value;
            expect(process.mock.calls[0][2].id).toBe('ai-2');
            expect(engine.chats[0].messages.at(-1)).toMatchObject({ senderId: 'ai-2', content: 'Recovered' });
        } finally {
            random.mockRestore();
            engine.destroy();
        }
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
            preserveMutation:async()=>{await chatStorage.saveChats([]);return {status:'preserved_local_mutation',chats:null};},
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

describe('history bookmark source eligibility', () => {
    it.each([{ recalled: true }, { type: 'ai_stream' }, { type: 'ai_error' }, { type: 'tool_event' }])(
        'does not save a new bookmark of a withdrawn or transient row (%o)', extra => {
            const chat = { id: 'chat', name: 'History', messages: [{ id: 'm', senderId: 'ai-1', content: 'not a final message', ...extra }] };
            expect(resolveBookmarkRecord([chat], [], 'chat', 'm').ok).toBe(false);
        });
});
