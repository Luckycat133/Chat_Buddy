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
    settleReplyArtifacts,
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
    if (engine._turnRegistry.hasChatTurns(chatId) || engine.typingIndicators[chatId]?.length || engine.editingIndicators[chatId]?.length) {
        return { success: false, error: 'ai_busy' };
    }

    const prepared = prepareAIRetryChatUpdate(
        engine.chats[chatIndex],
        errorMessageId,
        engine.currentUserId
    );
    if (!prepared.ok) return { success: false, error: prepared.error };
    if (!prepared.chat.participants.includes(engine.currentUserId) ||
        !prepared.chat.participants.includes(prepared.responderId) ||
        !engine.personas.some(persona => persona.id === prepared.responderId)) {
        return { success: false, error: 'responder_unavailable' };
    }

    const generation = engine._hydrationGeneration;
    engine._replaceChatAt(chatIndex, prepared.chat);
    engine.save();
    if (generation !== engine._hydrationGeneration) return { success: false, error: 'turn_is_stale' };
    engine._triggerAIResponse(prepared.chat, {
        triggerMessage: prepared.triggerMessage,
        responderId: prepared.responderId,
        retry: true,
    });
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

/** Clear transient state only for the turn whose authority was retired. */
export function settleTurnState(engine, chatId, aiId) {
    engine.typingIndicators = updateIndicatorMap(engine.typingIndicators, chatId, aiId, false);
    engine.editingIndicators = updateIndicatorMap(engine.editingIndicators, chatId, aiId, false);
    const idx = engine.chats.findIndex(chat => chat.id === chatId);
    if (idx !== -1) {
        const settled = settleReplyArtifacts(engine.chats[idx], aiId);
        if (settled !== engine.chats[idx]) {
            engine._replaceChatAt(idx, settled);
            engine.save();
            return;
        }
    }
    engine._notify();
}

function callbacksForTurn(engine, chatId, ai, epoch) {
    const toolIds = new Set();
    const current = () => engine._turnRegistry.isCurrentTurn(chatId, ai.id, epoch) &&
        engine.personas.some(persona => persona === ai) &&
        engine.chats.some(chat => chat.id === chatId && chat.participants.includes(ai.id) && chat.participants.includes(engine.currentUserId));
    const matches = (id, actor) => id === chatId && actor === ai.id && current();
    // The captured epoch, not "whatever turn is currently running", owns
    // every callback. Even uncooperative providers may deliver late work.
    return {
        onTyping: (id, actor, active) => { if (matches(id, actor)) engine._handleAITyping(id, actor, active); },
        onEditing: (id, actor, active) => { if (matches(id, actor)) engine._handleAIEditing(id, actor, active); },
        onRecall: (id, actor) => { if (matches(id, actor)) engine._handleAIRecall(id, actor); },
        onStream: (id, actor, text) => { if (matches(id, actor)) engine._handleAIStream(id, actor, text); },
        onMessage: (id, content, actor) => { if (matches(id, actor)) engine._handleAIMessage(id, content, actor); },
        onError: (id, actor, details) => { if (matches(id, actor)) engine._handleAIError(id, actor, details); },
        onSchedule: (id, persona, minutes) => { if (matches(id, persona?.id)) engine._handleAISchedule(id, ai, minutes); },
        onToolStart: (id, actor, name, args) => {
            if (!matches(id, actor)) return null;
            const msgId = engine._handleToolStart(id, actor, name, args);
            if (msgId) toolIds.add(msgId);
            return msgId;
        },
        onToolEnd: (id, msgId, result, error) => {
            if (id === chatId && current() && toolIds.delete(msgId)) {
                engine._handleToolEnd(id, msgId, result, error);
            }
        },
    };
}

export function triggerAIResponse(engine, chat, options = {}) {
    if (engine._destroying) return false;
    const live = engine.chats.find(candidate => candidate.id === chat.id);
    const trigger = options.triggerMessage || chat.lastMessage;
    if (!live || !trigger?.id || trigger.senderId !== engine.currentUserId || trigger.recalled ||
        !live.participants.includes(engine.currentUserId)) return false;
    const latest = [...live.messages].reverse().find(message => message.senderId === engine.currentUserId);
    if (latest?.id !== trigger.id || latest.recalled) return false;
    // One normal dispatch per latest accepted user message, even if the
    // same callback re-enters after the provider completes or selects a
    // different random group responder. Only an explicit error retry may
    // reopen that trigger.
    const receipts = engine._replyTriggers.get(chat.id) ?? new Set();
    if (!options.retry && receipts.has(trigger.id)) return false;

    const responder = options.responderId
        ? engine.personas.find(persona => persona.id === options.responderId && live.participants.includes(persona.id))
        : null;
    const selection = options.responderId
        ? responder && { responder, isDirect: live.participants.length === 2 }
        : selectTurnResponder({ ...live, lastMessage: trigger }, engine.personas, engine.currentUserId);
    if (!selection) return false;
    const { responder: ai, isDirect } = selection;
    receipts.add(trigger.id);
    engine._replyTriggers.set(chat.id, receipts);

    const recentGroupMessages = collectRecentGroupMessages(engine.chats, chat.id, ai.id);
    const personaSnapshot = [...engine.personas];
    // A memory exchange or delegation can consume another persona's
    // authority even outside the current chat. Replacing/removing any
    // possible target revokes that pending cross-persona turn as well.
    const canUsePeer = (ai.memory?.enabled && ai.memory?.longTermEnabled) ||
        (ai.toolsEnabled === true && Array.isArray(ai.tools) && ai.tools.some(tool => tool?.name === 'delegate_task'));
    const hadPrevious = engine._turnRegistry.hasTurn(chat.id, ai.id);
    const { controller, signal, epoch } = engine._turnRegistry.beginTurn(
        chat.id, ai.id, recentGroupMessages.map(message => message.sourceChatId),
        canUsePeer ? personaSnapshot.map(persona => persona.id) : []
    );
    // Superseding a group reply may leave a partial stream; it must not be
    // promoted or merged into the next turn from the same actor.
    if (hadPrevious) settleTurnState(engine, chat.id, ai.id);
    const callbacks = callbacksForTurn(engine, chat.id, ai, epoch);
    const onFailure = error => {
        if (signal.aborted || error?.name === 'AbortError') return;
        console.error('[ChatEngine] AI turn failed:', error);
        callbacks.onError(chat.id, ai.id, { code: 'pipeline_error', userMessageId: trigger.id });
    };
    const onFinish = () => {
        if (engine._turnRegistry.finishTurn(chat.id, ai.id, controller)) {
            settleTurnState(engine, chat.id, ai.id);
        }
    };

    let result;
    try {
        // Synchronous provider/context errors must reach the same terminal
        // path as asynchronous rejection. Register busy before callbacks.
        callbacks.onTyping(chat.id, ai.id, true);
        if (signal.aborted) return false;
        const baseContext = engine._contextProvider?.(ai.id) || {};
        if (signal.aborted) return false;
        const context = { ...baseContext, recentGroupMessages, isGroupChat: !isDirect, signal, callbacks,
            memoryCaptureMessageId: !options.retry && options.memoryCaptureMessageId === trigger.id ? trigger.id : null };
        const snapshot = engine.chats.find(candidate => candidate.id === chat.id);
        result = engine.aiPipeline.processTurn(snapshot, personaSnapshot, ai, context);
    } catch (error) {
        try { onFailure(error); } finally { onFinish(); }
        return true;
    }
    Promise.resolve(result).catch(onFailure).finally(onFinish);
    return true;
}
