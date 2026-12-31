import {
    calculateTypingDelay,
    TRUNCATED_RESPONSE_MARKER,
} from '../../features/chat/services/chatService';
import {
    formatFinalDisplayResponse,
    splitReplyIntoBubbles,
} from './AIToolRouter';

const SCHEDULE_TAG_GLOBAL_RE = /\[SCHEDULE:(\d+)\]/g;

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
    if (signal?.aborted) return;

    if (!response) {
        callbacks.onTyping?.(chatId, ai.id, false);
        return;
    }

    const displayResponse = formatFinalDisplayResponse(
        response,
        _turnContext,
        TRUNCATED_RESPONSE_MARKER
    );

    if (displayResponse.includes('[SILENCE]')) {
        callbacks.onTyping?.(chatId, ai.id, false);
        return;
    }

    const scheduleMatches = [...displayResponse.matchAll(SCHEDULE_TAG_GLOBAL_RE)];
    let cleanResponse = displayResponse;
    if (scheduleMatches.length > 0) {
        const lastSchedule = scheduleMatches[scheduleMatches.length - 1];
        const minutes = parseInt(lastSchedule[1], 10);
        cleanResponse = displayResponse.replace(SCHEDULE_TAG_GLOBAL_RE, '').trim();
        if (!signal?.aborted && Number.isFinite(minutes) && minutes > 0) {
            callbacks.onSchedule?.(chatId, ai, minutes);
        }
    }

    if (!cleanResponse) {
        callbacks.onTyping?.(chatId, ai.id, false);
        return;
    }

    const bubblePlan = splitReplyIntoBubbles(cleanResponse);
    if (bubblePlan.mode === 'multi_tag' || bubblePlan.mode === 'multi_plain') {
        for (let i = 0; i < bubblePlan.parts.length; i++) {
            if (signal?.aborted) return;
            if (i > 0) {
                callbacks.onTyping?.(chatId, ai.id, true);
                await pipeline._sleep(800 + pipeline._random() * 1000, signal);
                if (signal?.aborted) return;
            }
            await simulateTypingAndSend(pipeline, chatId, ai, bubblePlan.parts[i], signal, maxPostResponseTypingMs, callbacks);
        }
        if (!signal?.aborted && bubblePlan.mode === 'multi_tag' && bubblePlan.remainder) {
            callbacks.onTyping?.(chatId, ai.id, true);
            await pipeline._sleep(1000, signal);
            if (signal?.aborted) return;
            await simulateTypingAndSend(pipeline, chatId, ai, bubblePlan.remainder, signal, maxPostResponseTypingMs, callbacks);
        }
    } else if (_turnContext.streamed) {
        if (!signal?.aborted) {
            callbacks.onMessage?.(chatId, cleanResponse, ai.id);
        }
    } else {
        await simulateTypingAndSend(pipeline, chatId, ai, cleanResponse, signal, maxPostResponseTypingMs, callbacks);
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
    callbacks = pipeline.callbacks
) {
    if (signal?.aborted || !content) return;
    const delay = Math.min(
        calculateTypingDelay(content.length, ai.typingSpeed || 'normal'),
        maxPostResponseTypingMs
    );
    await pipeline._sleep(delay, signal);
    if (!signal?.aborted) {
        callbacks.onMessage?.(chatId, content, ai.id);
    }
}
