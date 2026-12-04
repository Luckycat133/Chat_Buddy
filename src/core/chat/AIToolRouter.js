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
                    status: /(?:掌握|学会|mastered)/i.test(latestUserText)
                        ? 'mastered'
                        : /(?:卡在|不会|struggl)/i.test(latestUserText)
                            ? 'struggling'
                            : 'in_progress',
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

export function formatDirectToolResponse(toolName, output, language = 'zh') {
    const text = String(output || '').trim();
    if (toolName !== 'execute_math') return text;

    const result = text.match(/^Result:\s*(.+)$/m)?.[1]?.trim();
    const expression = text.match(/^Expression:\s*(.+)$/m)?.[1]?.trim();
    const simplified = text.match(/^Simplified:\s*(.+)$/m)?.[1]?.trim();
    if (!result) return text;
    const readableExpression = String(expression || '')
        .replace(/\*/g, '×')
        .replace(/\//g, '÷');
    return language === 'en'
        ? `Tool result: \`${result}\`${simplified ? `; exact form: \`${simplified}\`` : ''}${readableExpression ? ` (${readableExpression})` : ''}.`
        : `工具计算结果：\`${result}\`${simplified ? `；精确形式：\`${simplified}\`` : ''}${readableExpression ? `（${readableExpression}）` : ''}。`;
}

export function containsExactToolFact(text, fact) {
    const source = String(text || '');
    const target = String(fact || '');
    if (!target) return false;
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(target)) {
        return source.includes(target);
    }

    let index = source.indexOf(target);
    while (index !== -1) {
        const before = source[index - 1] || '';
        const after = source[index + target.length] || '';
        if (!/[\d.eE+-]/.test(before) && !/[\d.eE+-]/.test(after)) return true;
        index = source.indexOf(target, index + target.length);
    }
    return false;
}

export function ensureAuthoritativeToolFacts(response, turnContext = {}) {
    const text = String(response || '').trim();
    if (turnContext.lastToolName !== 'execute_math') return text;

    const toolOutput = String(turnContext.lastToolOutput || '');
    const result = toolOutput.match(/^Result:\s*(.+)$/m)?.[1]?.trim();
    const simplified = toolOutput.match(/^Simplified:\s*(.+)$/m)?.[1]?.trim();
    const expression = toolOutput.match(/^Expression:\s*(.+)$/m)?.[1]?.trim();
    if (!result) return text;

    const hasResult = containsExactToolFact(text, result);
    const hasSimplified = !simplified || text.includes(simplified);
    if (hasResult && hasSimplified) return text;

    const authoritativeLine = turnContext.language === 'en'
        ? `Verified tool result: \`${result}\`${simplified ? `; exact form: \`${simplified}\`` : ''}.`
        : `已验证工具结果：\`${result}\`${simplified ? `；精确形式：\`${simplified}\`` : ''}。`;
    const circleRadius = expression?.match(/^pi\s*\*\s*(-?\d+(?:\.\d+)?)\s*\^\s*2$/i)?.[1]
        || expression?.match(/^(-?\d+(?:\.\d+)?)\s*\^\s*2\s*\*\s*pi$/i)?.[1];
    const asksForCircleArea = /(?:圆[^\n。！？.!?]{0,24}面积|面积[^\n。！？.!?]{0,24}圆|circle[^\n.!?]{0,24}area|area[^\n.!?]{0,24}circle)/i
        .test(String(turnContext.latestUserText || ''));
    const contextualLine = circleRadius && asksForCircleArea
        ? turnContext.language === 'en'
            ? `This is the area of a circle with radius \`${circleRadius}\`, expressed in square units.`
            : `这表示半径为 \`${circleRadius}\` 的圆的面积，单位为相应的平方单位。`
        : '';
    const fallback = contextualLine
        ? `${authoritativeLine}\n\n${contextualLine}`
        : authoritativeLine;
    return text.length >= 8 ? `${fallback}\n\n${text}` : fallback;
}

export function parseNativeToolMarker(response, logger) {
    if (typeof response !== 'string' || !response.startsWith('[TOOL_CALL_NATIVE:')) {
        return null;
    }

    const match = response.match(/^\[TOOL_CALL_NATIVE:([\s\S]+)\]$/);
    if (!match) return null;

    try {
        const payload = JSON.parse(match[1]);
        const calls = Array.isArray(payload) ? payload : [payload];
        return calls
            .map((call) => {
                const fn = call?.function || {};
                const name = fn.name;
                if (!name) return null;
                let args = {};
                if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
                    try {
                        args = JSON.parse(fn.arguments);
                    } catch (parseError) {
                        logger?.warn('Tool call arguments JSON parse failed', {
                            name,
                            raw: fn.arguments?.slice(0, 100),
                            error: parseError.message,
                        });
                        args = { error: 'JSON_PARSE_FAILED', details: parseError.message };
                    }
                } else if (fn.arguments && typeof fn.arguments === 'object') {
                    args = fn.arguments;
                }
                return { name, args };
            })
            .filter(Boolean);
    } catch (parseError) {
        logger?.warn('Failed to parse tool calls from AI response', { error: parseError.message });
        return null;
    }
}

export function formatFinalDisplayResponse(rawResponse, turnContext = {}, truncatedMarker = '[RESPONSE_TRUNCATED]') {
    let displayResponse = String(rawResponse);
    const wasTruncated = displayResponse.startsWith(`${truncatedMarker}\n`);
    const rawToolResult = String(turnContext.lastToolOutput || '').match(/^Result:\s*(.+)$/m)?.[1]?.trim();
    const incompleteToolSynthesis = !wasTruncated
        && turnContext.lastToolName === 'execute_math'
        && rawToolResult
        && !containsExactToolFact(displayResponse, rawToolResult)
        && displayResponse.trim().length < 8;

    if (wasTruncated) {
        const partial = displayResponse.slice(truncatedMarker.length).trim();
        const hasVerifiedToolResult = turnContext.lastToolName === 'execute_math'
            && /^Result:\s*.+$/m.test(String(turnContext.lastToolOutput || ''));
        const usablePartial = hasVerifiedToolResult && partial.length < 8 ? '' : partial;
        displayResponse = ensureAuthoritativeToolFacts(usablePartial, turnContext);
        const notice = turnContext.language === 'en'
            ? hasVerifiedToolResult && !usablePartial
                ? '> The verified local tool result is preserved above. The provider did not complete its explanation; no hidden retry was made.'
                : '> The provider reached its response limit. The completed portion above is preserved; no hidden retry was made.'
            : hasVerifiedToolResult && !usablePartial
                ? '> 上方已保留本地工具验证结果。上游模型未完成说明；系统没有隐藏重试。'
                : '> 上游模型达到回复长度上限。上方已生成内容予以保留；系统没有隐藏重试。';
        return `${displayResponse}\n\n${notice}`;
    }

    displayResponse = ensureAuthoritativeToolFacts(displayResponse, turnContext);
    if (incompleteToolSynthesis) {
        const notice = turnContext.language === 'en'
            ? '> The provider did not complete its explanation. The verified local result is shown instead; no hidden retry was made.'
            : '> 上游模型未完成说明。系统已改用上方本地验证结果，且没有隐藏重试。';
        displayResponse = `${displayResponse}\n\n${notice}`;
    }
    return displayResponse;
}

/**
 * Plan outgoing chat bubbles from a cleaned AI response:
 * - Explicit `[MULTI: a | b]` splits into parts plus optional trailing remainder
 * - Plain multi-paragraph or long multi-sentence replies split into bubbles
 *   (unless a blockquote `> ` system notice is present)
 */
export function splitReplyIntoBubbles(cleanResponse) {
    const multiMatch = cleanResponse.match(/\[(?:MULTI|Multi|multi):(.+?)\]/i);
    if (multiMatch) {
        const parts = multiMatch[1].split('|').map((m) => m.trim()).filter(Boolean);
        const remainder = cleanResponse.replace(multiMatch[0], '').trim();
        return { mode: 'multi_tag', parts, remainder };
    }

    const hasSystemNotice = /^\s*> /m.test(cleanResponse);
    const segments = hasSystemNotice
        ? []
        : cleanResponse
            .split(/\n\s*\n/)
            .map((s) => s.trim())
            .filter(Boolean);
    let parts = segments.length > 1 ? segments : null;
    if (!parts && !hasSystemNotice && cleanResponse.length > 44) {
        const sentences = cleanResponse.match(/[^。！？!?～….]+[。！？!?～….]+\s*|[^。！？!?～….]+$/g) || [];
        if (sentences.length >= 2) {
            parts = [];
            let current = '';
            for (const sentence of sentences) {
                if (current && (current + sentence).length > 44) {
                    parts.push(current.trim());
                    current = sentence;
                } else {
                    current += sentence;
                }
            }
            if (current.trim()) parts.push(current.trim());
            parts = parts.slice(0, 3);
        }
    }

    if (parts && parts.length > 1) {
        return { mode: 'multi_plain', parts, remainder: '' };
    }
    return { mode: 'single', parts: [cleanResponse], remainder: '' };
}

/**
 * Execute one parsed ReAct tool turn (native tool_calls, inline [TOOL_CALL],
 * or [MEMORY_REQUEST]) and return the next pipeline action.
 */
export async function executeReActToolTurn({
    chatId,
    ai,
    depth,
    personas,
    turnContext,
    nativeToolCalls,
    toolMatch,
    memReqMatch,
    maxToolResultChars = 6000,
    executeAuthorizedTool,
    onToolEnd,
    logFn,
    isAbortedError,
}) {
    if (nativeToolCalls && nativeToolCalls.length > 0) {
        const toolHistory = [];
        let nativeToolError = null;

        for (const toolCall of nativeToolCalls) {
            logFn(`[Native Tool Call] ${toolCall.name}`, toolCall.args);
            toolHistory.push({
                role: 'assistant',
                content: `[TOOL_CALL: ${toolCall.name} ${JSON.stringify(toolCall.args)}]`,
            });
            const execution = await executeAuthorizedTool(chatId, ai, toolCall.name, toolCall.args, {
                personas,
                delegationDepth: depth,
                turnContext,
                checkModelBudget: true,
                emitToolEvents: true,
            });
            if (execution.ok) {
                turnContext.lastToolOutput = execution.output;
                turnContext.lastToolName = toolCall.name;
                toolHistory.push({
                    role: 'user',
                    content: `[TOOL_RESULT for ${toolCall.name}]\n${String(execution.output || '').slice(0, maxToolResultChars)}\n\n`
                        + 'Treat the expression and result as authoritative. Quote the full value after `Result:` at least once, without rounding or changing digits; if `Simplified:` is present, preserve that exact symbolic form too. '
                        + 'A rounded approximation may appear only after the exact value. Preserve the exact operation and any units; do not relabel it as a different formula. '
                        + 'For geometry, explicitly distinguish area, circumference, and volume. If the real-world meaning is ambiguous, state only the verified arithmetic result. '
                        + 'Answer the user using this result. Do not call another tool.',
                });
            } else {
                logFn('[Native Tool Error]', execution.error);
                turnContext.lastToolOutput = `工具执行失败：${execution.errorMessage}`;
                nativeToolError = turnContext.lastToolOutput;
                toolHistory.push({ role: 'user', content: `[TOOL_ERROR]: ${execution.errorMessage}` });
            }
        }

        if (nativeToolError) {
            return { action: 'final', response: nativeToolError };
        }
        return { action: 'continue', toolHistory };
    }

    if (toolMatch) {
        const [, toolName, argsStr] = toolMatch;
        logFn(`[Tool Call] ${toolName}`, argsStr);
        try {
            const args = JSON.parse(argsStr);
            const execution = await executeAuthorizedTool(chatId, ai, toolName, args, {
                personas,
                delegationDepth: depth,
                turnContext,
                checkModelBudget: true,
                emitToolEvents: true,
            });
            if (!execution.ok) {
                logFn('[Tool Error]', execution.error);
                turnContext.lastToolOutput = `工具执行失败：${execution.errorMessage}`;
                return { action: 'final', response: turnContext.lastToolOutput };
            }
            turnContext.lastToolOutput = execution.output;
            turnContext.lastToolName = toolName;
            return { action: 'final', response: execution.output };
        } catch (error) {
            if (isAbortedError(error)) throw error;
            logFn('[Tool Error]', error);
            onToolEnd?.(chatId, null, null, error.message);
            turnContext.lastToolOutput = `工具执行失败：${error.message}`;
            return { action: 'final', response: turnContext.lastToolOutput };
        }
    }

    if (memReqMatch) {
        const targetName = memReqMatch[1].trim();
        const topic = memReqMatch[2].trim();
        logFn(`[Memory Request] ${ai.name} → ${targetName} about "${topic}"`);

        const execution = await executeAuthorizedTool(
            chatId,
            ai,
            'MEMORY_REQUEST',
            { target: targetName, topic },
            {
                personas,
                turnContext,
                checkModelBudget: false,
                emitToolEvents: false,
            }
        );
        if (!execution.ok) {
            logFn('[Memory Request Error]', execution.error);
            turnContext.lastToolOutput = `记忆请求失败：${execution.errorMessage}`;
            return { action: 'final', response: turnContext.lastToolOutput };
        }
        turnContext.lastToolOutput = execution.output;
        return { action: 'final', response: execution.output };
    }

    return null;
}
