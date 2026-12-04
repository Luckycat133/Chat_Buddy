import {
    calculateTypingDelay,
    getRandomDelay,
    callAI,
    TRUNCATED_RESPONSE_MARKER,
} from '../../features/chat/services/chatService';
import { executeTool } from '../../features/chat/services/toolService';
import { compressContext, extractMemoriesAsync } from '../memory/ContextCompressor';
import { buildMemoryBlock, buildGroupContextBlock } from '../memory/MemoryInjector';
import { createLogger } from '../../utils/logger';
import { assertToolAuthorized } from '../../features/chat/services/toolAuthorization';
import {
    assertPostModelToolBudget,
    buildNativeToolsForAI,
    buildScholarSearchQuery,
    containsExactToolFact,
    DIRECT_RESULT_TOOL_NAMES,
    ensureAuthoritativeToolFacts,
    extractArithmeticExpression,
    formatDirectToolResponse,
    formatFinalDisplayResponse,
    parseNativeToolMarker,
    planExplicitTool,
    splitReplyIntoBubbles,
} from './AIToolRouter';

export { buildScholarSearchQuery, extractArithmeticExpression } from './AIToolRouter';

const log = createLogger('AIPipeline');
const MAX_READ_DELAY_MS = 250;
const MAX_THINKING_DELAY_MS = 500;
const MAX_POST_RESPONSE_TYPING_MS = 1200;
// Ordinary turns still use one request. A second request is reserved for the
// real function-calling path: choose a tool, execute it, then explain its
// result. This preserves model capability without reintroducing hidden fan-out.
const MAX_LLM_CALLS_PER_TURN = 2;
const MAX_HISTORY_MESSAGES = 48;
const MAX_HISTORY_CHARS = 100000;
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
const MAX_TOOL_RESULT_CHARS = 6000;

const LONG_FORM_PATTERN = /(?:详细|完整|深入|展开|逐步|长文|全面|教程|方案|报告|分析|解释清楚|in detail|comprehensive|step.by.step|full|long.form|tutorial|report)/i;
const BRIEF_PATTERN = /(?:简短|简洁|一句话|只要答案|直接回答|brief|concise|one sentence|just the answer)/i;
const NEGATED_BRIEF_PATTERN = /(?:(?:不|别|勿|避免|拒绝|无需|无须)[^。！？.!?]{0,16}(?:简短|简洁|一句话|只要答案|直接回答|省略)|(?:do not|don't|without|not)[^.!?]{0,20}(?:brief|concise|omit))/i;
const CURRENT_INFORMATION_PATTERN = /(?:最新|当前(?:的|版本|数据|规则)|近期(?:的|数据|新闻)|实时|政策|法规|价格|时刻表|新闻|天气|latest|current (?:version|data|rule)|recent (?:data|news)|policy|law|price|schedule|news|weather)/i;
const LEAKED_REASONING_PREFIX = /^\s*(?:here(?:'|’)s a thinking process|thinking process:|analysis of (?:the )?(?:user )?(?:input|prompt)|<think>|we need to (?:answer|respond)|let(?:'|’)s analyze)/i;

/**
 * Domain Layer: AI Pipeline
 * Manages the "Mental Model" of the AI:
 * 1. Context Preparation (Compression, Summary, Memory Injection)
 * 2. Bounded ReAct Loop (Preflight / Native Tool / Legacy Directive)
 * 3. Response Generation (Typing delays, Multi-bubble delivery)
 */
export class AIPipeline {
    constructor(callbacks, options = {}) {
        this.callbacks = callbacks || {};
        this.options = options;
        this._random = options.random || Math.random;
    }

    log(msg, data) {
        if (this.callbacks.onLog) this.callbacks.onLog(msg, data);
        else console.log(msg, data || '');
    }

    _buildNativeToolsForAI(ai, latestUserText = '') {
        return buildNativeToolsForAI(ai, latestUserText);
    }

    _wantsLongForm(latestUserText = '') {
        return LONG_FORM_PATTERN.test(latestUserText);
    }

    _wantsBriefResponse(latestUserText = '') {
        return !this._wantsLongForm(latestUserText)
            && BRIEF_PATTERN.test(latestUserText)
            && !NEGATED_BRIEF_PATTERN.test(latestUserText);
    }

    _resolveOutputTokenLimit(ai, latestUserText = '') {
        const isSpecialist = ai?.agentType === 'task-specialist';
        const baseLimit = isSpecialist
            ? (TASK_OUTPUT_TOKEN_LIMITS[ai.id] || DEFAULT_SPECIALIST_OUTPUT_TOKENS)
            : SOCIAL_OUTPUT_TOKENS;
        if (this._wantsBriefResponse(latestUserText)) return Math.min(baseLimit, 1000);
        if (!this._wantsLongForm(latestUserText) && latestUserText.length < 800) return baseLimit;
        return Math.max(
            baseLimit,
            isSpecialist ? LONG_FORM_SPECIALIST_OUTPUT_TOKENS : LONG_FORM_SOCIAL_OUTPUT_TOKENS
        );
    }

    _planExplicitTool(ai, latestUserText = '') {
        return planExplicitTool(ai, latestUserText);
    }

    /**
     * Unified authorization, UI event lifecycle, and execution wrapper shared
     * across preflight tools, native tool calls, and legacy directive markers.
     */
    async _executeAuthorizedTool(chatId, ai, toolName, args, {
        personas = [],
        delegationDepth,
        turnContext = {},
        checkModelBudget = false,
        emitToolEvents = true,
    } = {}) {
        let toolMsgId = null;
        try {
            if (checkModelBudget) {
                this._assertPostModelToolBudget(toolName, turnContext);
            }
            assertToolAuthorized(ai, toolName);
            if (emitToolEvents) {
                toolMsgId = this.callbacks.onToolStart?.(chatId, ai.id, toolName, args) ?? null;
            }
            const extras = {
                personas,
                requesterId: ai.id,
                ...(delegationDepth !== undefined ? { delegationDepth } : {}),
            };
            const output = await executeTool(toolName, args, extras);
            if (emitToolEvents) {
                this.callbacks.onToolEnd?.(chatId, toolMsgId, output, null);
            }
            return { ok: true, output };
        } catch (error) {
            const errorMessage = error?.message || String(error);
            if (emitToolEvents) {
                this.callbacks.onToolEnd?.(chatId, toolMsgId, null, errorMessage);
            }
            return { ok: false, error, errorMessage };
        }
    }

    async _runPreflightTool(chatId, ai, plan, personas, turnContext) {
        const execution = await this._executeAuthorizedTool(chatId, ai, plan.name, plan.args, {
            personas,
            delegationDepth: 0,
            turnContext,
            checkModelBudget: false,
            emitToolEvents: true,
        });
        turnContext.preplannedTool = plan.name;
        if (execution.ok) {
            turnContext.lastToolOutput = String(execution.output || '');
            turnContext.lastToolName = plan.name;
            return {
                role: 'user',
                content: `[PRECOMPUTED TOOL RESULT: ${plan.name}]\n${turnContext.lastToolOutput.slice(0, MAX_TOOL_RESULT_CHARS)}\n\nUse this result directly. Do not call another tool.`,
            };
        }
        return {
            role: 'user',
            content: `[PRECOMPUTED TOOL ERROR: ${plan.name}] ${execution.errorMessage}. Explain the limitation without retrying.`,
        };
    }

    _assertPostModelToolBudget(toolName, turnContext = {}) {
        assertPostModelToolBudget(toolName, turnContext);
    }

    _formatDirectToolResponse(toolName, output, language = 'zh') {
        return formatDirectToolResponse(toolName, output, language);
    }

    _containsExactToolFact(text, fact) {
        return containsExactToolFact(text, fact);
    }

    _ensureAuthoritativeToolFacts(response, turnContext = {}) {
        return ensureAuthoritativeToolFacts(response, turnContext);
    }

    _parseNativeToolMarker(response) {
        return parseNativeToolMarker(response, log);
    }

    async processTurn(chat, personas, triggerAI, context = null) {
        const ai = personas.find((p) => p.id === triggerAI.id);
        if (!ai) return;

        this._personas = personas;

        const chatId = chat.id;
        const visibleMessages = (chat.messages || []).filter(
            (message) => !message?.recalled
                && message?.type !== 'ai_error'
                && message?.type !== 'tool_event'
        );

        const readDelay = Math.min(
            getRandomDelay(ai.readDelay || { min: 500, max: 2000 }),
            MAX_READ_DELAY_MS
        );
        const thinkingDelay = Math.min(
            getRandomDelay(ai.responseDelay || { min: 1000, max: 2000 }),
            MAX_THINKING_DELAY_MS
        );

        await this._wait(readDelay);

        const totalContextLength = visibleMessages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
        if (totalContextLength > 500) {
            this.callbacks.onEditing?.(chatId, ai.id, true);
            await this._wait(1500);
            this.callbacks.onEditing?.(chatId, ai.id, false);
        }
        this.callbacks.onTyping?.(chatId, ai.id, true);
        await this._wait(thinkingDelay);

        try {
            const { compressed, summary, recentMessages } = compressContext(visibleMessages, personas);
            const messagesToProcess = compressed ? recentMessages : visibleMessages;
            const history = this._prepareHistory(
                messagesToProcess,
                personas,
                compressed,
                summary,
                chat.polls,
                Boolean(context?.isGroupChat)
            );
            const latestUserLanguage = this._detectLatestUserLanguage(visibleMessages);
            const latestUserMessage = [...visibleMessages].reverse().find(
                (message) => message?.senderId === 'user-me'
            );

            // Read existing memories before capturing this turn so the latest
            // message is not duplicated in the same provider request.
            const memoryBlock = await buildMemoryBlock(ai.id, {
                recentUserText: latestUserMessage?.content || '',
            });
            if (latestUserMessage) {
                try {
                    await extractMemoriesAsync([latestUserMessage], ai.id, ai.name);
                } catch (error) {
                    console.warn('[AIPipeline] Local memory capture failed (non-blocking):', error);
                }
            }

            const groupMessages = context?.recentGroupMessages || [];
            const groupBlock = buildGroupContextBlock(groupMessages, ai.id, personas);

            const turnContext = {
                userMessageId: latestUserMessage?.id || null,
                language: latestUserLanguage,
                latestUserText: latestUserMessage?.content || '',
                llmCalls: 0,
                lastToolOutput: null,
                lastToolName: null,
                preplannedTool: null,
            };
            const toolPlan = this._planExplicitTool(ai, turnContext.latestUserText);
            const systemPrompt = this._generateSystemPrompt(
                ai,
                {
                    ...(context || {}),
                    latestUserLanguage,
                    latestUserText: turnContext.latestUserText,
                    plannedToolName: toolPlan?.name || null,
                },
                memoryBlock,
                groupBlock
            );
            const preflightToolMessage = toolPlan
                ? await this._runPreflightTool(chatId, ai, toolPlan, this._personas || [], turnContext)
                : null;

            if (toolPlan?.name === 'generate_image' && turnContext.lastToolOutput?.startsWith('[IMG:')) {
                await this._handleFinalResponse(
                    chatId,
                    ai,
                    turnContext.lastToolOutput,
                    history,
                    turnContext
                );
                return;
            }

            if (
                toolPlan
                && DIRECT_RESULT_TOOL_NAMES.has(toolPlan.name)
                && turnContext.lastToolOutput
            ) {
                await this._handleFinalResponse(
                    chatId,
                    ai,
                    this._formatDirectToolResponse(
                        toolPlan.name,
                        turnContext.lastToolOutput,
                        turnContext.language
                    ),
                    history,
                    turnContext
                );
                return;
            }

            await this._runReActLoop(
                chatId,
                ai,
                systemPrompt,
                preflightToolMessage ? [...history, preflightToolMessage] : history,
                0,
                this._personas || [],
                turnContext
            );
        } catch (error) {
            console.error('[AIPipeline] Error:', error);
            this.callbacks.onError?.(chatId, ai.id, {
                code: 'pipeline_error',
                userMessageId: [...visibleMessages].reverse().find((message) => message?.senderId === 'user-me')?.id || null,
                language: this._detectLatestUserLanguage(visibleMessages),
            });
            this.callbacks.onTyping?.(chatId, ai.id, false);
        }
    }

    async _runReActLoop(chatId, ai, systemPrompt, initialHistory, depth = 0, personas = [], turnContext = {}) {
        if (depth >= MAX_LLM_CALLS_PER_TURN || (turnContext.llmCalls || 0) >= MAX_LLM_CALLS_PER_TURN) {
            this.log('[AIPipeline] Per-turn LLM request budget reached');
            if (turnContext.lastToolOutput) {
                await this._handleFinalResponse(chatId, ai, turnContext.lastToolOutput, initialHistory, turnContext);
            }
            this.callbacks.onTyping?.(chatId, ai.id, false);
            return;
        }

        const requestMessages = [{ role: 'system', content: systemPrompt }, ...initialHistory];
        const nativeTools = depth === 0
            && !turnContext.preplannedTool
            && !turnContext.lastToolOutput
            ? this._buildNativeToolsForAI(ai, turnContext.latestUserText)
            : null;
        const maxTokens = this._resolveOutputTokenLimit(ai, turnContext.latestUserText);
        const shouldStream = !nativeTools;
        let callFailure = null;
        turnContext.llmCalls = (turnContext.llmCalls || 0) + 1;
        this.log('[AIPipeline] Provider request plan', {
            agentId: ai.id,
            requestNumber: turnContext.llmCalls,
            systemChars: systemPrompt.length,
            historyMessages: initialHistory.length,
            historyChars: initialHistory.reduce((sum, message) => sum + String(message?.content || '').length, 0),
            maxOutputTokens: maxTokens,
            tools: nativeTools?.map((tool) => tool.function.name) || [],
        });

        const response = await callAI(requestMessages, {
            agentId: ai.id,
            maxTokens,
            temperature: ai?.agentType === 'task-specialist' ? 0.4 : 0.8,
            tools: nativeTools || undefined,
            toolChoice: nativeTools ? 'auto' : undefined,
            disableReasoning: true,
            stream: shouldStream,
            onStreamChunk: shouldStream
                ? (_delta, fullText) => {
                    if (LEAKED_REASONING_PREFIX.test(fullText)) return;
                    const now = Date.now();
                    const lastUpdateAt = turnContext.lastStreamUpdateAt || 0;
                    if (now - lastUpdateAt < 100 && fullText.length - (turnContext.lastStreamChars || 0) < 160) {
                        return;
                    }
                    turnContext.lastStreamUpdateAt = now;
                    turnContext.lastStreamChars = fullText.length;
                    turnContext.streamed = true;
                    this.callbacks.onStream?.(chatId, ai.id, fullText);
                }
                : undefined,
            onError: (details) => { callFailure = details; },
        });

        if (!response) {
            this.callbacks.onError?.(chatId, ai.id, {
                ...(callFailure || { code: 'empty_response' }),
                userMessageId: turnContext.userMessageId || null,
                language: turnContext.language || null,
            });
            this.callbacks.onTyping?.(chatId, ai.id, false);
            return;
        }

        // Check for Tool Calls — native OpenAI, standard [TOOL_CALL: name {...}] or T12 [MEMORY_REQUEST: target=X, topic=Y]
        const nativeToolCalls = this._parseNativeToolMarker(response);
        const toolMatch = response.match(/\[TOOL_CALL:\s*(\w+)\s*(\{.*?\})\s*\]/);
        const memReqMatch = !toolMatch && response.match(/\[MEMORY_REQUEST:\s*target=([^,\]]+),\s*topic=([^\]]+)\]/);

        if (depth > 0 && ((nativeToolCalls && nativeToolCalls.length > 0) || toolMatch || memReqMatch)) {
            await this._handleFinalResponse(
                chatId,
                ai,
                turnContext.lastToolOutput || '工具已执行完成。',
                initialHistory,
                turnContext
            );
            return;
        }

        if (nativeToolCalls && nativeToolCalls.length > 0) {
            const toolHistory = [];
            let nativeToolError = null;

            for (const toolCall of nativeToolCalls) {
                this.log(`[Native Tool Call] ${toolCall.name}`, toolCall.args);
                toolHistory.push({
                    role: 'assistant',
                    content: `[TOOL_CALL: ${toolCall.name} ${JSON.stringify(toolCall.args)}]`,
                });
                const execution = await this._executeAuthorizedTool(chatId, ai, toolCall.name, toolCall.args, {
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
                        content: `[TOOL_RESULT for ${toolCall.name}]\n${String(execution.output || '').slice(0, MAX_TOOL_RESULT_CHARS)}\n\n`
                            + 'Treat the expression and result as authoritative. Quote the full value after `Result:` at least once, without rounding or changing digits; if `Simplified:` is present, preserve that exact symbolic form too. '
                            + 'A rounded approximation may appear only after the exact value. Preserve the exact operation and any units; do not relabel it as a different formula. '
                            + 'For geometry, explicitly distinguish area, circumference, and volume. If the real-world meaning is ambiguous, state only the verified arithmetic result. '
                            + 'Answer the user using this result. Do not call another tool.',
                    });
                } else {
                    this.log('[Native Tool Error]', execution.error);
                    turnContext.lastToolOutput = `工具执行失败：${execution.errorMessage}`;
                    nativeToolError = turnContext.lastToolOutput;
                    toolHistory.push({ role: 'user', content: `[TOOL_ERROR]: ${execution.errorMessage}` });
                }
            }

            if (nativeToolError) {
                await this._handleFinalResponse(chatId, ai, nativeToolError, initialHistory, turnContext);
                return;
            }

            await this._runReActLoop(
                chatId,
                ai,
                systemPrompt,
                [...initialHistory, ...toolHistory],
                depth + 1,
                personas,
                turnContext
            );
            return;
        }

        if (toolMatch) {
            const [, toolName, argsStr] = toolMatch;
            this.log(`[Tool Call] ${toolName}`, argsStr);
            try {
                const args = JSON.parse(argsStr);
                const execution = await this._executeAuthorizedTool(chatId, ai, toolName, args, {
                    personas,
                    delegationDepth: depth,
                    turnContext,
                    checkModelBudget: true,
                    emitToolEvents: true,
                });
                if (!execution.ok) {
                    this.log('[Tool Error]', execution.error);
                    turnContext.lastToolOutput = `工具执行失败：${execution.errorMessage}`;
                    await this._handleFinalResponse(chatId, ai, turnContext.lastToolOutput, initialHistory, turnContext);
                    return;
                }
                turnContext.lastToolOutput = execution.output;
                turnContext.lastToolName = toolName;
                await this._handleFinalResponse(chatId, ai, execution.output, initialHistory, turnContext);
            } catch (error) {
                this.log('[Tool Error]', error);
                this.callbacks.onToolEnd?.(chatId, null, null, error.message);
                turnContext.lastToolOutput = `工具执行失败：${error.message}`;
                await this._handleFinalResponse(chatId, ai, turnContext.lastToolOutput, initialHistory, turnContext);
            }
            return;
        }

        if (memReqMatch) {
            const targetName = memReqMatch[1].trim();
            const topic = memReqMatch[2].trim();
            this.log(`[Memory Request] ${ai.name} → ${targetName} about "${topic}"`);

            const execution = await this._executeAuthorizedTool(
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
                this.log('[Memory Request Error]', execution.error);
                turnContext.lastToolOutput = `记忆请求失败：${execution.errorMessage}`;
                await this._handleFinalResponse(chatId, ai, turnContext.lastToolOutput, initialHistory, turnContext);
                return;
            }
            turnContext.lastToolOutput = execution.output;
            await this._handleFinalResponse(chatId, ai, execution.output, initialHistory, turnContext);
            return;
        }

        await this._handleFinalResponse(chatId, ai, response, initialHistory, turnContext);
    }

    async _handleFinalResponse(chatId, ai, response, _history = [], _turnContext = {}) {
        if (!response) {
            this.callbacks.onTyping?.(chatId, ai.id, false);
            return;
        }

        const displayResponse = formatFinalDisplayResponse(
            response,
            _turnContext,
            TRUNCATED_RESPONSE_MARKER
        );

        if (displayResponse.includes('[SILENCE]')) {
            this.callbacks.onTyping?.(chatId, ai.id, false);
            return;
        }

        const scheduleMatch = displayResponse.match(/\[SCHEDULE:(\d+)\]/);
        let cleanResponse = displayResponse;
        if (scheduleMatch) {
            const minutes = parseInt(scheduleMatch[1], 10);
            cleanResponse = cleanResponse.replace(scheduleMatch[0], '').trim();
            this.callbacks.onSchedule?.(chatId, ai, minutes);
        }

        const bubblePlan = splitReplyIntoBubbles(cleanResponse);
        if (bubblePlan.mode === 'multi_tag') {
            for (let i = 0; i < bubblePlan.parts.length; i++) {
                if (i > 0) {
                    this.callbacks.onTyping?.(chatId, ai.id, true);
                    await this._wait(800 + this._random() * 1000);
                }
                await this._simulateTypingAndSend(chatId, ai, bubblePlan.parts[i]);
            }
            if (bubblePlan.remainder) {
                this.callbacks.onTyping?.(chatId, ai.id, true);
                await this._wait(1000);
                await this._simulateTypingAndSend(chatId, ai, bubblePlan.remainder);
            }
        } else if (bubblePlan.mode === 'multi_plain') {
            for (let i = 0; i < bubblePlan.parts.length; i++) {
                if (i > 0) {
                    this.callbacks.onTyping?.(chatId, ai.id, true);
                    await this._wait(800 + this._random() * 1000);
                }
                await this._simulateTypingAndSend(chatId, ai, bubblePlan.parts[i]);
            }
        } else if (_turnContext.streamed) {
            this.callbacks.onMessage?.(chatId, cleanResponse, ai.id);
        } else {
            await this._simulateTypingAndSend(chatId, ai, cleanResponse);
        }

        this.callbacks.onTyping?.(chatId, ai.id, false);
    }

    async _simulateTypingAndSend(chatId, ai, content) {
        const delay = Math.min(
            calculateTypingDelay(content.length, ai.typingSpeed || 'normal'),
            MAX_POST_RESPONSE_TYPING_MS
        );
        await this._wait(delay);
        this.callbacks.onMessage?.(chatId, content, ai.id);
    }

    _wait(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    _shouldSimulateRecall(_response) {
        return false;
    }

    _compactHistoryContent(content) {
        const text = String(content || '');
        if (text.startsWith('[IMG:')) return '[Image shared in chat]';
        if (text.startsWith('[STICKER:')) return '[Sticker shared in chat]';
        if (text.startsWith('[GIFT:')) return '[Gift shared in chat]';
        if (text.startsWith('[RED_PACKET:')) return '[Red packet shared in chat]';
        return text;
    }

    _prepareHistory(messages, personas, compressed, summary, polls, includeSpeakerNames = false) {
        const personaNameMap = new Map(personas.map((p) => [p.id, p.name]));
        const selectedMessages = [];
        const prefixReserve = compressed && summary
            ? String(summary).length + 2
            : '[Previous chat context]'.length;
        let remainingChars = Math.max(1, MAX_HISTORY_CHARS - prefixReserve);
        for (const message of messages.slice(-MAX_HISTORY_MESSAGES).reverse()) {
            if (remainingChars <= 0) break;
            const original = this._compactHistoryContent(message?.content);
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

    _generateSystemPrompt(ai, context = null, memoryBlock = '', groupBlock = '') {
        const identity = ai.systemPrompt?.trim()
            || `You are ${ai.name}. Personality: ${ai.personality || 'helpful'}. Style: ${ai.style || 'natural'}.`;
        const relationshipByLevel = {
            1: 'acquaintance',
            2: 'friend',
            3: 'good friend',
            4: 'close friend',
            5: 'soulmate',
        };
        const relationship = relationshipByLevel[context?.intimacyLevel];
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
            this._wantsLongForm(latestUserText)
                ? 'The user requested depth; cover every requested deliverable completely, but do not restate the prompt or pad the answer after the requirements are satisfied.'
                : this._wantsBriefResponse(latestUserText)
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
            `TURN RULES:\n- ${responseRules.join('\n- ')}`,
        ].filter(Boolean).join('\n\n');
    }

    _detectLatestUserLanguage(messages = []) {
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
}
