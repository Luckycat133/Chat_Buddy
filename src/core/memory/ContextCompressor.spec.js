import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    saveFact: vi.fn(),
    getFactsByCharacter: vi.fn(),
    callAI: vi.fn(),
}));

vi.mock('./MemoryStore', () => ({
    memoryStore: {
        saveFact: mocks.saveFact,
        getFactsByCharacter: mocks.getFactsByCharacter,
    },
}));

vi.mock('../../features/chat/services/chatService', () => ({
    callAI: mocks.callAI,
}));

import {
    compressContext,
    extractGroupMemoriesAsync as extractGroupImpl,
    extractLocalMemoryItems,
    extractMemoriesAsync as extractImpl,
} from './ContextCompressor';
import { setMemoryConsent, rotateMemoryConsent } from './memoryConsent';
const admitted = messages => messages.map((message, index) => ({ id: `test-source-${index}`, timestamp: Date.now() + 1000, ...message }));
const extractMemoriesAsync = (messages, ...args) => extractImpl(admitted(messages), ...args);
const extractGroupMemoriesAsync = (messages, ...args) => extractGroupImpl(admitted(messages), ...args);
beforeEach(async () => {
    localStorage.clear();
    await setMemoryConsent('ai-1', true);
    await setMemoryConsent('ai-2', true);
    mocks.saveFact.mockReset().mockResolvedValue('memory-id');
    mocks.getFactsByCharacter.mockReset().mockResolvedValue([]);
    mocks.callAI.mockReset().mockResolvedValue(null);
});


describe('ContextCompressor request-efficient memory', () => {
    beforeEach(() => {
        mocks.saveFact.mockReset();
        mocks.saveFact.mockResolvedValue('memory-id');
        mocks.getFactsByCharacter.mockReset();
        mocks.getFactsByCharacter.mockResolvedValue([]);
        mocks.callAI.mockReset();
        // Default: the AI path is unavailable, so every legacy assertion
        // below exercises the deterministic regex fallback.
        mocks.callAI.mockResolvedValue(null);
    });

    it('extracts durable natural user statements locally and skips ordinary small talk', () => {
        const items = extractLocalMemoryItems([
            { senderId: 'user-me', content: '我月底准备从杭州搬去厦门，带着叫豆包的橘猫。' },
            { senderId: 'ai-1', content: '路上注意安全。' },
            { senderId: 'user-me', content: '它最离不开蓝色小鱼玩具。' },
            { senderId: 'user-me', content: '今天天气还行。' },
        ]);

        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({ category: 'event', importance: expect.any(Number) });
        expect(items[0].fact).toContain('豆包');
        expect(items[0].fact).not.toContain('应该先准备什么');
        expect(items[1].fact).toContain('蓝色小鱼玩具');
    });

    it('does not store a transient task description as a user profile fact', () => {
        expect(extractLocalMemoryItems([
            { senderId: 'user-me', content: '我在做一个 React 搜索框，旧请求会覆盖新结果。' },
        ])).toEqual([]);
    });

    it('does not store a recall command as a new fact when it has no question mark', () => {
        expect(extractLocalMemoryItems([{
            senderId: 'user-me',
            content: '不要猜，请逐项告诉我名字、猫的玩具和工作日回家时间。',
        }])).toEqual([]);
    });

    it('keeps durable statements but never stores follow-up questions as facts', () => {
        const items = extractLocalMemoryItems([{
            senderId: 'user-me',
            content: '我计划下周第一次做公开演讲。我担心上台忘词。我习惯带绿色钢笔。你还记得我最担心什么吗？',
        }]);

        expect(items).toHaveLength(3);
        expect(items.map(item => item.fact).join(' ')).toContain('公开演讲');
        expect(items.map(item => item.fact).join(' ')).toContain('绿色钢笔');
        expect(items.map(item => item.fact).join(' ')).not.toContain('还记得');
        expect(items.map(item => item.fact).join(' ')).not.toContain('什么吗');
    });

    it('extracts every durable fact from realistic semicolon-separated Chinese', () => {
        const items = extractLocalMemoryItems([{
            senderId: 'user-me',
            content: '这关系到之后的安排：我叫林禾；9月14日从成都搬到苏州；会带一只叫栗子的黑猫；它最离不开黄色羽毛玩具；我工作日早上7点20出门、晚上6点40回家。',
        }]);
        const facts = items.map(item => item.fact).join('\n');

        expect(items).toHaveLength(5);
        expect(facts).toContain('林禾');
        expect(facts).toContain('成都搬到苏州');
        expect(facts).toContain('栗子的黑猫');
        expect(facts).toContain('黄色羽毛玩具');
        expect(facts).toContain('早上7点20');
    });

    it('persists memories through IndexedDB store only', async () => {
        const count = await extractMemoriesAsync([
            { senderId: 'user-me', content: '我喜欢女声、安静一点的歌。' },
        ], 'ai-1', 'Luna');

        expect(count).toBe(1);
        expect(mocks.saveFact).toHaveBeenCalledTimes(1);
        expect(mocks.saveFact).toHaveBeenCalledWith(
            'ai-1',
            expect.stringContaining('女声'),
            expect.any(Number),
            'preference',
            expect.objectContaining({ capture: expect.any(Object) }),
        );
    });

    it('keeps a long recent window and bounds older Chinese context summaries', () => {
        const messages = Array.from({ length: 70 }, (_, index) => ({
            id: `m-${index}`,
            senderId: index % 2 === 0 ? 'user-me' : 'ai-1',
            content: `第${index}条${'很长的中文内容'.repeat(40)}`,
        }));

        const result = compressContext(messages);

        expect(result.compressed).toBe(true);
        expect(result.recentMessages).toHaveLength(48);
        expect(result.summary.length).toBeLessThan(1500);
        expect(result.summary).toContain('Earlier user context');
        expect(result.recentMessages.at(-1).content).toContain('第69条');
    });

    it('does not compress an ordinary 48-message conversation', () => {
        const messages = Array.from({ length: 48 }, (_, index) => ({
            id: `m-${index}`,
            senderId: index % 2 === 0 ? 'user-me' : 'ai-1',
            content: `message-${index}`,
        }));

        expect(compressContext(messages)).toEqual({ compressed: false, messages });
    });

    it('shares group memories locally with every participant without model fan-out', async () => {
        const count = await extractGroupMemoriesAsync(
            [{ senderId: 'user-me', content: '我的猫叫豆包。' }],
            'group-1',
            [{ id: 'ai-1', name: 'Luna' }, { id: 'ai-2', name: 'Max' }],
        );

        expect(count).toBe(2);
        expect(mocks.saveFact).toHaveBeenCalledTimes(2);
        expect(mocks.saveFact.mock.calls.map((call) => call[0])).toEqual(['ai-1', 'ai-2']);
    });
});

describe('ContextCompressor optional AI extraction path', () => {
    beforeEach(() => {
        mocks.saveFact.mockReset();
        mocks.saveFact.mockResolvedValue('memory-id');
        mocks.getFactsByCharacter.mockReset();
        mocks.getFactsByCharacter.mockResolvedValue([]);
        mocks.callAI.mockReset();
    });

    it('skips both extraction paths for pure greetings (no provider call)', async () => {
        const count = await extractMemoriesAsync(
            [{ senderId: 'user-me', content: '你好呀！' }],
            'ai-1',
            'Luna',
        );

        expect(count).toBe(0);
        expect(mocks.callAI).not.toHaveBeenCalled();
        expect(mocks.saveFact).not.toHaveBeenCalled();
    });

    it('stores well-formed AI facts without falling back to the regex path', async () => {
        mocks.callAI.mockResolvedValue(JSON.stringify({
            facts: [
                { fact: '用户住在厦门', importance: 7, category: 'fact' },
                { fact: '用户养了一只叫豆包的橘猫', importance: 8, category: 'fact' },
                { fact: '', importance: 5 },
                { fact: '重复事实', importance: 3 },
                { fact: '重复事实', importance: 3 },
            ],
        }));

        const count = await extractMemoriesAsync(
            [{ senderId: 'user-me', content: '我最近搬到了厦门，养了只猫。' }],
            'ai-1',
            'Luna',
        );

        // Empty and duplicate AI facts are dropped, but the regex path is
        // not consulted: a well-formed AI answer is authoritative.
        expect(count).toBe(3);
        expect(mocks.callAI).toHaveBeenCalledTimes(1);
        expect(mocks.saveFact).toHaveBeenCalledTimes(3);
        expect(mocks.saveFact).toHaveBeenCalledWith('ai-1', '用户住在厦门', 7, 'fact', expect.objectContaining({ capture: expect.any(Object) }));
    });

    it('hands existing memories to the model so it avoids duplicates', async () => {
        mocks.getFactsByCharacter.mockResolvedValue([
            { fact: '用户住在厦门', importance: 7, category: 'fact' },
        ]);
        mocks.callAI.mockResolvedValue(JSON.stringify({ facts: [] }));

        await extractMemoriesAsync(
            [{ senderId: 'user-me', content: '我平时喜欢在周末爬山。' }],
            'ai-1',
            'Luna',
        );

        const prompt = mocks.callAI.mock.calls[0][0][0].content;
        expect(prompt).toContain('用户住在厦门');
        expect(prompt).toContain('我平时喜欢在周末爬山。');
    });

    it('silently falls back to the regex path when the AI answer is garbage', async () => {
        mocks.callAI.mockResolvedValue('这不是JSON');

        const count = await extractMemoriesAsync(
            [{ senderId: 'user-me', content: '我月底准备从杭州搬去厦门，带着叫豆包的橘猫。' }],
            'ai-1',
            'Luna',
        );

        expect(count).toBe(1);
        expect(mocks.saveFact).toHaveBeenCalledWith(
            'ai-1',
            expect.stringContaining('豆包'),
            expect.any(Number),
            'event',
            expect.objectContaining({ capture: expect.any(Object) }),
        );
    });

    it('silently falls back to the regex path when the provider call throws', async () => {
        mocks.callAI.mockRejectedValue(new Error('gateway timeout'));

        const count = await extractMemoriesAsync(
            [{ senderId: 'user-me', content: '我最喜欢安静的女声民谣。' }],
            'ai-1',
            'Luna',
        );

        expect(count).toBe(1);
        expect(mocks.saveFact).toHaveBeenCalledWith(
            'ai-1',
            expect.stringContaining('安静'),
            expect.any(Number),
            'preference',
            expect.objectContaining({ capture: expect.any(Object) }),
        );
    });

    it('resolves items once per group turn and shares them with every participant', async () => {
        mocks.callAI.mockResolvedValue(JSON.stringify({
            facts: [{ fact: '用户的项目叫 Chat_Buddy', importance: 6, category: 'fact' }],
        }));

        const count = await extractGroupMemoriesAsync(
            [{ senderId: 'user-me', content: '我们的项目最近上线了。' }],
            'group-1',
            [{ id: 'ai-1', name: 'Luna' }, { id: 'ai-2', name: 'Max' }],
        );

        // One provider call for the whole group turn, two save paths.
        expect(mocks.callAI).toHaveBeenCalledTimes(1);
        expect(mocks.saveFact.mock.calls.map((call) => call[0])).toEqual(['ai-1', 'ai-2']);
        expect(count).toBe(2);
    });
});

it('R28 the fallback does not relearn an old group message when the latest turn carries no durable fact', async () => {
    mocks.callAI.mockResolvedValue(null); mocks.saveFact.mockResolvedValue('memory-id'); mocks.getFactsByCharacter.mockResolvedValue([]);
    const count = await extractGroupMemoriesAsync([
        { senderId: 'user-me', content: '我喜欢绿色钢笔。' },
        { senderId: 'user-me', content: '这个怎么算。' },
    ], 'group-r28', [{ id: 'ai-1', name: 'One' }]);
    expect(count).toBe(0);
    expect(mocks.saveFact).not.toHaveBeenCalled();
});
it('R28 a pure recall question never invokes a second model for new memory extraction', async () => {
    mocks.callAI.mockResolvedValue(JSON.stringify({ facts: [{ fact: 'Model fabricated fact', importance: 5 }] }));
    mocks.saveFact.mockResolvedValue('memory-id'); mocks.getFactsByCharacter.mockResolvedValue([]);
    const result = await extractMemoriesAsync([{ senderId: 'user-me', content: '你还记得我的名字吗？' }], 'ai-1', 'One');
    expect(result).toBe(0);
    expect(mocks.callAI).not.toHaveBeenCalled();
    expect(mocks.saveFact).not.toHaveBeenCalled();
});
it('R28 malformed non-string AI facts do not become "[object Object]" memories', async () => {
    mocks.callAI.mockResolvedValue(JSON.stringify({ facts: [{ fact: { value: 'Malformed' } }, { fact: 123 }, { fact: 'Synthetic legitimate text' }] }));
    mocks.saveFact.mockResolvedValue('memory-id'); mocks.getFactsByCharacter.mockResolvedValue([]);
    const result = await extractMemoriesAsync([{ senderId: 'user-me', content: '我喜欢纸质书。' }], 'ai-1', 'One');
    expect(result).toBe(1);
    expect(mocks.saveFact).toHaveBeenCalledTimes(1);
    expect(mocks.saveFact.mock.calls[0][1]).toBe('Synthetic legitimate text');
});
it('R28 an extraction started before a committed memory clear cannot reinsert that old content after the provider resolves', async () => {
    mocks.getFactsByCharacter.mockResolvedValue([]); mocks.saveFact.mockResolvedValue('memory-id');
    let release;
    mocks.callAI.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const operation = extractMemoriesAsync([{ senderId: 'user-me', content: '我喜欢纸质书。' }], 'ai-1', 'One');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    window.dispatchEvent(new CustomEvent('chat-buddy:local-memories-changed', { detail: { characterId: 'ai-1', invalidated: true } }));
    release(JSON.stringify({ facts: [{ fact: 'Old prior content', importance: 5, category: 'fact' }] }));
    expect(await operation).toBe(0);
    expect(mocks.saveFact).not.toHaveBeenCalled();
});

it('R28 default or absent local consent never starts a provider extraction or writes a fact', async () => {
    localStorage.clear();
    expect(await extractMemoriesAsync([{ senderId: 'user-me', content: '我喜欢绿色钢笔。' }], 'ai-1')).toBe(0);
    expect(mocks.callAI).not.toHaveBeenCalled();
    expect(mocks.saveFact).not.toHaveBeenCalled();
});
it('R28 a pre-consent or missing-timestamp message cannot be re-extracted after opt-in', async () => {
    const old = { senderId: 'user-me', content: '我喜欢绿色钢笔。', timestamp: Date.now() - 86400000 };
    expect(await extractImpl([old], 'ai-1')).toBe(0);
    expect(await extractImpl([{ ...old, timestamp: undefined }], 'ai-1')).toBe(0);
    expect(mocks.callAI).not.toHaveBeenCalled();
    expect(mocks.saveFact).not.toHaveBeenCalled();
});
it('R28 group learning excludes a non-opted-in character and never feeds a private library into shared extraction', async () => {
    await setMemoryConsent('ai-2', false);
    mocks.getFactsByCharacter.mockResolvedValue([{ fact: 'PRIVATE PRIOR LIBRARY' }]);
    mocks.callAI.mockResolvedValue(JSON.stringify({ facts: [{ fact: 'Current group message', category: 'fact' }] }));
    expect(await extractGroupMemoriesAsync([{ senderId: 'user-me', content: '我喜欢绿色钢笔。' }], 'group', [{ id: 'ai-1' }, { id: 'ai-2' }])).toBe(1);
    expect(mocks.callAI).toHaveBeenCalledOnce();
    expect(mocks.getFactsByCharacter).not.toHaveBeenCalled();
    expect(mocks.callAI.mock.calls[0][0][0].content).not.toContain('PRIVATE PRIOR LIBRARY');
    expect(mocks.saveFact.mock.calls.map(call => call[0])).toEqual(['ai-1']);
});
it('R28 a changed consent epoch fences a pending capture even before delivery of a cross-tab notification', async () => {
    let release;
    mocks.callAI.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const operation = extractMemoriesAsync([{ senderId: 'user-me', content: '我喜欢纸质书。' }], 'ai-1');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    rotateMemoryConsent('ai-1'); // Same storage value a cooperating other tab changed; no event yet.
    release(JSON.stringify({ facts: [{ fact: 'Old prior content' }] }));
    expect(await operation).toBe(0);
    expect(mocks.saveFact).not.toHaveBeenCalled();
});
it('R28 explicit withdrawal aborts an in-flight optional provider and admits no late result', async () => {
    let release, providerSignal;
    mocks.callAI.mockImplementationOnce((_messages, options) => {
        providerSignal = options.signal;
        return new Promise(resolve => { release = resolve; });
    });
    const operation = extractMemoriesAsync([{ senderId: 'user-me', content: '我喜欢纸质书。' }], 'ai-1');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await setMemoryConsent('ai-1', false);
    expect(providerSignal.aborted).toBe(true);
    release(JSON.stringify({ facts: [{ fact: 'Old prior content' }] }));
    expect(await operation).toBe(0);
    expect(mocks.saveFact).not.toHaveBeenCalled();
});
