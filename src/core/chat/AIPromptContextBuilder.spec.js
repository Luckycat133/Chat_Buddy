import { describe, expect, it, vi, beforeEach } from 'vitest';
import { setMemoryConsent, rotateMemoryConsent } from '../memory/memoryConsent';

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
        localStorage.clear(); await setMemoryConsent('ai-1', true);
        const message = { id: 'm1', senderId: 'user-me', content: 'My cat is named Mochi', timestamp: Date.now() + 1000 };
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
            message,
            [{ id: 'g1', content: 'hi' }],
            [{ id: 'ai-1', name: 'Luna' }],
            controller.signal, { captureMessageId: 'm1' }
        );

        expect(callOrder).toEqual(['buildMemoryBlock', 'extractMemoriesAsync']);
        expect(memoryMocks.extractMemoriesAsync).toHaveBeenCalledWith(
            [message],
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

it('R28 an unconsented persona cannot read or learn memories; the ordinary group context still works', async () => {
    localStorage.clear();
    memoryMocks.buildMemoryBlock.mockClear(); memoryMocks.extractMemoriesAsync.mockClear();
    memoryMocks.buildGroupContextBlock.mockReturnValue('Group context');
    const message = { id: 'new', senderId: 'user-me', content: 'New text', timestamp: Date.now() };
    expect(await assembleTurnMemoryAndGroupBlocks({ id: 'ai-1', name: 'One' }, message, [], [], undefined, { captureMessageId: 'new' })).toEqual({ memoryBlock: '', groupBlock: 'Group context' });
    expect(memoryMocks.buildMemoryBlock).not.toHaveBeenCalled();
    expect(memoryMocks.extractMemoriesAsync).not.toHaveBeenCalled();
});
it('R28 a retry or old source does not reopen memory capture', async () => {
    localStorage.clear(); await setMemoryConsent('ai-1', true);
    memoryMocks.buildMemoryBlock.mockResolvedValue('Prior permitted memory');
    memoryMocks.extractMemoriesAsync.mockClear();
    const message = { id: 'old', senderId: 'user-me', content: 'Old text', timestamp: Date.now() - 86400000 };
    const ai = { id: 'ai-1', name: 'One' };
    await assembleTurnMemoryAndGroupBlocks(ai, message, [], []);
    await assembleTurnMemoryAndGroupBlocks(ai, message, [], [], undefined, { captureMessageId: 'old' });
    expect(memoryMocks.extractMemoriesAsync).not.toHaveBeenCalled();
});
it('R28 a group new-send reads only earlier memory and never launches a duplicate responder extraction', async () => {
    localStorage.clear(); await setMemoryConsent('ai-1', true);
    memoryMocks.buildMemoryBlock.mockResolvedValue('Previous memory');
    memoryMocks.extractMemoriesAsync.mockClear();
    const message = { id: 'group-new', senderId: 'user-me', content: 'New group text', timestamp: Date.now() + 1000 };
    await assembleTurnMemoryAndGroupBlocks({ id: 'ai-1', name: 'One' }, message, [], [], undefined,
        { captureMessageId: message.id, isGroupChat: true });
    expect(memoryMocks.buildMemoryBlock).toHaveBeenCalledWith('ai-1', { recentUserText: message.content, beforeTimestamp: message.timestamp });
    expect(memoryMocks.extractMemoriesAsync).not.toHaveBeenCalled();
});
it('R28 an already-built prior memory block is discarded when a consent epoch changes during capture', async () => {
    localStorage.clear(); await setMemoryConsent('ai-1', true);
    memoryMocks.buildMemoryBlock.mockResolvedValue('Old remembered fact');
    let release;
    memoryMocks.extractMemoriesAsync.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const message = { id: 'new', senderId: 'user-me', content: 'New text', timestamp: Date.now() + 1000 };
    const pending = assembleTurnMemoryAndGroupBlocks({ id: 'ai-1', name: 'One' }, message, [], [], undefined, { captureMessageId: 'new' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    rotateMemoryConsent('ai-1');
    release();
    expect((await pending).memoryBlock).toBe('');
});
