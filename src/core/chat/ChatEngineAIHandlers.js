import { cleanMessageContent } from '../../features/chat/services/chatService';
import {
    applyAIStreamUpdate,
    buildAIErrorChatUpdate,
    cleanPersonaMessageContent,
    collectRecentGroupMessages,
    completeToolEventChatUpdate,
    createToolEventMessage,
    finalizeAIStreamMessage,
    prepareAIRetryChatUpdate,
    recallLatestAIMessage,
    selectTurnResponder,
    updateIndicatorMap,
} from './ChatAIOperator';

export function handleAITyping(engine, chatId, aiId, isTyping) {
    if (isTyping && !engine.chats.some((c) => c.id === chatId)) return;
    if (!isTyping && !engine.typingIndicators[chatId]?.includes(aiId)) return;
    engine.typingIndicators = updateIndicatorMap(engine.typingIndicators, chatId, aiId, isTyping);
    engine._notify();
}

export function handleAIEditing(engine, chatId, aiId, isEditing) {
    if (isEditing && !engine.chats.some((c) => c.id === chatId)) return;
    if (!isEditing && !engine.editingIndicators[chatId]?.includes(aiId)) return;
    engine.editingIndicators = updateIndicatorMap(engine.editingIndicators, chatId, aiId, isEditing);
    engine._notify();
}

export function handleAIRecall(engine, chatId, aiId) {
    const chatIndex = engine.chats.findIndex((c) => c.id === chatId);
    if (chatIndex === -1) return;
    const updatedChat = recallLatestAIMessage(engine.chats[chatIndex], aiId);
    if (!updatedChat) return;

    engine._replaceChatAt(chatIndex, updatedChat);
    engine.save();
}

export function handleAIStream(engine, chatId, aiId, content) {
    const chatIndex = engine.chats.findIndex((c) => c.id === chatId);
    if (chatIndex === -1) return;

    const cleaned = cleanPersonaMessageContent(
        content,
        engine.personas.find((persona) => persona.id === aiId),
        cleanMessageContent
    );
    const updatedChat = applyAIStreamUpdate(engine.chats[chatIndex], aiId, cleaned);
    if (!updatedChat) return;

    engine._replaceChatAt(chatIndex, updatedChat);
    engine._notify();
}

export function handleAIMessage(engine, chatId, content, aiId) {
    const chatIndex = engine.chats.findIndex((c) => c.id === chatId);
    const chat = chatIndex >= 0 ? engine.chats[chatIndex] : null;
    const cleaned = cleanPersonaMessageContent(
        content,
        engine.personas.find((persona) => persona.id === aiId),
        cleanMessageContent
    );
    const outcome = finalizeAIStreamMessage(chat, aiId, cleaned);
    if (outcome.mode === 'fallback_send') {
        engine.sendMessage(chatId, content, aiId);
        return;
    }
    if (outcome.mode === 'finalized' && outcome.chat) {
        engine._replaceChatAt(chatIndex, outcome.chat);
        engine.save();
    }
}

export function handleAIError(engine, chatId, aiId, details = {}) {
    const chatIndex = engine.chats.findIndex((c) => c.id === chatId);
    if (chatIndex === -1) return;

    const updatedChat = buildAIErrorChatUpdate(engine.chats[chatIndex], aiId, details);
    if (!updatedChat) return;

    engine._replaceChatAt(chatIndex, updatedChat);
    engine.save();
}

export function retryAIResponse(engine, chatId, errorMessageId) {
    const chatIndex = engine.chats.findIndex((chat) => chat.id === chatId);
    if (chatIndex === -1) return { success: false, error: 'chat_not_found' };
    if (engine.typingIndicators[chatId]?.length || engine.editingIndicators[chatId]?.length) {
        return { success: false, error: 'ai_busy' };
    }

    const prepared = prepareAIRetryChatUpdate(
        engine.chats[chatIndex],
        errorMessageId,
        engine.currentUserId
    );
    if (!prepared.ok) return { success: false, error: prepared.error };

    engine._replaceChatAt(chatIndex, prepared.chat);
    engine.save();
    engine._triggerAIResponse(prepared.chat);
    return { success: true };
}

export function handleToolStart(engine, chatId, aiId, toolName, args) {
    const chatIndex = engine.chats.findIndex((c) => c.id === chatId);
    if (chatIndex === -1) return null;

    const toolMsg = createToolEventMessage(aiId, toolName, args);
    const updatedChat = {
        ...engine.chats[chatIndex],
        messages: [...engine.chats[chatIndex].messages, toolMsg],
    };
    engine._replaceChatAt(chatIndex, updatedChat);
    engine._notify();
    return toolMsg.id;
}

export function handleToolEnd(engine, chatId, msgId, result, error) {
    if (!msgId) return;
    const chatIndex = engine.chats.findIndex((c) => c.id === chatId);
    if (chatIndex === -1) return;

    const updatedChat = completeToolEventChatUpdate(engine.chats[chatIndex], msgId, result, error);
    if (!updatedChat) return;

    engine._replaceChatAt(chatIndex, updatedChat);
    engine.save();
}

export function triggerAIResponse(engine, chat) {
    const selection = selectTurnResponder(chat, engine.personas, engine.currentUserId);
    if (!selection) return;
    const { responder: ai, isDirect } = selection;

    const { controller, signal } = engine._turnRegistry.beginTurn(chat.id, ai.id);
    const recentGroupMessages = collectRecentGroupMessages(engine.chats, chat.id);
    const baseContext = engine._contextProvider?.(ai.id) || {};
    const context = { ...baseContext, recentGroupMessages, isGroupChat: !isDirect, signal };

    engine._handleAITyping(chat.id, ai.id, true);
    Promise.resolve(engine.aiPipeline.processTurn(chat, engine.personas, ai, context))
        .catch((error) => {
            if (signal.aborted || error?.name === 'AbortError') return;
            console.error('[ChatEngine] AI turn failed:', error);
            engine._handleAIError(chat.id, ai.id, {
                code: 'pipeline_error',
                userMessageId: chat.lastMessage?.senderId === 'user-me' ? chat.lastMessage.id : null,
            });
        })
        .finally(() => {
            if (engine._turnRegistry.finishTurn(chat.id, ai.id, controller)) {
                engine._handleAITyping(chat.id, ai.id, false);
            }
        });
}
