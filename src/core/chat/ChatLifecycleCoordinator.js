import { getDirectPeerId, getChatActivityTimestamp, isTaskParticipant } from './ChatNormalizer';
import { deriveChatTitle } from './ChatAIOperator';

/**
 * Tracks active per-(chatId, aiId) AbortControllers so clearing, deleting, or
 * destroying a session cancels in-flight AI turns immediately and prevents
 * stale callbacks from mutating indicator state or appending orphan messages.
 */
export class ChatTurnControllerRegistry {
    constructor() {
        this._controllers = new Map();
    }

    beginTurn(chatId, aiId) {
        const key = `${chatId}:${aiId}`;
        const existing = this._controllers.get(key);
        if (existing) {
            existing.abort('superseded_turn');
        }
        const controller = new AbortController();
        this._controllers.set(key, controller);
        return { controller, signal: controller.signal };
    }

    finishTurn(chatId, aiId, controller) {
        const key = `${chatId}:${aiId}`;
        if (this._controllers.get(key) !== controller) {
            return false;
        }
        this._controllers.delete(key);
        return !controller.signal.aborted;
    }

    abortChatTurns(chatId) {
        let count = 0;
        for (const [key, controller] of this._controllers.entries()) {
            if (key.startsWith(`${chatId}:`)) {
                this._controllers.delete(key);
                controller.abort('chat_reset');
                count += 1;
            }
        }
        return count;
    }

    abortAllTurns() {
        for (const controller of this._controllers.values()) {
            controller.abort('engine_destroyed');
        }
        this._controllers.clear();
    }

    get size() {
        return this._controllers.size;
    }
}

export function cancelSchedulesForChat(scheduledMessages, chatId) {
    for (const [key, timeoutId] of scheduledMessages.entries()) {
        if (key.startsWith(`${chatId}:`)) {
            clearTimeout(timeoutId);
            scheduledMessages.delete(key);
        }
    }
}

export function clearAllScheduledMessages(scheduledMessages) {
    for (const timeoutId of scheduledMessages.values()) {
        clearTimeout(timeoutId);
    }
    scheduledMessages.clear();
}

export function scheduleProactiveChatMessage({
    scheduledMessages,
    chatId,
    ai,
    minutes,
    getChat,
    onSendProactive,
}) {
    const parsedMinutes = Math.max(1, Math.min(Number(minutes) || 1, 24 * 60));
    const scheduleKey = `${chatId}:${ai.id}`;
    const existing = scheduledMessages.get(scheduleKey);
    if (existing) clearTimeout(existing);

    console.log(`[ChatEngine] Scheduling proactive msg for ${ai.name} in ${parsedMinutes}m`);

    const timeoutId = setTimeout(() => {
        scheduledMessages.delete(scheduleKey);
        const chat = getChat(chatId);
        if (!chat) return;
        const lastMsg = chat.messages[chat.messages.length - 1];
        if (!lastMsg) return;
        const timeDiff = Date.now() - new Date(lastMsg.timestamp).getTime();
        if (timeDiff > parsedMinutes * 60 * 1000 * 0.8) {
            onSendProactive(chatId, '回来时跟我说一声，我还在这里。', ai.id);
        }
    }, parsedMinutes * 60 * 1000);

    scheduledMessages.set(scheduleKey, timeoutId);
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
        admins: ['user-me'],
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
    const updatedMessages = chat.messages.filter((m) => m.id !== messageId);
    const lastMessage = updatedMessages[updatedMessages.length - 1] || null;
    return {
        ...chat,
        messages: updatedMessages,
        lastMessage,
        updatedAt: lastMessage?.timestamp || chat.createdAt || chat.updatedAt,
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

export function deriveTaskAutoTitle(chat, personas) {
    if (chat.messages.length !== 1 || chat.participants.length !== 2) return null;
    const aiId = chat.participants.find((p) => p !== 'user-me');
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
    quotedMessageId = null,
    personas = [],
    cleanMessageContent,
    cleanPersonaMessageContent,
    isAIResponding = false,
}) {
    const cleaned = senderId === 'user-me'
        ? (typeof content === 'string' ? content.trim() : '')
        : cleanPersonaMessageContent(
            content,
            personas.find((persona) => persona.id === senderId),
            cleanMessageContent
        );
    if (!cleaned) return { status: 'empty' };

    const isDirectChat = chat.participants?.length === 2;
    if (senderId === 'user-me' && isDirectChat && isAIResponding) {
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
    const messagesBeforeAppend = senderId === 'user-me'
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

export function resolveBookmarkRecord(chats, personas, chatId, messageId) {
    const chat = chats.find((c) => c.id === chatId);
    if (!chat) return { ok: false, error: 'Chat not found' };

    const message = chat.messages.find((m) => m.id === messageId);
    if (!message) return { ok: false, error: 'Message not found' };

    const sender = personas.find((p) => p.id === message.senderId);
    const senderName = message.senderId === 'user-me' ? 'You' : (sender?.name || 'Unknown');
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
