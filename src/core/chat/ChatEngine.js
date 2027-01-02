import { sameAgentRecord } from '../agents/agentRecords';
import { storage } from '../../services/storage/StorageService';
import { AIPipeline } from './AIPipeline';
import { dedupeDirectSocialChats } from './ChatDeduplicator';
import { votePoll, POLL_NOT_FOUND } from './ChatPollManager';
import chatStorage from '../../services/storage/ChatStorageService';
import { cleanMessageContent } from '../../features/chat/services/chatService';
import { extractGroupMemoriesAsync } from '../memory/ContextCompressor';
import { getMemoryConsent, supportsLocalMemory } from '../memory/memoryConsent';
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
    settleReplyArtifacts,
    updateIndicatorMap,
} from './ChatAIOperator';
import {
    buildDeletedMessageChatUpdate,
    buildMarkedReadChatUpdate,
    buildPinnedMessageChatUpdate,
    cancelSchedulesForChat,
    cancelSchedulesForPersona,
    ChatTurnControllerRegistry,
    clearAllScheduledMessages,
    deriveTaskAutoTitle,
    prepareAppendedMessageChatUpdate,
    readChatMessageStatus,
    resolveBookmarkRecord,
    resolveOrCreateChatRecord,
    scheduleProactiveChatMessage,
} from './ChatLifecycleCoordinator';

import {
    handleAIEditing,
    handleAIError,
    handleAIMessage,
    handleAIRecall,
    handleAIStream,
    handleAITyping,
    handleToolEnd,
    handleToolStart,
    retryAIResponse as retryChatAIResponse,
    settleTurnState,
    triggerAIResponse,
} from './ChatEngineAIHandlers';
import {
    checkAutoNaming,
    checkReEngagementForEngine,
    startGreetingChecker,
    startPresenceUpdates,
    updatePresence,
} from './ChatEnginePresence';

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
        this._replyTriggers = new Map();
        this._dispatchingReplies = new Set();
        this._destroying = false;
        this._groupMemoryControllers = new Map();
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
        this._replyTriggers.clear();
        this.personas = [...personas];
        this.chats = this._loadChatsWithMigration();
        const hydration = this._hydrateFromIndexedDB(hydrationGeneration, this._mutationRevision);
        const { chats: dedupedChats, changed } = dedupeDirectSocialChats(
            this.chats,
            this.personas,
            this.currentUserId,
            { requireKnownPeer: true }
        );
        if (changed) {
            this.chats = dedupedChats;
            storage.set(this.storageKey, this.chats);
        }
        console.log('[ChatEngine] Initialized with', this.chats.length, 'chats');

        this._startPresenceUpdates(this.personas);
        this._startGreetingChecker();
        this._notify();
        return hydration.then(() => hydrationGeneration === this._hydrationGeneration);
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
            getPersonas: () => this.personas,
            requireKnownPeer: true,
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

    // The catalog is an immutable published snapshot. Retain the exact
    // object for unchanged personas so an ordinary refresh cannot revoke
    // an unrelated active AI turn; changed/removed rows lose authority first.
    replacePersonaCatalog(catalog) {
        const previous = new Map(this.personas.map(persona => [persona.id, persona]));
        const next = [], seen = new Set();
        for (const persona of catalog) {
            if (!persona?.id || seen.has(persona.id)) continue;
            seen.add(persona.id);
            const old = previous.get(persona.id);
            next.push(old && sameAgentRecord(old, persona) ? old : persona);
        }
        if (next.length === this.personas.length && next.every((persona, index) => persona === this.personas[index])) return;
        const nextById = new Map(next.map(persona => [persona.id, persona]));
        this.personas = next;
        for (const [id, old] of previous) if (nextById.get(id) !== old) this._revokePersonaTurns(id);
        this._updatePresence(next);
    }

    addPersona(persona) {
        if (!persona?.id) return;
        const exists = this.personas.some(row => row.id === persona.id);
        this.replacePersonaCatalog(exists ? this.personas.map(row => row.id === persona.id ? persona : row) : [...this.personas, persona]);
    }

    removePersona(personaId) {
        this.replacePersonaCatalog(this.personas.filter(persona => persona.id !== personaId));
    }

    _revokePersonaTurns(personaId) {
        cancelSchedulesForPersona(this._scheduledMessages, personaId);
        for (const turn of this._turnRegistry.abortPersonaTurns(personaId)) {
            settleTurnState(this, turn.chatId, turn.aiId);
        }
        for (const chat of this.chats) {
            if (chat.participants.includes(personaId)) {
                if (chat.participants.length > 2) this._cancelReplyContext(chat.id);
                else this._cancelGroupMemory(chat.id);
            }
        }
    }

    _cancelGroupMemory(chatId) {
        const controller = this._groupMemoryControllers.get(chatId);
        this._groupMemoryControllers.delete(chatId);
        controller?.abort('group_context_revoked');
    }

    _cancelReplyContext(chatId) {
        this._cancelGroupMemory(chatId);
        for (const turn of this._turnRegistry.abortAffectedTurns(chatId)) {
            settleTurnState(this, turn.chatId, turn.aiId);
        }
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
            personas: this.personas,
            typingIndicators: { ...this.typingIndicators },
            editingIndicators: { ...this.editingIndicators },
            presenceMap: { ...this.presenceMap },
            moodMap: { ...this.moodMap },
        };
    }

    _notify() {
        for (const cb of this.listeners) {
            try { cb(this.getState()); } catch (error) {
                console.warn('[ChatEngine] State listener failed:', error);
            }
        }
    }

    _replaceChatAt(index, chat) {
        const nextChats = [...this.chats];
        nextChats[index] = chat;
        this.chats = nextChats;
    }

    save() {
        this._mutationRevision += 1;
        this._saveTimer = scheduleDebouncedChatSave({
            previousTimer: this._saveTimer,
            storage,
            chatStorage,
            storageKey: this.storageKey,
            getChats: () => {
                this._saveTimer = null;
                return this.chats;
            },
        });
        this._notify();
    }

    sendMessage(chatId, content, senderId = 'user-me', quotedMessageId = null) {
        return this._sendMessage(chatId, content, senderId, quotedMessageId);
    }

    // A local append receipt is confirmed only after the append and the
    // local save queue. A later observer failure cannot make it retryable.
    forwardMessage(chatId, content) {
        return this.queueLocalMessage(chatId, content, 'Forward');
    }

    queueLocalMessage(chatId, content, operation = 'Message') {
        let queued = false;
        try {
            const result = this._sendMessage(chatId, content, 'user-me', null, () => { queued = true; });
            if (result?.success === false && result.error === 'ai_busy') return 'busy';
        } catch {
            console.warn(queued ? `[Chat] ${operation} follow-up failed` : `[Chat] ${operation} not confirmed`);
        }
        return queued ? 'queued' : 'unknown';
    }

    _sendMessage(chatId, content, senderId, quotedMessageId, onQueued) {
        if (this._destroying) return;
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;
        if (!this.chats[chatIndex].participants.includes(senderId) ||
            (senderId !== this.currentUserId && !this.personas.some(persona => persona.id === senderId))) return;


        const isAIResponding = Boolean(
            this._dispatchingReplies.has(chatId) || this._turnRegistry.hasChatTurns(chatId) || this.typingIndicators[chatId]?.length || this.editingIndicators[chatId]?.length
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
        const ordinary = senderId === this.currentUserId;
        const dispatchGeneration = this._hydrationGeneration;
        const reserveDirect = ordinary && updatedChat.participants.length === 2;
        if (reserveDirect) this._dispatchingReplies.add(chatId);
        try {
            this._replaceChatAt(chatIndex, updatedChat);
            this.save();
            onQueued?.();

            if (ordinary) {
                const aiIds = updatedChat.participants.filter(id => id !== this.currentUserId);
                // Keep the existing ordinary-send exception contract for
                // custom observers, but accepted local messages must still
                // reach the reply lifecycle after one of them fails.
                try {
                    this._onUserMessageCallbacks.forEach(cb => cb(chatId, aiIds));
                    this._checkAutoNaming(updatedChat);
                } finally {
                    // A synchronous post-save observer may reset/destroy
                    // the engine before the ordinary dispatch even starts.
                    if (dispatchGeneration === this._hydrationGeneration) {
                        this._triggerAIResponse(updatedChat, { memoryCaptureMessageId: newMessage.id });
                        if (dispatchGeneration === this._hydrationGeneration && updatedChat.participants.length > 2) {
                            this._captureGroupTurn(updatedChat);
                        }
                    }
                }
            }
        } finally {
            if (reserveDirect) this._dispatchingReplies.delete(chatId);
        }
        return { success: true, messageId: newMessage.id };
    }

    _captureGroupTurn(chat) {
        if (this._destroying) return;
        // New messages supersede unfinished group-memory capture. Keep this
        // independent of the selected AI, but revoke it with the source chat.
        const live = this.chats.find(candidate => candidate.id === chat.id);
        if (!live || live.lastMessage?.id !== chat.lastMessage?.id) return;
        this._cancelGroupMemory(chat.id);
        const controller = new AbortController();
        this._groupMemoryControllers.set(chat.id, controller);
        const aiParticipants = live.participants
            .filter(id => id !== this.currentUserId)
            .map(id => this.personas.find(persona => persona.id === id))
            .filter(persona => supportsLocalMemory(persona) && getMemoryConsent(persona.id))
            .map(persona => ({ id: persona.id, name: persona.name }));
        const finish = () => {
            if (this._groupMemoryControllers.get(chat.id) === controller) this._groupMemoryControllers.delete(chat.id);
        };
        if (!aiParticipants.length) { finish(); return; }
        try {
            Promise.resolve(extractGroupMemoriesAsync(
                [live.lastMessage], chat.id, aiParticipants, { signal: controller.signal }
            )).catch(() => {}).finally(finish);
        } catch { finish(); }
    }

    deleteMessage(chatId, messageId) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const old = this.chats[chatIndex];
        const removedSource = old.messages.some(message => message.id === messageId && !['tool_event', 'ai_error', 'ai_stream'].includes(message.type));
        this._replaceChatAt(chatIndex, buildDeletedMessageChatUpdate(old, messageId));
        if (removedSource) this._cancelReplyContext(chatId);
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

        const old = this.chats[chatIndex];
        const audienceChanged = Array.isArray(updates.participants) &&
            (updates.participants.length !== old.participants.length || updates.participants.some(id => !old.participants.includes(id)));
        this._replaceChatAt(chatIndex, { ...old, ...updates });
        if (audienceChanged || Object.hasOwn(updates, 'messages')) this._cancelReplyContext(chatId);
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
        this._replyTriggers.delete(chatId);
        this._cancelReplyContext(chatId);
        delete this.typingIndicators[chatId];
        delete this.editingIndicators[chatId];
        this._cancelSchedulesForChat(chatId);
        this.save();
    }

    clearChatMessages(chatId) {
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        this._replaceChatAt(chatIndex, {
            ...this.chats[chatIndex],
            messages: [],
            lastMessage: null,
            pinnedMessages: [],
        });
        this._replyTriggers.delete(chatId);
        this._cancelReplyContext(chatId);
        delete this.typingIndicators[chatId];
        delete this.editingIndicators[chatId];
        this._cancelSchedulesForChat(chatId);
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
        const success = addBookmark(resolved.payload);
        if (success === null) return { success: false, error: 'bookmark_storage_error' };
        return { success, isBookmarked: true };
    }

    unbookmarkMessage(messageId, chatId) {
        const success = removeBookmark(messageId, chatId);
        if (success === null) return { success: false, error: 'bookmark_storage_error' };
        return { success, isBookmarked: false };
    }

    getBookmarkedMessages() {
        return getBookmarks();
    }

    isMessageBookmarked(messageId, chatId) {
        return isBookmarked(messageId, chatId);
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

    _handleAITyping(chatId, aiId, isTyping) { handleAITyping(this, chatId, aiId, isTyping); }
    _handleAIEditing(chatId, aiId, isEditing) { handleAIEditing(this, chatId, aiId, isEditing); }
    _handleAIRecall(chatId, aiId) { handleAIRecall(this, chatId, aiId); }
    _handleAIStream(chatId, aiId, content) { handleAIStream(this, chatId, aiId, content); }
    _handleAIMessage(chatId, content, aiId) { handleAIMessage(this, chatId, content, aiId); }
    _handleAIError(chatId, aiId, details = {}) { handleAIError(this, chatId, aiId, details); }
    retryAIResponse(chatId, errorMessageId) { return retryChatAIResponse(this, chatId, errorMessageId); }
    _handleToolStart(chatId, aiId, toolName, args) { return handleToolStart(this, chatId, aiId, toolName, args); }
    _handleToolEnd(chatId, msgId, result, error) { handleToolEnd(this, chatId, msgId, result, error); }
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
            onSendProactive: (id, text, senderId) => {
                if (this.personas.some(persona => persona === ai)) this.sendMessage(id, text, senderId);
            },
        });
    }

    _triggerAIResponse(chat, options) { return triggerAIResponse(this, chat, options); }
    _checkAutoNaming(chat) { checkAutoNaming(this, chat); }
    _startPresenceUpdates(personas) { startPresenceUpdates(this, personas); }
    _updatePresence(personas) { updatePresence(this, personas); }
    _startGreetingChecker() { startGreetingChecker(this); }
    _checkReEngagement() { checkReEngagementForEngine(this); }
    triggerGreeting(chatId, message, personaId) {
        this.sendMessage(chatId, message, personaId);
    }

    destroy() {
        if (this._destroying) return;
        this._destroying = true;
        try {
            this._destroyRuntime();
        } finally {
            this._destroying = false;
        }
    }

    _destroyRuntime() {
        this._hydrationGeneration += 1;
        this._turnRegistry.abortAllTurns();
        this._dispatchingReplies.clear();
        for (const chatId of this._groupMemoryControllers.keys()) this._cancelGroupMemory(chatId);
        this.typingIndicators = {};
        this.editingIndicators = {};
        const settled = this.chats.map(chat => settleReplyArtifacts(chat));
        if (settled.some((chat, index) => chat !== this.chats[index])) {
            this.chats = settled;
            this.save();
        }
        if (this._presenceInterval) clearInterval(this._presenceInterval);
        if (this._greetingInterval) clearInterval(this._greetingInterval);
        if (
            flushPendingChatSave({
                pendingTimer: this._saveTimer,
                storage,
                chatStorage,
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
