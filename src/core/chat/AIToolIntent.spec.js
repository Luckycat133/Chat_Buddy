import { describe, expect, it } from 'vitest';
import {
  MODEL_BACKED_TOOL_NAMES,
  PREFLIGHT_TOOL_NAMES,
  DIRECT_RESULT_TOOL_NAMES,
  TOOL_PARAMETER_SCHEMAS,
  TOOL_INTENT_PATTERNS,
  extractArithmeticExpression,
  buildScholarSearchQuery,
  buildNativeToolsForAI,
  planExplicitTool,
  assertPostModelToolBudget,
} from './AIToolIntent.js';

describe('src/core/chat/AIToolIntent', () => {
  it('exports expected tool name sets and parameter schemas', () => {
    expect(MODEL_BACKED_TOOL_NAMES.has('check_grammar')).toBe(true);
    expect(PREFLIGHT_TOOL_NAMES.has('sonar_search')).toBe(true);
    expect(DIRECT_RESULT_TOOL_NAMES.has('execute_math')).toBe(true);
    expect(TOOL_PARAMETER_SCHEMAS.execute_math.required).toEqual(['expression']);
    expect(TOOL_PARAMETER_SCHEMAS.detect_content_domain.required).toEqual(['text']);
    expect(TOOL_INTENT_PATTERNS.execute_math).toBeInstanceOf(RegExp);
  });

  describe('extractArithmeticExpression', () => {
    it('returns null for empty or non-matching text', () => {
      expect(extractArithmeticExpression('')).toBeNull();
      expect(extractArithmeticExpression('   ')).toBeNull();
      expect(extractArithmeticExpression('hello world')).toBeNull();
    });

    it('extracts direct symbolic expressions', () => {
      expect(extractArithmeticExpression('what is 12 + 34 * 2?')).toBe('12 + 34 * 2');
      expect(extractArithmeticExpression('(-5 + 3) / 2')).toBe('-5 + 3');
    });

    it('extracts Chinese and English per-unit phrasing with modifiers', () => {
      expect(extractArithmeticExpression('买3盒每盒25元，加上10元运费')).toBe('3 * 25 + 10');
      expect(extractArithmeticExpression('买4箱每箱50，减掉15')).toBe('4 * 50');
      expect(extractArithmeticExpression('3 boxes at $12 each plus 5')).toBe('3 * 12 + 5');
      expect(extractArithmeticExpression('2 items for $10 each minus 3')).toBe('2 * 10 - 3');
    });

    it('handles discount, transfer, and replenishment phrasing', () => {
      expect(extractArithmeticExpression('买2盒每盒40元，优惠10元')).toBe('2 * 40 - 10');
      expect(extractArithmeticExpression('买5盒每盒10元，送出2')).toBe('5 * 10 - 2');
      expect(extractArithmeticExpression('买5盒每盒10元，又买了3')).toBe('5 * 10 + 3');
    });
  });

  describe('buildScholarSearchQuery', () => {
    it('rewrites OpenRouter free router queries to canonical docs query', () => {
      const q = 'OpenRouter free models router vs :free';
      expect(buildScholarSearchQuery(q)).toBe(
        'OpenRouter Free Models Router openrouter/free versus :free model variant official documentation'
      );
    });

    it('returns trimmed text for unrelated queries', () => {
      expect(buildScholarSearchQuery('  vitest mocking  ')).toBe('vitest mocking');
    });
  });

  describe('buildNativeToolsForAI', () => {
    it('returns null when tools are disabled or empty', () => {
      expect(buildNativeToolsForAI(null, 'search')).toBeNull();
      expect(buildNativeToolsForAI({ toolsEnabled: false, tools: [] }, 'search')).toBeNull();
    });

    it('excludes model-backed tools and filters by intent pattern', () => {
      const ai = {
        toolsEnabled: true,
        tools: [
          { name: 'check_grammar', description: 'Grammar' },
          { name: 'sonar_search', description: 'Search' },
          { name: 'execute_math' },
        ],
      };

      const result = buildNativeToolsForAI(ai, '计算 2 + 2');
      expect(result).toHaveLength(1);
      expect(result[0].function.name).toBe('execute_math');
      expect(result[0].function.parameters).toEqual(TOOL_PARAMETER_SCHEMAS.execute_math);
    });
  });

  describe('planExplicitTool', () => {
    const ai = {
      toolsEnabled: true,
      tools: [
        { name: 'sonar_search' },
        { name: 'execute_math' },
        { name: 'color_palette' },
        { name: 'track_progress' },
      ],
    };

    it('plans sonar_search with domain and recency hints', () => {
      const plan = planExplicitTool(ai, '今天官网最新新闻');
      expect(plan).toEqual({
        name: 'sonar_search',
        args: {
          query: '今天官网最新新闻',
          domains: 'official',
          recency: 'day',
        },
      });
    });

    it('returns null for execute_math when expression cannot be extracted', () => {
      expect(planExplicitTool(ai, '帮我算一下预算')).toBeNull();
    });

    it('plans color_palette mood and track_progress status', () => {
      expect(planExplicitTool(ai, '给我一个 ocean 配色')).toEqual({
        name: 'color_palette',
        args: { mood: 'ocean', count: 5 },
      });
      expect(planExplicitTool(ai, '学习进度：我已经掌握了闭包')).toEqual({
        name: 'track_progress',
        args: { topic: '我已经掌握了闭包', status: 'mastered' },
      });
    });
  });

  describe('assertPostModelToolBudget', () => {
    it('allows preflight tools after LLM calls', () => {
      expect(() => assertPostModelToolBudget('sonar_search', { llmCalls: 2 })).not.toThrow();
    });

    it('throws model_backed_tool_budget when repeating model-backed tool after LLM call', () => {
      expect(() => assertPostModelToolBudget('translate', { llmCalls: 1 })).toThrow(
        /hidden model workflow/
      );
      try {
        assertPostModelToolBudget('translate', { llmCalls: 1 });
      } catch (err) {
        expect(err.code).toBe('model_backed_tool_budget');
      }
    });
  });
});
