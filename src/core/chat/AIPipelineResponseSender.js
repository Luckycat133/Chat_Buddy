import { memoryEpochsCurrent } from '../memory/memoryConsent';
import {
    calculateTypingDelay,
    TRUNCATED_RESPONSE_MARKER,
} from '../../features/chat/services/chatService';
import {
    formatFinalDisplayResponse,
    splitReplyIntoBubbles,
} from './AIToolRouter';

const SCHEDULE_TAG_GLOBAL_RE = /\[SCHEDULE:(\d+)\]/g;
const DIRECT_EDUCATION_RESULTS = new Set(['generate_quiz','track_progress','check_prerequisites']);

export async function deliverFinalResponse(
    pipeline,
    chatId,
    ai,
    response,
    _history = [],
    _turnContext = {},
    maxPostResponseTypingMs = 1200
) {
    const signal = _turnContext.signal;
    const callbacks = _turnContext.callbacks || pipeline.callbacks;
    const current = () => !signal?.aborted && memoryEpochsCurrent(_turnContext.memoryEpochs);
    if (!current()) return;

    if (!response) {
        callbacks.onTyping?.(chatId, ai.id, false);
        return;
    }

    const displayResponse = formatFinalDisplayResponse(
        response,
        _turnContext,
        TRUNCATED_RESPONSE_MARKER
    );

    // These are already-complete deterministic local receipts, not a
    // provider's conversational prose. Keep the question, all choices and
    // self-check note together and interpret no local receipt text as a
    // narrative control instruction.
    const localEducationResult = _turnContext.preplannedTool === _turnContext.lastToolName &&
        DIRECT_EDUCATION_RESULTS.has(_turnContext.preplannedTool);
    if (!localEducationResult && displayResponse.includes('[SILENCE]')) {
        callbacks.onTyping?.(chatId, ai.id, false);
        return;
    }

    const scheduleMatches = localEducationResult ? [] : [...displayResponse.matchAll(SCHEDULE_TAG_GLOBAL_RE)];
    let cleanResponse = displayResponse;
    if (scheduleMatches.length > 0) {
        const lastSchedule = scheduleMatches[scheduleMatches.length - 1];
        const minutes = parseInt(lastSchedule[1], 10);
        cleanResponse = displayResponse.replace(SCHEDULE_TAG_GLOBAL_RE, '').trim();
        if (current() && Number.isFinite(minutes) && minutes > 0) {
            callbacks.onSchedule?.(chatId, ai, minutes);
        }
    }

    if (!cleanResponse) {
        callbacks.onTyping?.(chatId, ai.id, false);
        return;
    }

    const bubblePlan = localEducationResult ? { mode: 'single' } : splitReplyIntoBubbles(cleanResponse);
    if (bubblePlan.mode === 'multi_tag' || bubblePlan.mode === 'multi_plain') {
        for (let i = 0; i < bubblePlan.parts.length; i++) {
            if (!current()) return;
            if (i > 0) {
                callbacks.onTyping?.(chatId, ai.id, true);
                await pipeline._sleep(800 + pipeline._random() * 1000, signal);
                if (!current()) return;
            }
            await simulateTypingAndSend(pipeline, chatId, ai, bubblePlan.parts[i], signal, maxPostResponseTypingMs, callbacks, current);
        }
        if (current() && bubblePlan.mode === 'multi_tag' && bubblePlan.remainder) {
            callbacks.onTyping?.(chatId, ai.id, true);
            await pipeline._sleep(1000, signal);
            if (!current()) return;
            await simulateTypingAndSend(pipeline, chatId, ai, bubblePlan.remainder, signal, maxPostResponseTypingMs, callbacks, current);
        }
    } else if (_turnContext.streamed) {
        if (current()) {
            callbacks.onMessage?.(chatId, cleanResponse, ai.id);
        }
    } else {
        await simulateTypingAndSend(pipeline, chatId, ai, cleanResponse, signal, maxPostResponseTypingMs, callbacks, current);
    }

    if (!signal?.aborted) {
        callbacks.onTyping?.(chatId, ai.id, false);
    }
}

export async function simulateTypingAndSend(
    pipeline,
    chatId,
    ai,
    content,
    signal,
    maxPostResponseTypingMs = 1200,
    callbacks = pipeline.callbacks,
    current = () => true
) {
    if (signal?.aborted || !current() || !content) return;
    const delay = Math.min(
        calculateTypingDelay(content.length, ai.typingSpeed || 'normal'),
        maxPostResponseTypingMs
    );
    await pipeline._sleep(delay, signal);
    if (!signal?.aborted && current()) {
        callbacks.onMessage?.(chatId, content, ai.id);
    }
}
