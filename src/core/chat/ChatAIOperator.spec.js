import { describe, expect, it } from 'vitest';
import {
    applyAIStreamUpdate,
    buildAIErrorChatUpdate,
    cleanPersonaMessageContent,
    collectRecentGroupMessages,
    completeToolEventChatUpdate,
    createToolEventMessage,
    deriveChatTitle,
    finalizeAIStreamMessage,
    prepareAIRetryChatUpdate,
    recallLatestAIMessage,
    selectTurnResponder,
    settleReplyArtifacts,
    updateIndicatorMap,
} from './ChatAIOperator';

describe('ChatAIOperator', () => {
    it('strips repeated speaker prefixes in English and Chinese while cleaning markers', () => {
        const persona = { id: 'ai-1', name: 'Luna', name_zh: '露娜' };
        const cleaned = cleanPersonaMessageContent(
            '**Luna:** 露娜：Luna: 你好呀！',
            persona,
            (s) => s.replace(/\[SILENCE\]/g, '').trim()
        );
        expect(cleaned).toBe('你好呀！');
    });

    it('derives concise chat titles for Chinese and English prompts', () => {
        expect(deriveChatTitle('### 请帮我写一段快排算法并分析时间复杂度，谢谢！')).toBe(
            '请帮我写一段快排算法并分析时间复杂度…'
        );
        expect(deriveChatTitle('Explain how React Fiber reconciles concurrent updates cleanly')).toBe(
            'Explain how React Fiber reconciles concurrent'
        );
    });

    it('updates ephemeral indicator maps immutably and deletes empty chat keys', () => {
        const added = updateIndicatorMap({}, 'chat-1', 'ai-1', true);
        expect(added).toEqual({ 'chat-1': ['ai-1'] });
        const removed = updateIndicatorMap(added, 'chat-1', 'ai-1', false);
        expect(removed).toEqual({});
    });

    it('applies streaming chunks and finalizes ephemeral ai_stream messages cleanly', () => {
        const initial = { id: 'chat-1', messages: [], lastMessage: null, updatedAt: 't0' };
        const streamed = applyAIStreamUpdate(initial, 'ai-1', '部分回复', '2026-12-04T00:00:00.000Z');
        expect(streamed.messages).toHaveLength(1);
        expect(streamed.messages[0]).toMatchObject({
            type: 'ai_stream',
            status: 'streaming',
            content: '部分回复',
        });

        const finalized = finalizeAIStreamMessage(streamed, 'ai-1', '完整回复', '2026-12-04T00:00:02.000Z');
        expect(finalized.mode).toBe('finalized');
        expect(finalized.chat.messages[0].type).toBeUndefined();
        expect(finalized.chat.messages[0]).toMatchObject({
            status: 'sent',
            content: '完整回复',
        });
    });

    it('replaces streaming message with deduplicated retryable error and validates retry freshness', () => {
        const chat = {
            id: 'chat-1',
            messages: [
                { id: 'u-1', senderId: 'user-me', content: 'hi', timestamp: '2026-12-04T00:00:00.000Z' },
                { id: 's-1', senderId: 'ai-1', type: 'ai_stream', content: '...' },
            ],
        };
        const errored = buildAIErrorChatUpdate(chat, 'ai-1', {
            code: 'response_truncated',
            language: 'en',
            userMessageId: 'u-1',
        });
        expect(errored.messages).toHaveLength(2);
        expect(errored.messages[1].type).toBe('ai_error');
        expect(
            buildAIErrorChatUpdate(errored, 'ai-1', { code: 'response_truncated', userMessageId: 'u-1' })
        ).toBeNull();

        const errorId = errored.messages[1].id;
        const retried = prepareAIRetryChatUpdate(errored, errorId);
        expect(retried.ok).toBe(true);
        expect(retried.chat.messages).toHaveLength(1);
        expect(retried.chat.lastMessage.id).toBe('u-1');

        const stale = prepareAIRetryChatUpdate(
            {
                ...errored,
                messages: [
                    ...errored.messages,
                    { id: 'u-2', senderId: 'user-me', content: 'moved on', timestamp: '2026-12-04T00:01:00.000Z' },
                ],
            },
            errorId
        );
        expect(stale).toEqual({ ok: false, error: 'turn_is_stale' });
    });

    it('does not persist or promote a preview, and preserves completed tool receipts', () => {
        const user = { id: 'u', senderId: 'user-me', content: 'hi', timestamp: '2026-01-01T00:00:00Z' };
        const partial = { id: 'preview', senderId: 'ai-1', type: 'ai_stream', content: 'draft', status: 'streaming' };
        const pending = { id: 'pending', senderId: 'ai-1', type: 'tool_event', content: '', status: 'loading' };
        const completed = { id: 'completed', senderId: 'ai-1', type: 'tool_event', content: '', status: 'success' };
        const chat = { messages: [user, partial, pending, completed], lastMessage: partial, pinnedMessages: [partial.id, user.id] };
        const snapshot = settleReplyArtifacts(chat, null, false);
        expect(snapshot.messages).toEqual([user, pending, completed]);
        expect(snapshot.lastMessage).toBe(user);
        expect(snapshot.pinnedMessages).toEqual([user.id]);
        expect(chat.messages).toHaveLength(4);
        const recovered = settleReplyArtifacts(snapshot);
        expect(recovered.messages[1]).toMatchObject({ status: 'error', outputDetail: expect.stringContaining('not confirmed') });
        expect(recovered.messages[2]).toBe(completed);
        expect(completeToolEventChatUpdate(recovered, pending.id, 'late', null)).toBeNull();
    });

    it('recalls latest un-recalled AI message, tracks tool duration, and routes group mentions', () => {
        const recalled = recallLatestAIMessage(
            {
                id: 'chat-1',
                messages: [
                    { id: 'm1', senderId: 'ai-1', content: 'first' },
                    { id: 'm2', senderId: 'ai-1', content: 'second', recalled: true },
                ],
            },
            'ai-1'
        );
        expect(recalled.messages[0].recalled).toBe(true);

        const toolMsg = createToolEventMessage('ai-1', 'execute_math', { expression: '2+2' }, '2026-12-04T00:00:00.000Z');
        const completed = completeToolEventChatUpdate(
            { id: 'chat-1', messages: [toolMsg] },
            toolMsg.id,
            'x'.repeat(520),
            null,
            '2026-12-04T00:00:01.500Z'
        );
        expect(completed.messages[0]).toMatchObject({
            status: 'success',
            durationMs: 1500,
        });
        expect(completed.messages[0].outputDetail).toHaveLength(498);

        const personas = [
            { id: 'ai-1', name: 'Luna', name_zh: '露娜' },
            { id: 'ai-2', name: 'Max', name_zh: '麦克斯' },
        ];
        const picked = selectTurnResponder(
            {
                participants: ['user-me', 'ai-1', 'ai-2'],
                lastMessage: { content: '@麦克斯 帮我看看' },
            },
            personas
        );
        expect(picked).toEqual({ responder: personas[1], isDirect: false });

        const recent = collectRecentGroupMessages(
            [
                {
                    id: 'group-1',
                    participants: ['user-me', 'ai-1', 'ai-2'],
                    messages: [{ id: 'g1', content: 'group note', timestamp: '2026-12-04T00:00:00.000Z' }],
                },
            ],
            'chat-1'
        );
        expect(recent).toHaveLength(1);
    });
});
