import { getMemoryConsent, memoryEpochsCurrent } from '../memory/memoryConsent';
import {
    calculateTypingDelay,
    getRandomDelay,
    callAI,
    TRUNCATED_RESPONSE_MARKER,
} from '../../features/chat/services/chatService';
import { executeTool } from '../../features/chat/services/toolService';
import { compressContext } from '../memory/ContextCompressor';
import { createLogger } from '../../utils/logger';
import { assertToolAuthorized } from '../../features/chat/services/toolAuthorization';
import {
    assertPostModelToolBudget,
    buildNativeToolsForAI,
    buildScholarSearchQuery,
    containsExactToolFact,
    DIRECT_RESULT_TOOL_NAMES,
    ensureAuthoritativeToolFacts,
    executeReActToolTurn,
    extractArithmeticExpression,
    formatDirectToolResponse,
    formatFinalDisplayResponse,
    parseNativeToolMarker,
    planExplicitTool,
    splitReplyIntoBubbles,
} from './AIToolRouter';
import {
    assembleTurnMemoryAndGroupBlocks,
    buildTurnSystemPrompt,
    compactHistoryContent,
    detectLatestUserLanguage,
    prepareConversationHistory,
    resolveOutputTokenLimit,
    waitWithAbort,
    wantsBriefResponse,
    wantsLongForm,
} from './AIPromptContextBuilder';

import { executeAuthorizedToolCall, runPreflightToolCall } from './AIPipelineToolExecution';
import { deliverFinalResponse, simulateTypingAndSend } from './AIPipelineResponseSender';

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
const MAX_TOOL_RESULT_CHARS = 6000;
const TURN_RULES_HEADER = 'TURN RULES:';
const LEAKED_REASONING_PREFIX = /^\s*(?:here(?:'|’)s a thinking process|thinking process:|analysis of (?:the )?(?:user )?(?:input|prompt)|<think>|we need to (?:answer|respond)|let(?:'|’)s analyze)/i;

function isTurnAborted(signal, error) {
    return Boolean(signal?.aborted || error?.name === 'AbortError');
}

/**
 * Domain Layer: AI Pipeline
 * Coordinates bounded ReAct tool execution, streaming/multi-bubble delivery,
 * and AbortSignal cancellation while delegating prompt/context synthesis to
 * AIPromptContextBuilder and tool routing to AIToolRouter.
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
        return wantsLongForm(latestUserText);
    }

    _wantsBriefResponse(latestUserText = '') {
        return wantsBriefResponse(latestUserText);
    }

    _resolveOutputTokenLimit(ai, latestUserText = '') {
        return resolveOutputTokenLimit(ai, latestUserText);
    }

    _planExplicitTool(ai, latestUserText = '') {
        return planExplicitTool(ai, latestUserText);
    }

    async _executeAuthorizedTool(chatId, ai, toolName, args, opts = {}) {
        return executeAuthorizedToolCall(this, chatId, ai, toolName, args, {
            ...opts,
            isTurnAborted,
        });
    }

    async _runPreflightTool(chatId, ai, plan, personas, turnContext) {
        return runPreflightToolCall(this, chatId, ai, plan, personas, turnContext, MAX_TOOL_RESULT_CHARS);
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

        const signal = context?.signal;
        if (signal?.aborted) return;

        const callbacks = context?.callbacks || this.callbacks;
        const chatId = chat.id;
        const visibleMessages = (chat.messages || []).filter(
            (message) => !message?.recalled
                && message?.type !== 'ai_stream'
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

        try {
            await this._sleep(readDelay, signal);
            if (signal?.aborted) return;
            const totalContextLength = visibleMessages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
            if (totalContextLength > 500) {
                callbacks.onEditing?.(chatId, ai.id, true);
                try {
                    await this._sleep(1500, signal);
                } finally {
                    callbacks.onEditing?.(chatId, ai.id, false);
                }
            }
            if (signal?.aborted) return;
            callbacks.onTyping?.(chatId, ai.id, true);
            await this._sleep(thinkingDelay, signal);
            if (signal?.aborted) return;

            const { compressed, summary, recentMessages } = compressContext(visibleMessages, personas);
            const messagesToProcess = compressed ? recentMessages : visibleMessages;
            const history = this._prepareHistory(
                messagesToProcess,
                personas,
                compressed,
                summary,
                chat.polls,
                Boolean(context?.isGroupChat),chat.id
            );
            const latestUserLanguage = this._detectLatestUserLanguage(visibleMessages);
            const latestUserMessage = [...visibleMessages].reverse().find(
                (message) => message?.senderId === 'user-me'
            );

            const originalConsent = getMemoryConsent(ai.id);
            const { memoryBlock, groupBlock } = await assembleTurnMemoryAndGroupBlocks(
                ai,
                latestUserMessage,
                context?.recentGroupMessages || [],
                personas,
                signal,
                { captureMessageId: context?.memoryCaptureMessageId, isGroupChat: Boolean(context?.isGroupChat) }
            );
            if (signal?.aborted) return;
            const memoryEpochs = memoryBlock ? new Map([[ai.id, originalConsent?.epoch]]) : new Map();
            if (!memoryEpochsCurrent(memoryEpochs)) return;

            const turnContext = {
                memoryEpochs,
                userMessageId: latestUserMessage?.id || null,
                language: latestUserLanguage,
                latestUserText: latestUserMessage?.content || '',
                llmCalls: 0,
                lastToolOutput: null,
                lastToolName: null,
                preplannedTool: null,
                callbacks,
                ...(signal ? { signal } : {}),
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
                ? await this._runPreflightTool(chatId, ai, toolPlan, personas, turnContext)
                : null;

            if (signal?.aborted || !memoryEpochsCurrent(turnContext.memoryEpochs)) return;

            if (toolPlan?.name === 'generate_image' && turnContext.lastToolOutput?.startsWith('[IMG:')) {
                await this._handleFinalResponse(chatId, ai, turnContext.lastToolOutput, history, turnContext);
                return;
            }

            if (toolPlan && DIRECT_RESULT_TOOL_NAMES.has(toolPlan.name) && turnContext.lastToolOutput) {
                await this._handleFinalResponse(
                    chatId,
                    ai,
                    this._formatDirectToolResponse(toolPlan.name, turnContext.lastToolOutput, turnContext.language),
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
                personas,
                turnContext
            );
        } catch (error) {
            if (isTurnAborted(signal, error)) {
                return;
            }
            console.error('[AIPipeline] Error:', error);
            callbacks.onError?.(chatId, ai.id, {
                code: 'pipeline_error',
                userMessageId: [...visibleMessages].reverse().find((message) => message?.senderId === 'user-me')?.id || null,
                language: this._detectLatestUserLanguage(visibleMessages),
            });
            callbacks.onTyping?.(chatId, ai.id, false);
        }
    }

    async _runReActLoop(chatId, ai, systemPrompt, initialHistory, depth = 0, personas = [], turnContext = {}) {
        const signal = turnContext.signal;
        const callbacks = turnContext.callbacks || this.callbacks;
        if (signal?.aborted || !memoryEpochsCurrent(turnContext.memoryEpochs)) return;

        if (depth >= MAX_LLM_CALLS_PER_TURN || (turnContext.llmCalls || 0) >= MAX_LLM_CALLS_PER_TURN) {
            this.log('[AIPipeline] Per-turn LLM request budget reached');
            if (turnContext.lastToolOutput) {
                await this._handleFinalResponse(chatId, ai, turnContext.lastToolOutput, initialHistory, turnContext);
            }
            callbacks.onTyping?.(chatId, ai.id, false);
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
            ...(signal ? { signal } : {}),
            onStreamChunk: shouldStream
                ? (_delta, fullText) => {
                    if (signal?.aborted || !memoryEpochsCurrent(turnContext.memoryEpochs) || LEAKED_REASONING_PREFIX.test(fullText)) return;
                    const now = Date.now();
                    const lastUpdateAt = turnContext.lastStreamUpdateAt || 0;
                    if (now - lastUpdateAt < 100 && fullText.length - (turnContext.lastStreamChars || 0) < 160) {
                        return;
                    }
                    turnContext.lastStreamUpdateAt = now;
                    turnContext.lastStreamChars = fullText.length;
                    turnContext.streamed = true;
                    callbacks.onStream?.(chatId, ai.id, fullText);
                }
                : undefined,
            onError: (details) => { callFailure = details; },
        });

        if (signal?.aborted || callFailure?.aborted || !memoryEpochsCurrent(turnContext.memoryEpochs)) return;

        if (!response) {
            callbacks.onError?.(chatId, ai.id, {
                ...(callFailure || { code: 'empty_response' }),
                userMessageId: turnContext.userMessageId || null,
                language: turnContext.language || null,
            });
            callbacks.onTyping?.(chatId, ai.id, false);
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

        const toolOutcome = await executeReActToolTurn({
            chatId,
            ai,
            depth,
            personas,
            turnContext,
            nativeToolCalls,
            toolMatch,
            memReqMatch,
            maxToolResultChars: MAX_TOOL_RESULT_CHARS,
            executeAuthorizedTool: this._executeAuthorizedTool.bind(this),
            onToolEnd: callbacks.onToolEnd,
            logFn: this.log.bind(this),
            isAbortedError: (err) => isTurnAborted(signal, err),
        });
        if (signal?.aborted || !memoryEpochsCurrent(turnContext.memoryEpochs)) return;
        if (toolOutcome?.action === 'continue') {
            await this._runReActLoop(
                chatId,
                ai,
                systemPrompt,
                [...initialHistory, ...toolOutcome.toolHistory],
                depth + 1,
                personas,
                turnContext
            );
            return;
        }
        if (toolOutcome?.action === 'final') {
            await this._handleFinalResponse(chatId, ai, toolOutcome.response, initialHistory, turnContext);
            return;
        }

        await this._handleFinalResponse(chatId, ai, response, initialHistory, turnContext);
    }

    async _handleFinalResponse(chatId, ai, response, _history = [], _turnContext = {}) {
        return deliverFinalResponse(
            this,
            chatId,
            ai,
            response,
            _history,
            _turnContext,
            MAX_POST_RESPONSE_TYPING_MS
        );
    }

    async _simulateTypingAndSend(chatId, ai, content, signal) {
        return simulateTypingAndSend(this, chatId, ai, content, signal, MAX_POST_RESPONSE_TYPING_MS);
    }

    _sleep(ms, signal) {
        return signal ? this._wait(ms, signal) : this._wait(ms);
    }

    _wait(ms, signal) {
        return waitWithAbort(ms, signal);
    }

    _shouldSimulateRecall(_response) {
        return false;
    }

    _compactHistoryContent(content) {
        return compactHistoryContent(content);
    }

    _prepareHistory(messages, personas, compressed, summary, polls, includeSpeakerNames = false,chatId) {
        return prepareConversationHistory(
            messages,
            personas,
            compressed,
            summary,
            polls,
            includeSpeakerNames,
            { maxHistoryMessages: MAX_HISTORY_MESSAGES, maxHistoryChars: MAX_HISTORY_CHARS,chatId }
        );
    }

    _generateSystemPrompt(ai, context = null, memoryBlock = '', groupBlock = '') {
        return buildTurnSystemPrompt(ai, context, memoryBlock, groupBlock, {
            turnRulesHeader: TURN_RULES_HEADER,
        });
    }

    _detectLatestUserLanguage(messages = []) {
        return detectLatestUserLanguage(messages);
    }
}
