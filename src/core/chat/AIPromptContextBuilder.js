import { buildMemoryBlock, buildGroupContextBlock } from '../memory/MemoryInjector';
import { extractMemoriesAsync } from '../memory/ContextCompressor';
import { captureMemoryScope } from '../memory/memoryAuthority';
import { getCaptureEpoch, getMemoryConsent, memoryEpochMatches, supportsLocalMemory } from '../memory/memoryConsent';

const SOCIAL_OUTPUT_TOKENS = 1600;
const DEFAULT_SPECIALIST_OUTPUT_TOKENS = 3000;
const TASK_OUTPUT_TOKEN_LIMITS = {
    'agent-coder': 6144,
    'agent-muse': 4096,
    'agent-scholar': 4096,
    'agent-sensei': 3000,
    'agent-aurora': 2400,
    'agent-pixel': 3000,
};
const LONG_FORM_SOCIAL_OUTPUT_TOKENS = 3000;
const LONG_FORM_SPECIALIST_OUTPUT_TOKENS = 6144;

export const LONG_FORM_PATTERN = /(?:详细|完整|深入|展开|逐步|长文|全面|教程|方案|报告|分析|解释清楚|in detail|comprehensive|step.by.step|full|long.form|tutorial|report)/i;
export const BRIEF_PATTERN = /(?:简短|简洁|一句话|只要答案|直接回答|brief|concise|one sentence|just the answer)/i;
export const NEGATED_BRIEF_PATTERN = /(?:(?:不|别|勿|避免|拒绝|无需|无须)[^。！？.!?]{0,16}(?:简短|简洁|一句话|只要答案|直接回答|省略)|(?:do not|don't|without|not)[^.!?]{0,20}(?:brief|concise|omit))/i;
export const CURRENT_INFORMATION_PATTERN = /(?:最新|当前(?:的|版本|数据|规则)|近期(?:的|数据|新闻)|实时|政策|法规|价格|时刻表|新闻|天气|latest|current (?:version|data|rule)|recent (?:data|news)|policy|law|price|schedule|news|weather)/i;

const RELATIONSHIP_BY_LEVEL = {
    1: 'acquaintance',
    2: 'friend',
    3: 'good friend',
    4: 'close friend',
    5: 'soulmate',
};

export function createAbortError(reason) {
    if (reason instanceof Error) return reason;
    const error = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
    error.name = 'AbortError';
    return error;
}

export function waitWithAbort(ms, signal) {
    if (!signal) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
    if (signal.aborted) {
        return Promise.reject(createAbortError(signal.reason));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            reject(createAbortError(signal.reason));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

export function wantsLongForm(latestUserText = '') {
    return LONG_FORM_PATTERN.test(latestUserText);
}

export function wantsBriefResponse(latestUserText = '') {
    return !wantsLongForm(latestUserText)
        && BRIEF_PATTERN.test(latestUserText)
        && !NEGATED_BRIEF_PATTERN.test(latestUserText);
}

export function resolveOutputTokenLimit(ai, latestUserText = '') {
    const isSpecialist = ai?.agentType === 'task-specialist';
    const baseLimit = isSpecialist
        ? (TASK_OUTPUT_TOKEN_LIMITS[ai.id] || DEFAULT_SPECIALIST_OUTPUT_TOKENS)
        : SOCIAL_OUTPUT_TOKENS;
    if (wantsBriefResponse(latestUserText)) return Math.min(baseLimit, 1000);
    if (!wantsLongForm(latestUserText) && latestUserText.length < 800) return baseLimit;
    return Math.max(
        baseLimit,
        isSpecialist ? LONG_FORM_SPECIALIST_OUTPUT_TOKENS : LONG_FORM_SOCIAL_OUTPUT_TOKENS
    );
}

export function detectLatestUserLanguage(messages = []) {
    if (!Array.isArray(messages) || messages.length === 0) return null;

    const latestUserMessage = [...messages].reverse().find(
        (msg) => msg?.senderId === 'user-me' && typeof msg?.content === 'string' && msg.content.trim()
    );
    if (!latestUserMessage) return null;

    const text = latestUserMessage.content;
    const zhCount = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const enWordCount = (text.match(/[A-Za-z]+/g) || []).length;

    if (zhCount === 0 && enWordCount === 0) return null;
    if (zhCount > 0 && enWordCount === 0) return 'zh';
    if (enWordCount > 0 && zhCount === 0) return 'en';
    return zhCount >= enWordCount ? 'zh' : 'en';
}

export function compactHistoryContent(content) {
    const text = String(content || '');
    if (text.startsWith('[IMG:')) return '[Image shared in chat]';
    if (text.startsWith('[STICKER:')) return '[Sticker shared in chat]';
    if (text.startsWith('[GIFT:')) return '[Gift shared in chat]';
    if (text.startsWith('[RED_PACKET:')) return '[Red packet shared in chat]';
    return text;
}

export function prepareConversationHistory(
    messages,
    personas,
    compressed,
    summary,
    polls,
    includeSpeakerNames = false,
    { maxHistoryMessages = 48, maxHistoryChars = 100000 } = {}
) {
    const personaNameMap = new Map((personas || []).map((p) => [p.id, p.name]));
    const selectedMessages = [];
    const prefixReserve = compressed && summary
        ? String(summary).length + 2
        : '[Previous chat context]'.length;
    let remainingChars = Math.max(1, maxHistoryChars - prefixReserve);

    for (const message of (messages || []).slice(-maxHistoryMessages).reverse()) {
        if (remainingChars <= 0) break;
        const original = compactHistoryContent(message?.content);
        let content = original;
        if (content.length > remainingChars) {
            const headLength = Math.max(1, Math.floor((remainingChars - 1) * 0.65));
            const tailLength = Math.max(0, remainingChars - headLength - 1);
            content = `${content.slice(0, headLength)}…${tailLength ? content.slice(-tailLength) : ''}`;
        }
        selectedMessages.unshift({ ...message, content });
        remainingChars -= content.length;
    }

    const rawHistory = selectedMessages.map((m) => {
        const isUser = m.senderId === 'user-me';
        const sender = isUser ? 'User' : (personaNameMap.get(m.senderId) || 'Unknown');

        let content = m.content;
        if (content.startsWith('[POLL:') && polls) {
            const pollMatch = content.match(/\[POLL:(.+?)\]/);
            if (pollMatch) {
                const poll = polls.find((p) => p.id === pollMatch[1]);
                if (poll) {
                    content = `[System: Poll created: "${poll.question}". Options: ${poll.options.map((o, i) => `${i + 1}. ${o.text}`).join(', ')}. Please vote.]`;
                }
            }
        }

        return {
            role: isUser ? 'user' : 'assistant',
            content: includeSpeakerNames ? `${sender}: ${content}` : content,
        };
    });

    const history = [];
    for (const msg of rawHistory) {
        if (history.length > 0 && history[history.length - 1].role === msg.role) {
            history[history.length - 1].content += '\n' + msg.content;
        } else {
            history.push({ ...msg });
        }
    }

    if (compressed && summary) {
        if (history.length === 0) {
            history.push({ role: 'user', content: summary });
        } else if (history[0].role === 'user') {
            history[0] = {
                ...history[0],
                content: `${summary}\n\n${history[0].content}`,
            };
        } else {
            history.unshift({ role: 'user', content: summary });
        }
    } else if (history.length > 0 && history[0].role === 'assistant') {
        history.unshift({ role: 'user', content: '[Previous chat context]' });
    }

    return history;
}

/**
 * Retrieve existing memories BEFORE capturing the latest user message so the
 * current turn is never duplicated in the same provider prompt.
 */
export async function assembleTurnMemoryAndGroupBlocks(
    ai,
    latestUserMessage,
    recentGroupMessages = [],
    personas = [],
    signal,
    { captureMessageId, isGroupChat = false } = {}
) {
    const consent = supportsLocalMemory(ai) ? getMemoryConsent(ai.id) : null;
    let memoryBlock = '';
    if (consent && !signal?.aborted) {
        const capture = captureMemoryScope([ai.id], signal, id => memoryEpochMatches(id, consent.epoch));
        try {
            const groupNewTurn = isGroupChat && latestUserMessage?.id === captureMessageId;
            const stamp = typeof latestUserMessage?.timestamp === 'number' ? latestUserMessage.timestamp : Date.parse(latestUserMessage?.timestamp);
            memoryBlock = await buildMemoryBlock(ai.id, {
                recentUserText: latestUserMessage?.content || '',
                ...(groupNewTurn && Number.isFinite(stamp) ? { beforeTimestamp: stamp } : {}),
            });
            // Only the current new-send receipt authorizes optional learning.
            // Retrying an old reply never re-extracts historical content.
            if (!isGroupChat && capture.isCurrent(ai.id) && latestUserMessage?.id && latestUserMessage.id === captureMessageId && getCaptureEpoch(ai.id, latestUserMessage)) {
                try {
                    if (signal) await extractMemoriesAsync([latestUserMessage], ai.id, ai.name, { signal });
                    else await extractMemoriesAsync([latestUserMessage], ai.id, ai.name);
                } catch (error) {
                    console.warn('[AIPipeline] Local memory capture failed (non-blocking):', error);
                }
            }
            // The earlier prompt snapshot must not survive a committed
            // forget/restore/consent withdrawal during asynchronous capture.
            if (!capture.isCurrent(ai.id)) memoryBlock = '';
        } finally { capture.release(); }
    }
    const groupBlock = buildGroupContextBlock(recentGroupMessages, ai.id, personas);
    return { memoryBlock, groupBlock };
}

export function buildTurnSystemPrompt(
    ai,
    context = null,
    memoryBlock = '',
    groupBlock = '',
    { turnRulesHeader = 'TURN RULES:' } = {}
) {
    const identity = ai.systemPrompt?.trim()
        || `You are ${ai.name}. Personality: ${ai.personality || 'helpful'}. Style: ${ai.style || 'natural'}.`;
    const relationship = RELATIONSHIP_BY_LEVEL[context?.intimacyLevel];
    const isTaskSpecialist = ai.agentType === 'task-specialist';
    const relationshipHint = relationship && !isTaskSpecialist ? `\nRELATIONSHIP: ${relationship}` : '';
    const mood = context?.mood?.promptHint;
    const moodHint = mood && !isTaskSpecialist ? `\nCURRENT MOOD: ${mood}` : '';
    const latestUserLanguage = context?.latestUserLanguage;
    const latestUserText = context?.latestUserText || '';
    const outputLanguage = latestUserLanguage === 'en'
        ? 'English'
        : latestUserLanguage === 'zh'
            ? 'Simplified Chinese'
            : context?.preferredLanguage === 'en' ? 'English' : 'Simplified Chinese';

    const responseRules = [
        `Reply in ${outputLanguage} and stay in character.`,
        'For a concrete question, lead with the answer or action; then provide the reasoning, examples, code, or steps needed to complete the task.',
        wantsLongForm(latestUserText)
            ? 'The user requested depth; cover every requested deliverable completely, but do not restate the prompt or pad the answer after the requirements are satisfied.'
            : wantsBriefResponse(latestUserText)
                ? 'The user requested brevity; answer directly without optional expansion.'
                : 'Match the depth and format to the task; keep casual chat natural, but do not omit useful substance.',
        'Do not repeat the question or prefix the answer with your name.',
        'Return only the final user-facing response; never expose a scratchpad, chain-of-thought, or an analysis of the prompt.',
        'If you have two or three distinct thoughts, split them into separate short messages with a blank line between them — never one long packed paragraph.',
        'Use emoji the way real people do in casual texting: rarely, and only where it carries actual feeling or meaning.',
    ];
    if (CURRENT_INFORMATION_PATTERN.test(latestUserText) && !context?.plannedToolName) {
        responseRules.push('For time-sensitive facts without retrieved evidence, state what cannot be verified and point to the relevant official source; do not invent current details.');
    }
    if (groupBlock) {
        responseRules.push('In a group, reply only when relevant; output [SILENCE] when you should not answer.');
    }

    return [
        identity,
        relationshipHint.trim(),
        moodHint.trim(),
        memoryBlock.trim(),
        groupBlock.trim(),
        `${turnRulesHeader}\n- ${responseRules.join('\n- ')}`,
    ].filter(Boolean).join('\n\n');
}
