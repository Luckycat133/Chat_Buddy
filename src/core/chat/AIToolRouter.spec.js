import { describe, expect, it, vi } from 'vitest';
import {
    assertPostModelToolBudget,
    buildNativeToolsForAI,
    buildScholarSearchQuery,
    containsExactToolFact,
    ensureAuthoritativeToolFacts,
    extractArithmeticExpression,
    formatDirectToolResponse,
    formatFinalDisplayResponse,
    parseNativeToolMarker,
    planExplicitTool,
    splitReplyIntoBubbles,
} from './AIToolRouter';

describe('AIToolRouter', () => {
    it('extracts symbolic and word-problem arithmetic expressions without hallucinating unknowns', () => {
        expect(extractArithmeticExpression('请算一下 12 + 8 * 3')).toBe('12 + 8 * 3');
        expect(extractArithmeticExpression('买了 4 盒每盒 25 元，再减去 15 元优惠')).toBe('4 * 25 - 15');
        expect(extractArithmeticExpression('3 boxes at $12.5 each plus 5')).toBe('3 * 12.5 + 5');
        expect(extractArithmeticExpression('今天心情怎么样')).toBeNull();
    });

    it('rewrites OpenRouter free-router comparison queries and keeps general queries verbatim', () => {
        expect(buildScholarSearchQuery('OpenRouter openrouter/free vs :free 区别')).toContain(
            'OpenRouter Free Models Router'
        );
        expect(buildScholarSearchQuery('React 19 compiler guide')).toBe('React 19 compiler guide');
    });

    it('filters out model-backed tools from native function schemas and enforces post-LLM tool budget', () => {
        const ai = {
            toolsEnabled: true,
            tools: [{ name: 'immersive_translate' }, { name: 'execute_math' }],
        };
        const schemas = buildNativeToolsForAI(ai, '请翻译并计算 3 + 4');
        expect(schemas).toHaveLength(1);
        expect(schemas[0].function.name).toBe('execute_math');

        expect(() => assertPostModelToolBudget('delegate_task', { llmCalls: 1 })).toThrow(
            /additional hidden model workflow/
        );
        expect(() => assertPostModelToolBudget('execute_math', { llmCalls: 1 })).not.toThrow();
    });

    it('plans preflight tools deterministically across math, search, and palette intents', () => {
        const ai = {
            toolsEnabled: true,
            tools: [{ name: 'color_palette' }, { name: 'sonar_search' }],
        };
        expect(planExplicitTool(ai, '给我一套 ocean 配色方案')).toEqual({
            name: 'color_palette',
            args: { mood: 'ocean', count: 5 },
        });
        expect(planExplicitTool(ai, '搜索今天的官方更新')).toEqual({
            name: 'sonar_search',
            args: { query: '搜索今天的官方更新', domains: 'official', recency: 'day' },
        });
    });

    it('verifies exact numeric facts, formats direct/truncated math replies, and parses native markers', () => {
        expect(containsExactToolFact('答案是 420', '42')).toBe(false);
        expect(containsExactToolFact('答案是 42。', '42')).toBe(true);

        const rawMath = '[Math Result]\nExpression: 6 * 7\nResult: 42';
        expect(formatDirectToolResponse('execute_math', rawMath, 'en')).toBe(
            'Tool result: `42` (6 × 7).'
        );

        const patched = ensureAuthoritativeToolFacts('大约四十多', {
            lastToolName: 'execute_math',
            lastToolOutput: rawMath,
            language: 'zh',
        });
        expect(patched).toContain('已验证工具结果：`42`');

        const truncated = formatFinalDisplayResponse(
            '[RESPONSE_TRUNCATED]\n计',
            { lastToolName: 'execute_math', lastToolOutput: rawMath, language: 'zh' },
            '[RESPONSE_TRUNCATED]'
        );
        expect(truncated).toContain('已验证工具结果：`42`');
        expect(truncated).toContain('上方已保留本地工具验证结果');

        const warn = vi.fn();
        const calls = parseNativeToolMarker(
            '[TOOL_CALL_NATIVE:[{"function":{"name":"execute_math","arguments":"{\\"expression\\":\\"2+2\\"}"}}]]',
            { warn }
        );
        expect(calls).toEqual([{ name: 'execute_math', args: { expression: '2+2' } }]);
    });

    it('splits [MULTI:...] tags and long multi-sentence text while keeping system notices intact', () => {
        expect(splitReplyIntoBubbles('[MULTI: 第一句 | 第二句] 补充说明')).toEqual({
            mode: 'multi_tag',
            parts: ['第一句', '第二句'],
            remainder: '补充说明',
        });

        const withNotice = '结果如下：\n\n> 上游模型达到回复长度上限。';
        expect(splitReplyIntoBubbles(withNotice)).toEqual({
            mode: 'single',
            parts: [withNotice],
            remainder: '',
        });

        const longReply = '今天这边的海风特别舒服，吹得人整个人都放松下来了。你那边现在忙完手头的事情了吗？要不要一起听首歌休息一下？';
        const split = splitReplyIntoBubbles(longReply);
        expect(split.mode).toBe('multi_plain');
        expect(split.parts.length).toBeGreaterThan(1);
    });
});
