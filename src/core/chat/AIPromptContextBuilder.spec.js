import { describe, expect, it, vi, beforeEach } from 'vitest';

const memoryMocks = vi.hoisted(() => ({
    buildMemoryBlock: vi.fn(),
    buildGroupContextBlock: vi.fn(),
    extractMemoriesAsync: vi.fn(),
}));

vi.mock('../memory/MemoryInjector', () => ({
    buildMemoryBlock: memoryMocks.buildMemoryBlock,
    buildGroupContextBlock: memoryMocks.buildGroupContextBlock,
}));

vi.mock('../memory/ContextCompressor', () => ({
    extractMemoriesAsync: memoryMocks.extractMemoriesAsync,
}));

import {
    assembleTurnMemoryAndGroupBlocks,
    buildTurnSystemPrompt,
    compactHistoryContent,
    createAbortError,
    detectLatestUserLanguage,
    prepareConversationHistory,
    resolveOutputTokenLimit,
    waitWithAbort,
    wantsBriefResponse,
    wantsLongForm,
} from './AIPromptContextBuilder';

describe('AIPromptContextBuilder', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        memoryMocks.buildMemoryBlock.mockResolvedValue('MEMORY: likes oolong tea');
        memoryMocks.buildGroupContextBlock.mockReturnValue('GROUP: recent topic');
        memoryMocks.extractMemoriesAsync.mockResolvedValue(undefined);
    });

    it('resolves waitWithAbort normally and rejects immediately or mid-timer on AbortSignal', async () => {
        await expect(waitWithAbort(5)).resolves.toBeUndefined();

        const preAborted = new AbortController();
        preAborted.abort('already_stopped');
        await expect(waitWithAbort(50, preAborted.signal)).rejects.toMatchObject({
            name: 'AbortError',
            message: 'already_stopped',
        });

        const inFlight = new AbortController();
        const customError = createAbortError(new Error('custom abort'));
        setTimeout(() => inFlight.abort(customError), 5);
        await expect(waitWithAbort(5_000, inFlight.signal)).rejects.toBe(customError);
    });

    it('computes token budgets and negated brief / long-form heuristics accurately', () => {
        expect(wantsBriefResponse('请一句话回答')).toBe(true);
        expect(wantsBriefResponse('不要简短，请把原因讲透')).toBe(false);
        expect(wantsLongForm('请给出详细的完整方案')).toBe(true);

        const socialAI = { id: 'ai-1', agentType: 'social-companion' };
        const coderAI = { id: 'agent-coder', agentType: 'task-specialist' };
        expect(resolveOutputTokenLimit(socialAI, 'hello')).toBe(1600);
        expect(resolveOutputTokenLimit(socialAI, '请简短回答')).toBe(1000);
        expect(resolveOutputTokenLimit(socialAI, '请详细展开分析')).toBe(3000);
        expect(resolveOutputTokenLimit(coderAI, 'ok')).toBe(6144);
        expect(resolveOutputTokenLimit(coderAI, 'brief')).toBe(1000);
    });

    it('detects latest user language and compacts media/poll history under char budgets', () => {
        expect(detectLatestUserLanguage([])).toBeNull();
        expect(detectLatestUserLanguage([{ senderId: 'user-me', content: '12345 !!!' }])).toBeNull();
        expect(detectLatestUserLanguage([{ senderId: 'user-me', content: '你好 world' }])).toBe('zh');
        expect(detectLatestUserLanguage([{ senderId: 'user-me', content: 'Hello dear friend' }])).toBe('en');

        expect(compactHistoryContent('[IMG:data:image/png;base64,abc]')).toBe('[Image shared in chat]');
        expect(compactHistoryContent('[STICKER:wave]')).toBe('[Sticker shared in chat]');
        expect(compactHistoryContent('[GIFT:rose]')).toBe('[Gift shared in chat]');
        expect(compactHistoryContent('[RED_PACKET:88]')).toBe('[Red packet shared in chat]');

        const history = prepareConversationHistory(
            [
                { senderId: 'ai-1', content: 'Welcome back!' },
                { senderId: 'user-me', content: '[POLL:p1]' },
                { senderId: 'user-me', content: 'x'.repeat(180) },
            ],
            [{ id: 'ai-1', name: 'Luna' }],
            false,
            '',
            [{ id: 'p1', question: 'Tea or coffee?', options: [{ text: 'Tea' }, { text: 'Coffee' }] }],
            true,
            { maxHistoryMessages: 10, maxHistoryChars: 240 }
        );

        expect(history[0]).toEqual({ role: 'user', content: '[Previous chat context]' });
        expect(history.some((m) => m.content.includes('Tea or coffee?'))).toBe(true);
    });

    it('retrieves memory block strictly before capturing the current user turn', async () => {
        const callOrder = [];
        memoryMocks.buildMemoryBlock.mockImplementation(async () => {
            callOrder.push('buildMemoryBlock');
            return 'MEMORY: prior fact';
        });
        memoryMocks.extractMemoriesAsync.mockImplementation(async () => {
            callOrder.push('extractMemoriesAsync');
            throw new Error('storage full');
        });
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const controller = new AbortController();
        const blocks = await assembleTurnMemoryAndGroupBlocks(
            { id: 'ai-1', name: 'Luna' },
            { id: 'm1', senderId: 'user-me', content: 'My cat is named Mochi' },
            [{ id: 'g1', content: 'hi' }],
            [{ id: 'ai-1', name: 'Luna' }],
            controller.signal
        );

        expect(callOrder).toEqual(['buildMemoryBlock', 'extractMemoriesAsync']);
        expect(memoryMocks.extractMemoriesAsync).toHaveBeenCalledWith(
            [{ id: 'm1', senderId: 'user-me', content: 'My cat is named Mochi' }],
            'ai-1',
            'Luna',
            { signal: controller.signal }
        );
        expect(blocks).toEqual({
            memoryBlock: 'MEMORY: prior fact',
            groupBlock: 'GROUP: recent topic',
        });
        warnSpy.mockRestore();
    });

    it('builds system prompts with specialist gating, unverified current-info warnings, and group silence rules', () => {
        const socialPrompt = buildTurnSystemPrompt(
            { id: 'ai-1', name: 'Luna', personality: 'warm', style: 'casual' },
            {
                intimacyLevel: 4,
                mood: { promptHint: 'cheerful' },
                latestUserLanguage: 'zh',
                latestUserText: '今天最新的汇率政策是什么？',
                plannedToolName: null,
            },
            'MEMORY: tea',
            'GROUP: active'
        );
        expect(socialPrompt).toContain('RELATIONSHIP: close friend');
        expect(socialPrompt).toContain('CURRENT MOOD: cheerful');
        expect(socialPrompt).toContain('For time-sensitive facts without retrieved evidence');
        expect(socialPrompt).toContain('[SILENCE]');

        const specialistPrompt = buildTurnSystemPrompt(
            { id: 'agent-coder', name: 'Coder', agentType: 'task-specialist', systemPrompt: 'You are Coder.' },
            {
                intimacyLevel: 5,
                mood: { promptHint: 'playful' },
                latestUserLanguage: 'en',
                latestUserText: 'Explain closures in detail',
                plannedToolName: 'search_docs',
            },
            '',
            ''
        );
        expect(specialistPrompt).not.toContain('RELATIONSHIP:');
        expect(specialistPrompt).not.toContain('CURRENT MOOD:');
        expect(specialistPrompt).not.toContain('[SILENCE]');
        expect(specialistPrompt).toContain('Reply in English');
    });
});
