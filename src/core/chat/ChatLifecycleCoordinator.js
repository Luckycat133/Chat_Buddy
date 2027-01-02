import { getDirectPeerId, getChatActivityTimestamp, isTaskParticipant } from './ChatNormalizer';
import { deriveChatTitle } from './ChatAIOperator';
import { resolveHistoryMessage } from './MessageHistory';

function buildCompositeTurnKey(chatId, aiId) {
    const chatPart = String(chatId ?? '');
    const aiPart = String(aiId ?? '');
    return `${chatPart.length}:${chatPart}:${aiPart}`;
}

/**
 * Tracks active per-(chatId, aiId) AbortControllers and monotonic turn epochs
 * with length-prefixed composite keys so colon-containing IDs never collide
 * across chats and stale callbacks cannot mutate indicator or message state.
 */
export class ChatTurnControllerRegistry {
    constructor() {
        this._entries = new Map();
        this._nextEpoch = 0;
    }

    beginTurn(chatId, aiId, sourceChatIds = [], peerPersonaIds = []) {
        const key = buildCompositeTurnKey(chatId, aiId);
        const existing = this._entries.get(key);
        if (existing) {
            existing.controller.abort('superseded_turn');
        }
        const controller = new AbortController();
        this._nextEpoch += 1;
        const epoch = this._nextEpoch;
        this._entries.set(key, {
            chatId: String(chatId ?? ''),
            aiId: String(aiId ?? ''),
            controller,
            epoch,
            sourceChatIds: new Set(sourceChatIds),
            peerPersonaIds: new Set(peerPersonaIds),
        });
        return { controller, signal: controller.signal, epoch };
    }

    isCurrentTurn(chatId, aiId, controllerOrEpoch) {
        const entry = this._entries.get(buildCompositeTurnKey(chatId, aiId));
        if (!entry || entry.controller.signal.aborted) return false;
        if (typeof controllerOrEpoch === 'number') {
            return entry.epoch === controllerOrEpoch;
        }
        return entry.controller === controllerOrEpoch;
    }

    finishTurn(chatId, aiId, controller) {
        const key = buildCompositeTurnKey(chatId, aiId);
        const entry = this._entries.get(key);
        if (!entry || entry.controller !== controller) {
            return false;
        }
        this._entries.delete(key);
        return !controller.signal.aborted;
    }

    hasTurn(chatId, aiId) {
        return this._entries.has(buildCompositeTurnKey(chatId, aiId));
    }

    hasChatTurns(chatId) {
        return [...this._entries.values()].some(entry => entry.chatId === String(chatId ?? ''));
    }

    abortMatching(predicate, reason) {
        const stopped = [...this._entries.entries()].filter(([, entry]) => predicate(entry));
        // Remove every matching authority before notifying potentially
        // synchronous abort listeners; a fresh turn is not an old entry.
        for (const [key] of stopped) this._entries.delete(key);
        for (const [, entry] of stopped) entry.controller.abort(reason);
        return stopped.map(([, { chatId, aiId }]) => ({ chatId, aiId }));
    }

    abortChatTurns(chatId) {
        return this.abortMatching(entry => entry.chatId === String(chatId ?? ''), 'chat_reset').length;
    }

    abortAffectedTurns(chatId, reason = 'chat_reset') {
        const targetChatId = String(chatId ?? '');
        return this.abortMatching(entry => entry.chatId === targetChatId || entry.sourceChatIds.has(targetChatId), reason);
    }

    abortPersonaTurns(aiId) {
        return this.abortMatching(entry => entry.aiId === String(aiId ?? '') || entry.peerPersonaIds.has(aiId), 'persona_changed');
    }

    abortAllTurns() {
        return this.abortMatching(() => true, 'engine_destroyed');
    }

    get size() {
        return this._entries.size;
    }
}

function cancelSchedulesMatching(scheduledMessages, predicate) {
    for (const [key, entry] of scheduledMessages.entries()) {
        if (predicate(entry)) {
            clearTimeout(entry.timeoutId);
            scheduledMessages.delete(key);
        }
    }
}
export function cancelSchedulesForChat(scheduledMessages, chatId) {
    cancelSchedulesMatching(scheduledMessages, entry => entry.chatId === String(chatId));
}
export function cancelSchedulesForPersona(scheduledMessages, personaId) {
    cancelSchedulesMatching(scheduledMessages, entry => entry.aiId === String(personaId));
}
export function clearAllScheduledMessages(scheduledMessages) {
    cancelSchedulesMatching(scheduledMessages, () => true);
}

export function scheduleProactiveChatMessage({
    scheduledMessages,
    chatId,
    ai,
    minutes,
    getChat,
    onSendProactive,
}) {
    if (!ai?.id || !scheduledMessages) return;
    const numericMinutes = Number(minutes);
    const parsedMinutes = Number.isFinite(numericMinutes)
        ? Math.max(1, Math.min(numericMinutes, 24 * 60))
        : 1;
    const scheduleKey = buildCompositeTurnKey(chatId, ai.id);
    const existing = scheduledMessages.get(scheduleKey);
    if (existing) clearTimeout(existing.timeoutId);

    console.log(`[ChatEngine] Scheduling proactive msg for ${ai.name} in ${parsedMinutes}m`);

    const entry = { chatId: String(chatId), aiId: String(ai.id), timeoutId: null };
    entry.timeoutId = setTimeout(() => {
        if (scheduledMessages.get(scheduleKey) !== entry) return;
        scheduledMessages.delete(scheduleKey);
        const chat = getChat(chatId);
        if (!chat || !Array.isArray(chat.messages) || chat.messages.length === 0) return;
        const lastMsg = chat.messages[chat.messages.length - 1];
        if (!lastMsg) return;
        const lastTimestampMs = new Date(lastMsg.timestamp).getTime();
        if (!Number.isFinite(lastTimestampMs)) return;
        const timeDiff = Date.now() - lastTimestampMs;
        if (timeDiff > parsedMinutes * 60 * 1000 * 0.8) {
            onSendProactive(chatId, '回来时跟我说一声，我还在这里。', ai.id);
        }
    }, parsedMinutes * 60 * 1000);

    scheduledMessages.set(scheduleKey, entry);
}

export function resolveOrCreateChatRecord(
    chats,
    { name, participantIds, avatar = null, personas = [], currentUserId = 'user-me' }
) {
    const normalizedParticipantIds = [
        ...new Set((participantIds || []).filter((id) => id && id !== currentUserId)),
    ];
    const isDirect = normalizedParticipantIds.length === 1;
    const directPeerId = isDirect ? normalizedParticipantIds[0] : null;

    if (isDirect && !isTaskParticipant(directPeerId, personas, currentUserId)) {
        const existingDirectChat = chats
            .filter((chat) => getDirectPeerId(chat, currentUserId) === directPeerId)
            .sort((a, b) => new Date(getChatActivityTimestamp(b)) - new Date(getChatActivityTimestamp(a)))[0];

        if (existingDirectChat) {
            const needsUpdate = (!existingDirectChat.avatar && avatar) ||
                (!existingDirectChat.name || existingDirectChat.name === 'New Chat');
            return {
                mode: 'reuse',
                chatId: existingDirectChat.id,
                updates: needsUpdate
                    ? {
                        avatar: existingDirectChat.avatar || avatar,
                        name: existingDirectChat.name && existingDirectChat.name !== 'New Chat'
                            ? existingDirectChat.name
                            : (name || existingDirectChat.name),
                    }
                    : null,
            };
        }
    }

    const nowIso = new Date().toISOString();
    const newChat = {
        id: crypto.randomUUID(),
        name,
        avatar,
        participants: [currentUserId, ...normalizedParticipantIds],
        admins: [currentUserId],
        messages: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        theme: 'default',
        settings: { muteValues: {} },
        polls: [],
    };
    return { mode: 'create', chat: newChat, chatId: newChat.id };
}

export function buildDeletedMessageChatUpdate(chat, messageId) {
    const existingMessages = Array.isArray(chat.messages) ? chat.messages : [];
    const updatedMessages = existingMessages.filter((m) => m.id !== messageId);
    const removedMessage = updatedMessages.length !== existingMessages.length;
    const lastMessage = updatedMessages[updatedMessages.length - 1] || null;
    return {
        ...chat,
        messages: updatedMessages,
        lastMessage,
        updatedAt: removedMessage
            ? (lastMessage?.timestamp || chat.createdAt || chat.updatedAt)
            : chat.updatedAt,
        pinnedMessages: (chat.pinnedMessages || []).filter((id) => id !== messageId),
    };
}

export function buildPinnedMessageChatUpdate(chat, messageId, isPinned) {
    const pinnedMessages = chat.pinnedMessages || [];
    if (isPinned && pinnedMessages.includes(messageId)) return null;

    const newPinned = isPinned
        ? [...pinnedMessages, messageId]
        : pinnedMessages.filter((id) => id !== messageId);
    return { ...chat, pinnedMessages: newPinned };
}

export function buildMarkedReadChatUpdate(chat, readerId = 'user-me') {
    let hasChanges = false;
    const updatedMessages = chat.messages.map((msg) => {
        if (msg.senderId !== readerId) {
            const readBy = msg.readBy || [];
            if (!readBy.includes(readerId)) {
                hasChanges = true;
                return { ...msg, readBy: [...readBy, readerId] };
            }
        }
        return msg;
    });
    return hasChanges ? { ...chat, messages: updatedMessages } : null;
}

export function readChatMessageStatus(chats, messageId, chatId) {
    const chat = chats.find((c) => c.id === chatId);
    if (!chat) return { readBy: [], isRead: false };

    const message = chat.messages.find((m) => m.id === messageId);
    if (!message) return { readBy: [], isRead: false };

    const readBy = message.readBy || [];
    return {
        readBy,
        isRead: readBy.length > 0,
        readCount: readBy.length,
    };
}

export function deriveTaskAutoTitle(chat, personas, currentUserId = 'user-me') {
    if (chat.messages.length !== 1 || chat.participants.length !== 2) return null;
    const aiId = chat.participants.find((p) => p !== currentUserId);
    const ai = personas.find((p) => p.id === aiId);
    if (!ai || ai.agentType !== 'task-specialist') return null;

    const firstMessage = chat.messages[0]?.content;
    if (!firstMessage) return null;
    return deriveChatTitle(firstMessage) || null;
}

export function prepareAppendedMessageChatUpdate({
    chat,
    content,
    senderId = 'user-me',
    currentUserId = 'user-me',
    quotedMessageId = null,
    personas = [],
    cleanMessageContent,
    cleanPersonaMessageContent,
    isAIResponding = false,
}) {
    const isSelfSender = senderId === currentUserId;
    const cleaned = isSelfSender
        ? (typeof content === 'string' ? content.trim() : '')
        : cleanPersonaMessageContent(
            content,
            personas.find((persona) => persona.id === senderId),
            cleanMessageContent
        );
    if (!cleaned) return { status: 'empty' };

    const isDirectChat = chat.participants?.length === 2;
    if (isSelfSender && isDirectChat && isAIResponding) {
        return { status: 'busy', response: { success: false, error: 'ai_busy' } };
    }

    const newMessage = {
        id: crypto.randomUUID(),
        senderId,
        content: cleaned,
        timestamp: new Date().toISOString(),
        status: 'sent',
        quotedMessageId,
        readBy: [],
    };
    const messagesBeforeAppend = isSelfSender
        ? chat.messages.filter((message) => message.type !== 'ai_error')
        : chat.messages;
    const updatedChat = {
        ...chat,
        messages: [...messagesBeforeAppend, newMessage],
        lastMessage: newMessage,
        updatedAt: newMessage.timestamp,
    };
    return { status: 'appended', updatedChat, newMessage };
}

export function resolveBookmarkRecord(
    chats,
    personas,
    chatId,
    messageId,
    currentUserId = 'user-me'
) {
    const resolved = resolveHistoryMessage(chats, chatId, messageId);
    if (!resolved) return { ok: false, error: chats.some(c => c?.id === chatId) ? 'Message not found' : 'Chat not found' };
    const { chat, message } = resolved;
    const sender = personas.find((p) => p.id === message.senderId);
    const senderName = message.senderId === currentUserId ? 'You' : (sender?.name || 'Unknown');
    return {
        ok: true,
        payload: {
            messageId,
            chatId,
            content: message.content,
            senderId: message.senderId,
            senderName,
            chatName: chat.name,
        },
    };
}
