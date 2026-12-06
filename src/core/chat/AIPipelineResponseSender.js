import {
    calculateTypingDelay,
    TRUNCATED_RESPONSE_MARKER,
} from '../../features/chat/services/chatService';
import {
    formatFinalDisplayResponse,
    splitReplyIntoBubbles,
} from './AIToolRouter';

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
    if (signal?.aborted) return;

    if (!response) {
        pipeline.callbacks.onTyping?.(chatId, ai.id, false);
        return;
    }

    const displayResponse = formatFinalDisplayResponse(
        response,
        _turnContext,
        TRUNCATED_RESPONSE_MARKER
    );

    if (displayResponse.includes('[SILENCE]')) {
        pipeline.callbacks.onTyping?.(chatId, ai.id, false);
        return;
    }

    const scheduleMatch = displayResponse.match(/\[SCHEDULE:(\d+)\]/);
    let cleanResponse = displayResponse;
    if (scheduleMatch) {
        const minutes = parseInt(scheduleMatch[1], 10);
        cleanResponse = cleanResponse.replace(scheduleMatch[0], '').trim();
        pipeline.callbacks.onSchedule?.(chatId, ai, minutes);
    }

    const bubblePlan = splitReplyIntoBubbles(cleanResponse);
    if (bubblePlan.mode === 'multi_tag' || bubblePlan.mode === 'multi_plain') {
        for (let i = 0; i < bubblePlan.parts.length; i++) {
            if (i > 0) {
                pipeline.callbacks.onTyping?.(chatId, ai.id, true);
                await pipeline._sleep(800 + pipeline._random() * 1000, signal);
            }
            await simulateTypingAndSend(pipeline, chatId, ai, bubblePlan.parts[i], signal, maxPostResponseTypingMs);
        }
        if (bubblePlan.mode === 'multi_tag' && bubblePlan.remainder) {
            pipeline.callbacks.onTyping?.(chatId, ai.id, true);
            await pipeline._sleep(1000, signal);
            await simulateTypingAndSend(pipeline, chatId, ai, bubblePlan.remainder, signal, maxPostResponseTypingMs);
        }
    } else if (_turnContext.streamed) {
        if (!signal?.aborted) {
            pipeline.callbacks.onMessage?.(chatId, cleanResponse, ai.id);
        }
    } else {
        await simulateTypingAndSend(pipeline, chatId, ai, cleanResponse, signal, maxPostResponseTypingMs);
    }

    if (!signal?.aborted) {
        pipeline.callbacks.onTyping?.(chatId, ai.id, false);
    }
}

export async function simulateTypingAndSend(
    pipeline,
    chatId,
    ai,
    content,
    signal,
    maxPostResponseTypingMs = 1200
) {
    const delay = Math.min(
        calculateTypingDelay(content.length, ai.typingSpeed || 'normal'),
        maxPostResponseTypingMs
    );
    await pipeline._sleep(delay, signal);
    if (!signal?.aborted) {
        pipeline.callbacks.onMessage?.(chatId, content, ai.id);
    }
}
