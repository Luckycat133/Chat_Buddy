import { describe, expect, it } from 'vitest';
import { describeHistoryMessage, historyMessageKey, historyExcerpt, indexHistorySources, resolveHistoryMessage, searchMessageHistory, transcriptMessages } from './MessageHistory';

const message = (id, content, extra = {}) => ({ id, content, senderId: 'user-me', timestamp: '2024-05-01T10:00:00Z', ...extra });
const chat = (id, messages) => ({ id, name: id, messages });

describe('local history projections', () => {
    it('does not confuse a composite identity containing punctuation or a reused ID in another chat', () => {
        expect(historyMessageKey('a-b', 'c')).not.toBe(historyMessageKey('a', 'b-c'));
        const a = chat('a', [message('same', 'A')]), b = chat('b', [message('same', 'B')]);
        expect(resolveHistoryMessage([a, b], 'b', 'same').message.content).toBe('B');
        expect(searchMessageHistory([a, b], [], { query: 'A', scope: 'current', currentChatId: 'a' })).toEqual([]);
        expect(resolveHistoryMessage([a, b, chat('b', [])], 'b', 'same')).toBeNull();
        expect(resolveHistoryMessage([chat('a', [message('same', 'A'), message('same', 'B')])], 'a', 'same')).toBeNull();
    });

    it('indexes many bookmark references in one pass without retargeting ambiguous or recalled records', () => {
        const n = 12000;
        const list = Array.from({ length: n }, (_, i) => message(String(i), 'row ' + i));
        let visited = 0;
        const entries = list[Symbol.iterator].bind(list);
        list[Symbol.iterator] = function* () { for (const row of entries()) { visited++; yield row; } };
        const a = chat('a', list), b = chat('b', [message('0', 'B'), message('ambiguous', 'one'),
            message('ambiguous', 'two'), message('recalled', 'gone', { recalled: true })]);
        const refs = Array.from({ length: 1000 }, (_, i) => ({ chatId: 'a', messageId: String(i * 11) }));
        refs.push({ chatId: 'b', messageId: '0' }, { chatId: 'b', messageId: 'ambiguous' },
            { chatId: 'b', messageId: 'recalled' }, { chatId: 'missing', messageId: '0' });
        const sources = indexHistorySources([a, b], refs);
        expect(visited).toBe(n);
        expect(sources.size).toBe(1001);
        expect(sources.get(historyMessageKey('a', '0')).message.content).toBe('row 0');
        expect(sources.get(historyMessageKey('b', '0')).message.content).toBe('B');
        for (const id of ['ambiguous', 'recalled']) expect(sources.has(historyMessageKey('b', id))).toBe(false);
        expect(indexHistorySources([b, b], [{ chatId: 'b', messageId: '0' }]).size).toBe(0);
    });

    it('does not broaden a current-chat search when its ID is missing', () => {
        expect(searchMessageHistory([chat('a', [message('m', 'some text')])], [], { query: 'some', scope: 'current' })).toEqual([]);
    });

    it('does not classify ordinary prose mentioning marker syntax as a media attachment', () => {
        const fixture = chat('chat', [message('plain', 'This is a [IMG: marker.'),
            message('image', '[IMG:data:image/png;base64,ABCD]'), message('file', 'Generated', { generatedFiles: [{ filename: 'file.txt', content: 'binary secret' }] })]);
        expect(searchMessageHistory([fixture], [], { query: '', kind: 'image' })).toMatchObject([{ messageId: 'image', content: 'Image' }]);
        expect(searchMessageHistory([fixture], [], { query: 'marker', kind: 'text' })).toMatchObject([{ messageId: 'plain' }]);
        expect(searchMessageHistory([fixture], [], { query: 'file.txt', kind: 'file' })).toMatchObject([{ messageId: 'file' }]);
        expect(searchMessageHistory([fixture], [], { query: 'binary secret' })).toEqual([]);
    });

    it('supports Chinese media labels and the configured sender name, with bounded long-message excerpts', () => {
        const content = 'A'.repeat(600) + '很久以前的消息' + 'B'.repeat(600);
        const fixture = chat('chat', [message('a', '[VOICE:12s]'), message('b', content)]);
        expect(searchMessageHistory([fixture], [], { query: '', kind: 'audio', language: 'zh', currentUserName: '小明' }))
            .toMatchObject([{ messageId: 'a', senderName: '小明', content: '语音消息 (12s)' }]);
        const result = searchMessageHistory([fixture], [], { query: '很久以前', language: 'zh' })[0];
        expect(result.content).toContain('很久以前');
        expect(result.content.length).toBeLessThanOrEqual(182);
        expect(historyExcerpt(content, '很久以前')).toMatch(/^….*…$/);
    });

    it('does not change a raw archival record when projecting recall and runtime states', () => {
        const original = Object.freeze(message('recall', 'old', { recalled: true, generatedFiles: [{ filename: 'old.txt', content: 'old file' }] }));
        const fixture = chat('chat', [original, message('tool', 'run', { type: 'tool_event' }), message('m', 'visible')]);
        const projected = transcriptMessages(fixture);
        expect(projected).toHaveLength(2);
        expect(projected[0]).toEqual({ id: 'recall', senderId: 'user-me', timestamp: original.timestamp, recalled: true, content: '' });
        expect(original.content).toBe('old');
        expect(original.generatedFiles[0].content).toBe('old file');
        expect(describeHistoryMessage(projected[0], 'zh').text).toBe('消息已撤回');
    });

    it('orders visible rows by time and retains the 50-result browsing limit', () => {
        const records = Array.from({ length: 65 }, (_, i) => message(String(i), 'same phrase', { timestamp: new Date(i * 1000).toISOString() }));
        const results = searchMessageHistory([chat('chat', records)], [], { query: 'same' });
        expect(results).toHaveLength(50);
        expect(results[0].messageId).toBe('64');
        expect(results[49].messageId).toBe('15');
    });
});
