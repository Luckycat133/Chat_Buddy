import { storage } from '../../services/storage/StorageService';
import { AIPipeline } from './AIPipeline';
import { dedupeDirectSocialChats } from './ChatDeduplicator';
import { votePoll, POLL_NOT_FOUND } from './ChatPollManager';
import chatStorage from '../../services/storage/ChatStorageService';
import { cleanMessageContent } from '../../features/chat/services/chatService';
import { extractGroupMemoriesAsync } from '../memory/ContextCompressor';
import { getPresenceMap } from '../presence/PresenceService';
import { checkReEngagement } from '../presence/GreetingService';
import { getMoodMap } from '../presence/MoodService';
import { addBookmark, removeBookmark, getBookmarks, isBookmarked } from '../../features/chat/services/BookmarkService';
import {
    DEFAULT_CHAT_MIGRATION_FLAG,
    DEFAULT_CHAT_STORAGE_CANDIDATES,
    DEFAULT_CHAT_STORAGE_KEY,
    DEFAULT_MIGRATION_META_KEY,
    flushPendingChatSave,
    hydrateChatsFromIndexedDB,
    loadChatsWithMigration,
    scheduleDebouncedChatSave,
} from './ChatPersistenceStore';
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
import {
    buildDeletedMessageChatUpdate,
    buildMarkedReadChatUpdate,
    buildPinnedMessageChatUpdate,
    cancelSchedulesForChat,
    ChatTurnControllerRegistry,
    clearAllScheduledMessages,
    deriveTaskAutoTitle,
    prepareAppendedMessageChatUpdate,
    readChatMessageStatus,
    resolveBookmarkRecord,
    resolveOrCreateChatRecord,
    scheduleProactiveChatMessage,
} from './ChatLifecycleCoordinator';

export { deriveChatTitle } from './ChatAIOperator';

/**
 * Domain Layer: Chat Engine
 * Coordinates state subscriptions, persistence (ChatPersistenceStore),
 * session/turn lifecycle (ChatLifecycleCoordinator), and AI turn reducers
 * (ChatAIOperator + AIPipeline).
 */
export class ChatEngine {
    constructor() {
        this.storageKey = DEFAULT_CHAT_STORAGE_KEY;
        this.storageKeyCandidates = [...DEFAULT_CHAT_STORAGE_CANDIDATES];
        this.migrationMetaKey = DEFAULT_MIGRATION_META_KEY;
        this.chatMigrationFlag = DEFAULT_CHAT_MIGRATION_FLAG;
        this.chats = [];
        this.currentUserId = 'user-me';
        this.personas = [];
        this.listeners = new Set();

        this.typingIndicators = {};
        this.editingIndicators = {};
        this.presenceMap = {};
        this.moodMap = {};
        this._scheduledMessages = new Map();
        this._turnRegistry = new ChatTurnControllerRegistry();
        this._saveTimer = null;
        this._mutationRevision = 0;
        this._hydrationGeneration = 0;

        this._onUserMessageCallbacks = [];
        this._contextProvider = null;

        this.aiPipeline = new AIPipeline({
            onTyping: this._handleAITyping.bind(this),
            onEditing: this._handleAIEditing.bind(this),
            onRecall: this._handleAIRecall.bind(this),
            onMessage: this._handleAIMessage.bind(this),
            onStream: this._handleAIStream.bind(this),
            onError: this._handleAIError.bind(this),
            onSchedule: this._handleAISchedule.bind(this),
            onLog: (msg, data) => console.log(`[ChatEngine] ${msg}`, data),
            onToolStart: this._handleToolStart.bind(this),
            onToolEnd: this._handleToolEnd.bind(this),
        });
    }

    init(personas) {
        this.destroy();
        const hydrationGeneration = ++this._hydrationGeneration;
        this._mutationRevision = 0;
        this.personas = personas;
        this.chats = this._loadChatsWithMigration();
        void this._hydrateFromIndexedDB(hydrationGeneration, this._mutationRevision);
        const { chats: dedupedChats, changed } = dedupeDirectSocialChats(
            this.chats,
            this.personas,
            this.currentUserId
        );
        if (changed) {
            this.chats = dedupedChats;
            storage.set(this.storageKey, this.chats);
        }
        console.log('[ChatEngine] Initialized with', this.chats.length, 'chats');

        this._startPresenceUpdates(personas);
        this._startGreetingChecker();
        this._notify();
    }

    async _hydrateFromIndexedDB(
        generation = this._hydrationGeneration,
        revisionAtStart = this._mutationRevision
    ) {
        const result = await hydrateChatsFromIndexedDB({
            chatStorage,
            storage,
            storageKey: this.storageKey,
            storageKeyCandidates: this.storageKeyCandidates,
            isCurrentGeneration: () => generation === this._hydrationGeneration,
            hasConcurrentMutation: () => this._mutationRevision !== revisionAtStart,
            getCurrentChats: () => this.chats,
            personas: this.personas,
            currentUserId: this.currentUserId,
        });
        if (result.status === 'replaced' && result.chats) {
            this.chats = result.chats;
            this._notify();
        }
    }

    _loadChatsWithMigration() {
        return loadChatsWithMigration({
            storage,
            storageKey: this.storageKey,
            storageKeyCandidates: this.storageKeyCandidates,
            migrationMetaKey: this.migrationMetaKey,
            chatMigrationFlag: this.chatMigrationFlag,
        });
    }

    subscribe(callback, { emitCurrent = false } = {}) {
        this.listeners.add(callback);
        if (emitCurrent) callback(this.getState());
        return () => this.listeners.delete(callback);
    }

    addPersona(persona) {
        if (!persona?.id) return;
        const idx = this.personas.findIndex((p) => p.id === persona.id);
        if (idx === -1) this.personas.push(persona);
        else this.personas[idx] = persona;
    }

    removePersona(personaId) {
        this.personas = this.personas.filter((p) => p.id !== personaId);
    }

    registerOnUserMessage(callback) {
        this._onUserMessageCallbacks.push(callback);
        return () => {
            this._onUserMessageCallbacks = this._onUserMessageCallbacks.filter((cb) => cb !== callback);
        };
    }

    setContextProvider(fn) {
        this._contextProvider = fn;
    }

    getState() {
        return {
            chats: this.chats,
            typingIndicators: { ...this.typingIndicators },
            editingIndicators: { ...this.editingIndicators },
            presenceMap: { ...this.presenceMap },
            moodMap: { ...this.moodMap },
        };
    }

    _notify() {
        this.listeners.forEach((cb) => cb(this.getState()));
    }

    _replaceChatAt(index, chat) {
        const nextChats = [...this.chats];
        nextChats[index] = chat;
        this.chats = nextChats;
    }

    save() {
        this._mutationRevision += 1;
        this._notify();
        this._saveTimer = scheduleDebouncedChatSave({
            previousTimer: this._saveTimer,
            storage,
            chatStorage,
            storageKey: this.storageKey,
            getChats: () => this.chats,
        });
    }

    sendMessage(chatId, content, senderId = 'user-me', quotedMessageId = null) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const isAIResponding = Boolean(
            this.typingIndicators[chatId]?.length || this.editingIndicators[chatId]?.length
        );
        const prepared = prepareAppendedMessageChatUpdate({
            chat: this.chats[chatIndex],
            content,
            senderId,
            quotedMessageId,
            personas: this.personas,
            cleanMessageContent,
            cleanPersonaMessageContent,
            isAIResponding,
        });
        if (prepared.status === 'empty') return;
        if (prepared.status === 'busy') return prepared.response;

        const { updatedChat, newMessage } = prepared;
        this._replaceChatAt(chatIndex, updatedChat);
        this.save();

        if (senderId === 'user-me') {
            const aiIds = updatedChat.participants.filter((id) => id !== 'user-me');
            this._onUserMessageCallbacks.forEach((cb) => cb(chatId, aiIds));
            this._checkAutoNaming(updatedChat);
            this._triggerAIResponse(updatedChat);

            if (updatedChat.participants.length > 2) {
                const aiParticipants = aiIds
                    .map((id) => this.personas.find((p) => p.id === id))
                    .filter(Boolean)
                    .map((p) => ({ id: p.id, name: p.name }));
                Promise.resolve(
                    extractGroupMemoriesAsync(updatedChat.messages, chatId, aiParticipants)
                ).catch(() => {});
            }
        }
        return { success: true, messageId: newMessage.id };
    }

    deleteMessage(chatId, messageId) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        this._replaceChatAt(chatIndex, buildDeletedMessageChatUpdate(this.chats[chatIndex], messageId));
        this.save();
    }

    createChat(name, participantIds, avatar = null) {
        const resolution = resolveOrCreateChatRecord(this.chats, {
            name,
            participantIds,
            avatar,
            personas: this.personas,
            currentUserId: this.currentUserId,
        });
        if (resolution.mode === 'reuse') {
            if (resolution.updates) {
                this.updateChat(resolution.chatId, resolution.updates);
            }
            return resolution.chatId;
        }
        this.chats = [resolution.chat, ...this.chats];
        this.save();
        return resolution.chatId;
    }

    updateChat(chatId, updates) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        this._replaceChatAt(chatIndex, { ...this.chats[chatIndex], ...updates });
        this.save();
    }

    pinChat(chatId, isPinned = true) {
        this.updateChat(chatId, { isPinned });
    }

    markChatUnread(chatId, isUnread = true) {
        this.updateChat(chatId, { isUnread });
    }

    deleteChat(chatId) {
        const nextChats = this.chats.filter((c) => c.id !== chatId);
        if (nextChats.length === this.chats.length) return;

        this.chats = nextChats;
        this._turnRegistry.abortChatTurns(chatId);
        delete this.typingIndicators[chatId];
        delete this.editingIndicators[chatId];
        this._cancelSchedulesForChat(chatId);
        this.save();
    }

    clearChatMessages(chatId) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        this._turnRegistry.abortChatTurns(chatId);
        delete this.typingIndicators[chatId];
        delete this.editingIndicators[chatId];
        this._cancelSchedulesForChat(chatId);
        this._replaceChatAt(chatIndex, {
            ...this.chats[chatIndex],
            messages: [],
            lastMessage: null,
            pinnedMessages: [],
        });
        this.save();
    }

    pinMessage(chatId, messageId, isPinned) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const updated = buildPinnedMessageChatUpdate(this.chats[chatIndex], messageId, isPinned);
        if (!updated) return;

        this._replaceChatAt(chatIndex, updated);
        this.save();
    }

    votePoll(chatId, pollId, optionId, action = 'switch') {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;
        const result = votePoll(this.chats[chatIndex], pollId, optionId, action);
        if (!result.success) {
            if (result.error === POLL_NOT_FOUND) return;
            return { success: false, error: result.error };
        }

        this._replaceChatAt(chatIndex, result.chat);
        this.save();
        return { success: true };
    }

    bookmarkMessage(chatId, messageId) {
        const resolved = resolveBookmarkRecord(this.chats, this.personas, chatId, messageId);
        if (!resolved.ok) return { success: false, error: resolved.error };
        return { success: addBookmark(resolved.payload), isBookmarked: true };
    }

    unbookmarkMessage(messageId) {
        return { success: removeBookmark(messageId), isBookmarked: false };
    }

    getBookmarkedMessages() {
        return getBookmarks();
    }

    isMessageBookmarked(messageId) {
        return isBookmarked(messageId);
    }

    markMessagesAsRead(chatId, readerId = 'user-me') {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const updated = buildMarkedReadChatUpdate(this.chats[chatIndex], readerId);
        if (updated) {
            this._replaceChatAt(chatIndex, updated);
            this.save();
        }
    }

    getMessageReadStatus(messageId, chatId) {
        return readChatMessageStatus(this.chats, messageId, chatId);
    }

    _handleAITyping(chatId, aiId, isTyping) {
        if (isTyping && !this.chats.some((c) => c.id === chatId)) return;
        if (!isTyping && !this.typingIndicators[chatId]?.includes(aiId)) return;
        this.typingIndicators = updateIndicatorMap(this.typingIndicators, chatId, aiId, isTyping);
        this._notify();
    }

    _handleAIEditing(chatId, aiId, isEditing) {
        if (isEditing && !this.chats.some((c) => c.id === chatId)) return;
        if (!isEditing && !this.editingIndicators[chatId]?.includes(aiId)) return;
        this.editingIndicators = updateIndicatorMap(this.editingIndicators, chatId, aiId, isEditing);
        this._notify();
    }

    _handleAIRecall(chatId, aiId) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;
        const updatedChat = recallLatestAIMessage(this.chats[chatIndex], aiId);
        if (!updatedChat) return;

        this._replaceChatAt(chatIndex, updatedChat);
        this.save();
    }

    _handleAIStream(chatId, aiId, content) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const cleaned = cleanPersonaMessageContent(
            content,
            this.personas.find((persona) => persona.id === aiId),
            cleanMessageContent
        );
        const updatedChat = applyAIStreamUpdate(this.chats[chatIndex], aiId, cleaned);
        if (!updatedChat) return;

        this._replaceChatAt(chatIndex, updatedChat);
        this._notify();
    }

    _handleAIMessage(chatId, content, aiId) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        const chat = chatIndex >= 0 ? this.chats[chatIndex] : null;
        const cleaned = cleanPersonaMessageContent(
            content,
            this.personas.find((persona) => persona.id === aiId),
            cleanMessageContent
        );
        const outcome = finalizeAIStreamMessage(chat, aiId, cleaned);
        if (outcome.mode === 'fallback_send') {
            this.sendMessage(chatId, content, aiId);
            return;
        }
        if (outcome.mode === 'finalized' && outcome.chat) {
            this._replaceChatAt(chatIndex, outcome.chat);
            this.save();
        }
    }

    _handleAIError(chatId, aiId, details = {}) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const updatedChat = buildAIErrorChatUpdate(this.chats[chatIndex], aiId, details);
        if (!updatedChat) return;

        this._replaceChatAt(chatIndex, updatedChat);
        this.save();
    }

    retryAIResponse(chatId, errorMessageId) {
        const chatIndex = this.chats.findIndex((chat) => chat.id === chatId);
        if (chatIndex === -1) return { success: false, error: 'chat_not_found' };
        if (this.typingIndicators[chatId]?.length || this.editingIndicators[chatId]?.length) {
            return { success: false, error: 'ai_busy' };
        }

        const prepared = prepareAIRetryChatUpdate(
            this.chats[chatIndex],
            errorMessageId,
            this.currentUserId
        );
        if (!prepared.ok) return { success: false, error: prepared.error };

        this._replaceChatAt(chatIndex, prepared.chat);
        this.save();
        this._triggerAIResponse(prepared.chat);
        return { success: true };
    }

    _handleToolStart(chatId, aiId, toolName, args) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return null;

        const toolMsg = createToolEventMessage(aiId, toolName, args);
        const updatedChat = {
            ...this.chats[chatIndex],
            messages: [...this.chats[chatIndex].messages, toolMsg],
        };
        this._replaceChatAt(chatIndex, updatedChat);
        this._notify();
        return toolMsg.id;
    }

    _handleToolEnd(chatId, msgId, result, error) {
        if (!msgId) return;
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const updatedChat = completeToolEventChatUpdate(this.chats[chatIndex], msgId, result, error);
        if (!updatedChat) return;

        this._replaceChatAt(chatIndex, updatedChat);
        this.save();
    }

    _cancelSchedulesForChat(chatId) {
        cancelSchedulesForChat(this._scheduledMessages, chatId);
    }

    _handleAISchedule(chatId, ai, minutes) {
        scheduleProactiveChatMessage({
            scheduledMessages: this._scheduledMessages,
            chatId,
            ai,
            minutes,
            getChat: (id) => this.chats.find((c) => c.id === id),
            onSendProactive: (id, text, senderId) => this.sendMessage(id, text, senderId),
        });
    }

    _triggerAIResponse(chat) {
        const selection = selectTurnResponder(chat, this.personas, this.currentUserId);
        if (!selection) return;
        const { responder: ai, isDirect } = selection;

        const { controller, signal } = this._turnRegistry.beginTurn(chat.id, ai.id);
        const recentGroupMessages = collectRecentGroupMessages(this.chats, chat.id);
        const baseContext = this._contextProvider?.(ai.id) || {};
        const context = { ...baseContext, recentGroupMessages, isGroupChat: !isDirect, signal };

        this._handleAITyping(chat.id, ai.id, true);
        Promise.resolve(this.aiPipeline.processTurn(chat, this.personas, ai, context))
            .catch((error) => {
                if (signal.aborted || error?.name === 'AbortError') return;
                console.error('[ChatEngine] AI turn failed:', error);
                this._handleAIError(chat.id, ai.id, {
                    code: 'pipeline_error',
                    userMessageId: chat.lastMessage?.senderId === 'user-me' ? chat.lastMessage.id : null,
                });
            })
            .finally(() => {
                if (this._turnRegistry.finishTurn(chat.id, ai.id, controller)) {
                    this._handleAITyping(chat.id, ai.id, false);
                }
            });
    }

    _checkAutoNaming(chat) {
        const title = deriveTaskAutoTitle(chat, this.personas);
        if (title && this.chats.find((c) => c.id === chat.id)) {
            this.updateChat(chat.id, { name: title });
        }
    }

    _startPresenceUpdates(personas) {
        this._updatePresence(personas);
        this._presenceInterval = setInterval(() => {
            this._updatePresence(personas);
        }, 60_000);
    }

    _updatePresence(personas) {
        this.presenceMap = getPresenceMap(personas);
        this.moodMap = getMoodMap(personas, this.presenceMap);
        this._notify();
    }

    _startGreetingChecker() {
        this._greetingInterval = setInterval(() => {
            this._checkReEngagement();
        }, 30 * 60 * 1000);
    }

    _checkReEngagement() {
        const result = checkReEngagement(this.chats, this.personas);
        if (result) {
            console.log(`[ChatEngine] Re-engagement greeting: ${result.personaId} → chat ${result.chatId}`);
            this.sendMessage(result.chatId, result.message, result.personaId);
        }
    }

    triggerGreeting(chatId, message, personaId) {
        this.sendMessage(chatId, message, personaId);
    }

    destroy() {
        this._hydrationGeneration += 1;
        this._turnRegistry.abortAllTurns();
        if (this._presenceInterval) clearInterval(this._presenceInterval);
        if (this._greetingInterval) clearInterval(this._greetingInterval);
        if (
            flushPendingChatSave({
                pendingTimer: this._saveTimer,
                storage,
                storageKey: this.storageKey,
                chats: this.chats,
            })
        ) {
            this._saveTimer = null;
        }
        clearAllScheduledMessages(this._scheduledMessages);
    }
}

export const chatEngine = new ChatEngine();
