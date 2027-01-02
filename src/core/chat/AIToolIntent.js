export const MODEL_BACKED_TOOL_NAMES = new Set([
    'check_grammar',
    'translate',
    'immersive_translate',
    'analyze_data',
    'delegate_task',
]);

export const PREFLIGHT_TOOL_NAMES = new Set([
    'sonar_search',
    'deep_research',
    'fact_check',
    'execute_math',
    'generate_quiz',
    'track_progress',
    'check_prerequisites',
    'generate_image',
    'color_palette',
]);

export const DIRECT_RESULT_TOOL_NAMES = new Set([
    'execute_math',
    'color_palette',
    'generate_quiz',
    'track_progress',
    'check_prerequisites',
]);

export const TOOL_PARAMETER_SCHEMAS = {
    execute_math: {
        type: 'object',
        properties: {
            expression: {
                type: 'string',
                minLength: 1,
                description: 'A math.js-compatible expression derived from the user request',
            },
        },
        required: ['expression'],
        additionalProperties: false,
    },
    detect_content_domain: {
        type: 'object',
        properties: {
            text: { type: 'string', minLength: 1, description: 'Text whose domain should be classified' },
        },
        required: ['text'],
        additionalProperties: false,
    },
};

export const TOOL_INTENT_PATTERNS = {
    check_grammar: /(?:语法|拼写|校对|检查这段|grammar|proofread|spelling)/i,
    immersive_translate: /(?:翻译|译成|译为|translate|translation)/i,
    detect_content_domain: /(?:内容领域|文本类型|content domain)/i,
    sonar_search: /(?:搜索|查一下|最新|近期|当前|今天|新闻|资料|search|latest|current|news)/i,
    deep_research: /(?:深度研究|系统调研|综合研究|deep research)/i,
    fact_check: /(?:事实核查|核实|真的吗|是否属实|fact.?check|verify)/i,
    cite_sources: /(?:引用|参考文献|APA|MLA|citation)/i,
    execute_math: /(?:计算|算一下|怎么算|多少钱|最后多少|还剩多少|剩多少|总共|一共|合计|预算|等于多少|解方程|求导|化简|calculate|how much|how many (?:are )?left|total|budget|solve|derivative|simplify|\d\s*[-+*/^]\s*\d)/i,
    generate_quiz: /(?:出题|测验|小测|练习题|quiz)/i,
    track_progress: /(?:学习进度|掌握了|没掌握|卡在|track progress)/i,
    check_prerequisites: /(?:先修|先学|学之前|prerequisite)/i,
    generate_image: /(?:生成|画|创作|做|给我|帮我).{0,16}(?:图|图片|照片|插画|海报|头像)|(?:generate|draw|create|make).{0,20}(?:image|picture|illustration|poster)/i,
    color_palette: /(?:配色|色板|颜色方案|color palette|colour palette)/i,
};

// A question about mastery and a request to view existing progress are not
// an instruction to mark a concept as mastered. Keep the old explicit report
// and track-progress commands; do not offer this mutating tool for a clear
// read/inquiry intent merely because it contains a mastery keyword.
function isLearningProgressInquiry(source) {
    return /(?:查看|查询|看看|显示).{0,10}(?:学习进度|掌握情况)|(?:是否|有没有|有无|怎么|如何|怎样).{0,16}(?:掌握|学会)|(?:掌握|学会)(?:了|过)?[^。！？.!?]{0,30}[吗么?？]|\b(?:have|did|do|can|could|am)\s+i\b[^.!?]{0,50}\b(?:mastered|master|learned|learn|proficient)\b|\b(?:how|what)\b[^.!?]{0,40}\b(?:master|mastered|learning progress|my progress)\b|\b(?:show|view|check|read)\b[^.!?]{0,25}\b(?:learning progress|my progress)\b/i.test(String(source||''));
}

/**
 * Convert common calculator phrasing into a small math.js expression without
 * asking a language model to rewrite it. Returns null when the wording is not
 * safely understood so the assistant can answer normally instead of executing
 * guessed arithmetic.
 */
export function extractArithmeticExpression(text = '') {
    const source = String(text || '').trim();
    if (!source) return null;

    const symbolic = source.match(/-?\d+(?:\.\d+)?(?:\s*[-+*/^()]\s*-?\d+(?:\.\d+)?)+/);
    if (symbolic) return symbolic[0];

    const chineseEach = source.match(
        /(-?\d+(?:\.\d+)?)\s*[\p{Script=Han}\s,，、]{0,8}?每[\p{Script=Han}\s]{0,6}?(-?\d+(?:\.\d+)?)/u
    );
    const englishEach = source.match(
        /(-?\d+(?:\.\d+)?)\s*(?:boxes?|items?|pieces?|sets?|units?)?[\s,]{0,3}(?:at|for)\s*(?:[$¥￥])?(-?\d+(?:\.\d+)?)\s*(?:each|apiece)/i
    );
    const quantityPrice = chineseEach || englishEach;
    if (!quantityPrice) return null;

    const operations = [];
    const tail = source.slice((quantityPrice.index || 0) + quantityPrice[0].length);
    const modifierPattern = /(?:再\s*)?(加上?|增加|另加|减去?|扣掉?|减|plus|minus)\s*(?:[$¥￥])?\s*(-?\d+(?:\.\d+)?)/gi;
    let match = modifierPattern.exec(tail);
    while (match) {
        const isSubtract = /减|扣|minus/i.test(match[1]);
        operations.push(`${isSubtract ? '-' : '+'} ${match[2]}`);
        match = modifierPattern.exec(tail);
    }

    if (operations.length === 0) {
        const discount = tail.match(/(?:优惠|折扣|减免)[^\d-]{0,4}(-?\d+(?:\.\d+)?)|(-?\d+(?:\.\d+)?)[^\d]{0,4}(?:优惠|折扣|减免)/i);
        const discountValue = discount?.[1] || discount?.[2];
        if (discountValue) operations.push(`- ${discountValue}`);
    }

    if (operations.length === 0) {
        const transfer = tail.match(
            /(?:送(?:给|出)?|赠送|卖出|用掉|吃掉|拿走|消耗|损耗|丢(?:掉|了)?)[^\d-]{0,10}(-?\d+(?:\.\d+)?)/u
        );
        if (transfer?.[1]) operations.push(`- ${transfer[1]}`);
    }

    if (operations.length === 0) {
        const replenishment = tail.match(
            /(?:又买(?:了)?|再买(?:了)?|补充(?:了)?|收到(?:了)?|增加(?:了)?|添(?:了)?)[^\d-]{0,10}(-?\d+(?:\.\d+)?)/u
        );
        if (replenishment?.[1]) operations.push(`+ ${replenishment[1]}`);
    }

    return `${quantityPrice[1]} * ${quantityPrice[2]}${operations.length ? ` ${operations.join(' ')}` : ''}`;
}

export function buildScholarSearchQuery(text = '') {
    const source = String(text || '').trim();
    if (
        /openrouter/i.test(source)
        && /(?:free\s*router|free models router|openrouter\s*\/\s*free)/i.test(source)
        && /:free/i.test(source)
    ) {
        return 'OpenRouter Free Models Router openrouter/free versus :free model variant official documentation';
    }
    return source;
}

export function buildNativeToolsForAI(ai, latestUserText = '') {
    if (!ai?.toolsEnabled || !Array.isArray(ai.tools) || ai.tools.length === 0) {
        return null;
    }

    const relevantTools = ai.tools.filter((tool) => {
        if (MODEL_BACKED_TOOL_NAMES.has(tool.name)) return false;
        if (tool.name==='track_progress' && isLearningProgressInquiry(latestUserText)) return false;
        const intentPattern = TOOL_INTENT_PATTERNS[tool.name];
        return intentPattern ? intentPattern.test(latestUserText) : false;
    });
    if (relevantTools.length === 0) return null;

    return relevantTools.map((tool) => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description || `Tool: ${tool.name}`,
            parameters: tool.parameters || TOOL_PARAMETER_SCHEMAS[tool.name] || {
                type: 'object',
                properties: {},
                additionalProperties: true,
            },
        },
    }));
}

export function planExplicitTool(ai, latestUserText = '') {
    if (!ai?.toolsEnabled || !Array.isArray(ai.tools)) return null;
    const tool = ai.tools.find(
        (candidate) =>
            PREFLIGHT_TOOL_NAMES.has(candidate.name)
            && (candidate.name!=='track_progress'||!isLearningProgressInquiry(latestUserText))
            && TOOL_INTENT_PATTERNS[candidate.name]?.test(latestUserText)
    );
    if (!tool) return null;

    const compactTopic = latestUserText
        .replace(/^.{0,16}?(?:：|:)/, '')
        .trim() || latestUserText;
    switch (tool.name) {
        case 'sonar_search':
            return {
                name: tool.name,
                args: {
                    query: buildScholarSearchQuery(latestUserText),
                    domains: /(?:官方|官网|official)/i.test(latestUserText) ? 'official' : 'general',
                    recency: /(?:今天|今日|today)/i.test(latestUserText)
                        ? 'day'
                        : /(?:本周|最近一周|this week)/i.test(latestUserText) ? 'week' : null,
                },
            };
        case 'deep_research':
            return { name: tool.name, args: { query: latestUserText, depth: 1 } };
        case 'fact_check':
            return { name: tool.name, args: { claim: latestUserText } };
        case 'execute_math': {
            const expression = extractArithmeticExpression(latestUserText);
            if (!expression) return null;
            return { name: tool.name, args: { expression } };
        }
        case 'generate_quiz':
            return { name: tool.name, args: { topic: compactTopic } };
        case 'track_progress':
            return {
                name: tool.name,
                args: {
                    topic: compactTopic,
                    status: /(?:没(?:有)?掌握|未掌握|不(?:太|完全)?掌握|没(?:有)?学会|未学会|卡在|不会|struggl|(?:not|never|haven[’']t|hasn[’']t)\s+(?:yet\s+)?mastered)/i.test(latestUserText)
                        ? 'struggling'
                        : /(?:掌握|学会|mastered)/i.test(latestUserText) ? 'mastered' : 'in_progress',
                },
            };
        case 'check_prerequisites':
            return { name: tool.name, args: { topic: compactTopic } };
        case 'generate_image':
            return { name: tool.name, args: { prompt: compactTopic, size: '1024x1024' } };
        case 'color_palette': {
            const mood = ['warm', 'cool', 'dark', 'pastel', 'vibrant', 'nature', 'ocean', 'sunset']
                .find((candidate) => latestUserText.toLowerCase().includes(candidate)) || 'warm';
            return { name: tool.name, args: { mood, count: 5 } };
        }
        default:
            return null;
    }
}

export function assertPostModelToolBudget(toolName, turnContext = {}) {
    if ((turnContext.llmCalls || 0) > 0 && MODEL_BACKED_TOOL_NAMES.has(toolName)) {
        const error = new Error(
            `Tool "${toolName}" would launch an additional hidden model workflow. `
            + 'Complete the task in the current response instead.'
        );
        error.code = 'model_backed_tool_budget';
        throw error;
    }
}

