import { buildToolInputSummary } from './ChatPollManager';

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripLeadingSpeakerLabels(content, persona) {
    const labels = [persona?.name, persona?.name_zh].filter(Boolean);
    if (!labels.length || typeof content !== 'string') return content;

    const alternatives = labels.map(escapeRegExp).join('|');
    const labelPattern = new RegExp(`^\\s*(?:\\*\\*)?(?:${alternatives})\\s*[:：](?:\\*\\*)?\\s*`, 'i');
    let result = content;
    for (let count = 0; count < 5; count += 1) {
        const stripped = result.replace(labelPattern, '');
        if (stripped === result) break;
        result = stripped;
    }
    return result.trim();
}

export function cleanPersonaMessageContent(content, persona, cleanFn) {
    const normalized = typeof content === 'string' ? content.trim() : String(content || '').trim();
    const withoutMarkers = cleanFn ? cleanFn(normalized) : normalized;
    return stripLeadingSpeakerLabels(withoutMarkers, persona);
}

export function deriveChatTitle(content) {
    const normalized = String(content || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/\[[A-Z_]+(?::[^\]]*)?\]/g, ' ')
        .replace(/^[#>*\-\s]+/, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!normalized) return '';

    const firstThought = normalized.split(/[\n。！？!?;；]/)[0].trim() || normalized;
    if (/[\u4e00-\u9fff]/.test(firstThought)) {
        const chars = Array.from(firstThought);
        return chars.slice(0, 18).join('') + (chars.length > 18 ? '…' : '');
    }

    const words = firstThought.split(/\s+/).filter(Boolean);
    const title = words.slice(0, 6).join(' ');
    return title.length > 48 ? `${title.slice(0, 47)}…` : title;
}

export function updateIndicatorMap(indicatorMap, chatId, aiId, isActive) {
    const nextMap = { ...indicatorMap };
    const current = nextMap[chatId] || [];
    if (isActive) {
        if (!current.includes(aiId)) {
            nextMap[chatId] = [...current, aiId];
        }
    } else {
        const filtered = current.filter((id) => id !== aiId);
        if (filtered.length === 0) {
            delete nextMap[chatId];
        } else {
            nextMap[chatId] = filtered;
        }
    }
    return nextMap;
}

export function recallLatestAIMessage(chat, aiId) {
    const messageIndex = [...chat.messages]
        .map((message, index) => ({ message, index }))
        .reverse()
        .find(({ message }) => message.senderId === aiId && !message.recalled)?.index;
    if (messageIndex === undefined) return null;

    const messages = [...chat.messages];
    messages[messageIndex] = { ...messages[messageIndex], recalled: true };
    return { ...chat, messages };
}

function lastTimelineMessage(messages) {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].type !== 'tool_event') return messages[i];
    return null;
}

/** Streaming previews are never accepted history. A started tool without
 * a receipt is uncertain, not a successful result (including on restart).
 * A persistence snapshot may drop previews without stopping live tools. */
export function settleReplyArtifacts(chat, aiId = null, settleTools = true) {
    const applies = message => aiId === null || message.senderId === aiId;
    const current = chat.messages || [];
    const messages = current
        .filter(message => !(applies(message) && message.type === 'ai_stream'))
        .map(message => applies(message) && settleTools && message.type === 'tool_event' && message.status === 'loading'
            ? { ...message, status: 'error', outputDetail: 'Tool result not confirmed / 工具结果未确认' }
            : message);
    const staleSummary = (chat.lastMessage?.type === 'ai_stream' ||
        (settleTools && chat.lastMessage?.type === 'tool_event' && chat.lastMessage.status === 'loading')) && applies(chat.lastMessage);
    if (!staleSummary && messages.length === current.length && messages.every((message, index) => message === current[index])) return chat;
    const lastMessage = staleSummary || messages.length !== current.length
        ? lastTimelineMessage(messages)
        : chat.lastMessage;
    return {
        ...chat, messages, lastMessage,
        updatedAt: lastMessage !== chat.lastMessage
            ? lastMessage?.timestamp || chat.createdAt || chat.updatedAt
            : chat.updatedAt,
        ...(chat.pinnedMessages ? { pinnedMessages: chat.pinnedMessages.filter(id => !current.some(message => message.id === id && message.type === 'ai_stream' && applies(message))) } : {}),
    };
}

export function applyAIStreamUpdate(chat, aiId, cleanedContent, timestamp = new Date().toISOString()) {
    if (!cleanedContent) return null;

    const streamIndex = chat.messages.findIndex(
        (message) => message.type === 'ai_stream' && message.senderId === aiId
    );
    const messages = [...chat.messages];
    let streamMessage;
    if (streamIndex >= 0) {
        streamMessage = {
            ...messages[streamIndex],
            content: cleanedContent,
            status: 'streaming',
        };
        messages[streamIndex] = streamMessage;
    } else {
        streamMessage = {
            id: crypto.randomUUID(),
            senderId: aiId,
            type: 'ai_stream',
            content: cleanedContent,
            timestamp,
            status: 'streaming',
            readBy: [],
        };
        messages.push(streamMessage);
    }

    const lastMessage = lastTimelineMessage(messages);
    return {
        ...chat,
        messages,
        lastMessage,
        updatedAt: lastMessage === streamMessage ? timestamp : chat.updatedAt,
    };
}

export function finalizeAIStreamMessage(chat, aiId, cleanedContent, timestamp = new Date().toISOString()) {
    const streamIndex = chat?.messages.findIndex(
        (message) => message.type === 'ai_stream' && message.senderId === aiId
    ) ?? -1;
    if (!chat || streamIndex < 0) {
        return { mode: 'fallback_send', chat: null };
    }
    if (!cleanedContent) {
        return { mode: 'noop', chat: null };
    }

    const finalizedMessage = {
        ...chat.messages[streamIndex],
        content: cleanedContent,
        status: 'sent',
    };
    delete finalizedMessage.type;
    const messages = [...chat.messages];
    messages[streamIndex] = finalizedMessage;
    const lastMessage = lastTimelineMessage(messages);
    return {
        mode: 'finalized',
        chat: {
            ...chat,
            messages,
            lastMessage,
            updatedAt: lastMessage === finalizedMessage ? timestamp : chat.updatedAt,
        },
    };
}

export function buildAIErrorChatUpdate(chat, aiId, details = {}, timestamp = new Date().toISOString()) {
    const statusSuffix = Number.isFinite(details.status) ? `（${details.status}）` : '';
    const isEnglish = details.language === 'en';
    const failureMessages = {
        response_truncated: isEnglish
            ? 'The model reached its response limit. The incomplete answer was hidden; you can retry this message.'
            : '模型回复达到长度上限；为避免展示不完整答案，已将其隐藏。可以重试这条消息。',
        reasoning_only_response: isEnglish
            ? 'The service returned internal reasoning without a final answer. It was hidden; you can retry this message.'
            : '服务只返回了内部推理，没有最终答案；相关内容已隐藏。可以重试这条消息。',
    };
    const content = failureMessages[details.code] || (isEnglish
        ? `I couldn't get a reply from the service${statusSuffix ? ` (${details.status})` : ''}. You can retry this message.`
        : `暂时没能从服务获得回复${statusSuffix}，可以重试这条消息。`);

    const messagesWithoutStream = chat.messages.filter(
        (message) => !(message.type === 'ai_stream' && message.senderId === aiId)
    );
    const existingError = messagesWithoutStream.find(
        (message) =>
            message.type === 'ai_error' &&
            message.senderId === aiId &&
            message.retryUserMessageId === details.userMessageId
    );
    if (existingError) return null;

    const errorMessage = {
        id: crypto.randomUUID(),
        senderId: aiId,
        type: 'ai_error',
        status: 'error',
        errorCode: details.code || 'reply_failed',
        errorStatus: details.status || null,
        retryUserMessageId: details.userMessageId || null,
        content,
        timestamp,
        readBy: [],
    };
    return {
        ...chat,
        messages: [...messagesWithoutStream, errorMessage],
        lastMessage: errorMessage,
        updatedAt: errorMessage.timestamp,
    };
}

export function prepareAIRetryChatUpdate(chat, errorMessageId, currentUserId = 'user-me') {
    const errorMessage = chat.messages.find(
        (message) => message.id === errorMessageId && message.type === 'ai_error'
    );
    if (!errorMessage) return { ok: false, error: 'error_message_not_found' };

    const userMessage = chat.messages.find(
        (message) => message.id === errorMessage.retryUserMessageId && message.senderId === currentUserId && !message.recalled
    );
    const latestUserMessage = [...chat.messages]
        .reverse()
        .find((message) => message.senderId === currentUserId);
    if (!userMessage || latestUserMessage?.id !== userMessage.id) {
        return { ok: false, error: 'turn_is_stale' };
    }

    const messages = chat.messages.filter((message) => message.id !== errorMessageId);
    return {
        ok: true,
        responderId: errorMessage.senderId,
        triggerMessage: userMessage,
        chat: {
            ...chat,
            messages,
            lastMessage: lastTimelineMessage(messages),
            updatedAt: lastTimelineMessage(messages)?.timestamp || userMessage.timestamp,
        },
    };
}

export function createToolEventMessage(aiId, toolName, args, nowIso = new Date().toISOString()) {
    const msgId = `tool-evt-${crypto.randomUUID()}`;
    return {
        id: msgId,
        senderId: aiId,
        type: 'tool_event',
        toolName,
        status: 'loading',
        inputSummary: buildToolInputSummary(toolName, args),
        outputDetail: null,
        startedAt: nowIso,
        timestamp: nowIso,
        content: '',
        readBy: [],
    };
}

export function completeToolEventChatUpdate(chat, msgId, result, error, completedAt = new Date().toISOString()) {
    const msgIndex = chat.messages.findIndex((m) => m.id === msgId && m.type === 'tool_event' && m.status === 'loading');
    if (msgIndex === -1) return null;

    const raw = String(error ? error : (result || ''));
    const outputDetail = raw.length > 500 ? raw.slice(0, 497) + '…' : raw;
    const startedAt = new Date(
        chat.messages[msgIndex].startedAt || chat.messages[msgIndex].timestamp
    ).getTime();
    const durationMs = Number.isFinite(startedAt)
        ? Math.max(0, new Date(completedAt).getTime() - startedAt)
        : null;

    const updatedMsg = {
        ...chat.messages[msgIndex],
        status: error ? 'error' : 'success',
        outputDetail,
        completedAt,
        durationMs,
    };

    const updatedMessages = [...chat.messages];
    updatedMessages[msgIndex] = updatedMsg;
    return { ...chat, messages: updatedMessages };
}

export function selectTurnResponder(chat, personas, currentUserId = 'user-me', randomFn = Math.random) {
    const candidates = (chat.participants || [])
        .filter((id) => id !== currentUserId)
        .map((id) => personas.find((p) => p.id === id))
        .filter(Boolean);

    if (candidates.length === 0) return null;
    if (String(chat.lastMessage?.content || '').startsWith('[System]')) return null;

    const isDirect = chat.participants.length === 2;
    const messageText = String(chat.lastMessage?.content || '');
    const mentioned = candidates.filter((ai) =>
        [ai.name, ai.name_zh]
            .filter(Boolean)
            .some((name) => messageText.includes(`@${name}`))
    );

    const responder = isDirect
        ? candidates[0]
        : mentioned[0] || candidates[Math.floor(randomFn() * candidates.length)];
    if (!responder) return null;
    return { responder, isDirect };
}

export function collectRecentGroupMessages(chats, excludeChatId, actorId = null) {
    return chats
        .filter((c) => c.id !== excludeChatId && c.participants.length > 2 && (!actorId || c.participants.includes(actorId)))
        .flatMap((c) =>
            c.messages.filter(m => !m.recalled && !['ai_stream', 'tool_event', 'ai_error'].includes(m.type)).slice(-5).map((m) => ({
                ...m,
                participants: c.participants,
                sourceChatId: c.id,
            }))
        )
        .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
        .slice(-4);
}
