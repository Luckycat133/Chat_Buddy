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
