import { sameAgentRecord } from '../agents/agentRecords';
import { storage } from '../../services/storage/StorageService';
import { AIPipeline } from './AIPipeline';
import { dedupeDirectSocialChats } from './ChatDeduplicator';
import { votePoll } from './ChatPollManager';
import {localGroupFailure,prepareLocalGroupCommand} from './LocalGroupCommands';
import {localChatArchiveEpoch} from './localChatArchiveAuthority';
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
    scheduleDebouncedChatSave,
    LocalChatArchiveSession,durableChats,withChatArchiveMutation,readChatMirror,chatMigrationSuppressed,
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
        this._runtimeRetired=false;
        this._groupMemoryControllers = new Map();
        this._saveTimer = null;
        this._archiveSession=null;
        this._storageChain=null;
        this._mutationRevision = 0;
        this._hydrationGeneration = 0;
        this._localChatGeneration=0;
        this._localChatReady=false;
        this._localArchiveEpoch=localChatArchiveEpoch();
        this._chatReceiptTokens=new WeakMap();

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
        this._runtimeRetired=false;this._localChatReady=true;this._localArchiveEpoch=localChatArchiveEpoch();
        this._retireAllLocalChatReceipts();
        this._mutationRevision = 0;
        this._replyTriggers.clear();
        this.personas = [...personas];
        const session=new LocalChatArchiveSession({storage,chatStorage,storageKey:this.storageKey,candidates:this.storageKeyCandidates,
            notify:()=>{if(this._archiveSession===session)this._notify();}});
        this._archiveSession=session;
        const projectPreview=()=>dedupeDirectSocialChats(session.preview(),this.personas,this.currentUserId,{requireKnownPeer:true}).chats;
        this.chats=projectPreview();
        const revision=this._mutationRevision,previous=this._storageChain;
        const start=()=>{
            if(hydrationGeneration!==this._hydrationGeneration||!session.current())return false;
            if(previous&&this._mutationRevision===revision){
                // A preceding legitimate teardown flush may have committed
                // since this new runtime took its provisional preview.
                session.mirror=readChatMirror(storage,this.storageKeyCandidates);
                session.suppressed=chatMigrationSuppressed();
                this.chats=projectPreview();
            }
            return this._hydrateFromIndexedDB(hydrationGeneration,revision,session);
        };
        const hydration=(previous?previous.then(start):start());
        const settled=Promise.resolve(hydration).catch(error=>{
            if(this._archiveSession===session&&session.current()){
                session.setStatus('unavailable');console.warn('[Chat] Local history unavailable:',error?.message);
            }
            return false;
        });
        this._storageChain=settled;
        const result=settled.then(current=>{
            if(this._archiveSession!==session||hydrationGeneration!==this._hydrationGeneration||!session.current()||current===false)return false;
            if(session.pending){
                clearTimeout(this._saveTimer);this._saveTimer=null;
                this._queueArchiveSnapshot(session,session.pending);
            }
            return session.loaded;
        });
        console.log('[ChatEngine] Initialized with', this.chats.length, 'chats');
        this._startPresenceUpdates(this.personas);
        this._startGreetingChecker();
        this._notify();
        return result;
    }

    async _hydrateFromIndexedDB(generation=this._hydrationGeneration,revisionAtStart=this._mutationRevision,session=this._archiveSession){
        if(!session)return false;
        // A previous explicitly authoritative native restore may have left
        // older raw mirror bytes for recovery. Loss of native access is not
        // evidence that its primary is empty.
        if(session.suppressed&&!globalThis.indexedDB)throw new Error('chat_storage_unavailable');
        return withChatArchiveMutation(async()=>{
            const current=()=>generation===this._hydrationGeneration&&session.current()&&this._archiveSession===session;
            const mutated=()=>this._mutationRevision!==revisionAtStart;
            const result=await hydrateChatsFromIndexedDB({
                chatStorage,storageKeyCandidates:this.storageKeyCandidates,
                isCurrentGeneration:current,hasConcurrentMutation:mutated,getCurrentChats:()=>this.chats,
                personas:this.personas,getPersonas:()=>this.personas,requireKnownPeer:true,currentUserId:this.currentUserId,
                onPrimary:value=>session.observePrimary(value),
                preserveMutation:primary=>{
                    if(!session.compatiblePreview(primary)){session.revoke();return {status:'conflict',chats:null};}
                    session.pending=durableChats(this.chats);
                    return {status:'preserved_local_mutation',chats:null};
                },
                synchronizeMirror:(chats,primary)=>session.synchronizeMirror(chats,primary),
            });
            if(!current()||result.status==='aborted'||result.status==='conflict'){
                if(this._archiveSession===session&&!session.current())this.refreshLocalChatAuthority();
                return false;
            }
            if(result.status==='replaced'&&result.chats){
                this._retireAllLocalChatReceipts();this.chats=result.chats;
            }
            if(mutated()&&!session.pending)session.pending=durableChats(this.chats);
            if(result.status==='empty'&&!mutated()&&!session.suppressed)session.synchronizeMirror(this.chats,null);
            // Explicitly empty primary after a restore is not an absent
            // legacy archive. Its omitted raw fallback remains untouched.
            if(result.status==='empty'&&session.suppressed&&!mutated()&&this.chats.length){
                this._retireAllLocalChatReceipts();this.chats=[];
            }
            session.setStatus(session.mirrorRetained?'mirror-warning':'ready');
            this._notify();return true;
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
            localChatGeneration:this._localChatGeneration,
            localChatActionsAvailable:this._canMutateLocalArchive(),
            localChatPersistenceStatus:this._archiveSession?.status??'loading',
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

    _retireAllLocalChatReceipts(){
        this._localChatGeneration++;this._chatReceiptTokens=new WeakMap();
    }

    _canMutateLocalArchive(){
        const session=this._archiveSession;
        if(this._destroying||this._runtimeRetired)return false;
        // A standalone in-memory domain engine may be explicitly populated
        // by an embedding caller without a browser archive. The application
        // singleton does not admit actions before its first initialization.
        if(!session)return this.chats.length>0;
        return this._localChatReady&&session.current()&&!['stale','unavailable','unsaved'].includes(session.status);
    }

    refreshLocalChatAuthority(){
        const session=this._archiveSession;
        if(session&&!session.current()){
            session.revoke();
            clearTimeout(this._saveTimer);this._saveTimer=null;
            this._turnRegistry.abortAllTurns();this._dispatchingReplies.clear();this._replyTriggers.clear();
            for(const chatId of this._groupMemoryControllers.keys())this._cancelGroupMemory(chatId);
            clearAllScheduledMessages(this._scheduledMessages);
            this.typingIndicators={};this.editingIndicators={};
        }
        this._notify();
    }

    captureLocalChatReceipt(chatId,openedChat){
        if(!this._canMutateLocalArchive()||this._localArchiveEpoch!==localChatArchiveEpoch())return null;
        const rows=this.chats.filter(row=>row.id===chatId);
        if(rows.length!==1||openedChat&&rows[0]!==openedChat||!rows[0].participants.includes(this.currentUserId))return null;
        const chat=rows[0];
        let token=this._chatReceiptTokens.get(chat);
        if(!token){token={};this._chatReceiptTokens.set(chat,token);}
        return {chatId,generation:this._localChatGeneration,archiveEpoch:this._localArchiveEpoch,token};
    }

    _resolveLocalChatReceipt(receipt){
        if(!receipt||!this._canMutateLocalArchive()||receipt.generation!==this._localChatGeneration||
            receipt.archiveEpoch!==this._localArchiveEpoch||this._localArchiveEpoch!==localChatArchiveEpoch())return -1;
        const matches=this.chats.map((chat,index)=>({chat,index})).filter(row=>row.chat.id===receipt.chatId);
        if(matches.length!==1)return -1;
        const {chat,index}=matches[0];
        return this._chatReceiptTokens.get(chat)===receipt.token&&chat.participants.includes(this.currentUserId)?index:-1;
    }

    _replaceChatAt(index, chat) {
        const old=this.chats[index],token=this._chatReceiptTokens.get(old);
        if(token&&old.id===chat.id&&old.createdAt===chat.createdAt)this._chatReceiptTokens.set(chat,token);
        const nextChats = [...this.chats];
        nextChats[index] = chat;
        this.chats = nextChats;
    }

    _queueArchiveSnapshot(session,snapshot){
        if(!session||!session.current())return;
        session.pending=snapshot;
        if(session.queued||['unsaved','unavailable','stale'].includes(session.status))return;
        session.queued=true;
        const work=async()=>{
            try{
                while(session.pending&&session.current()){
                    if(!session.loaded)throw new Error('chat_storage_unavailable');
                    const latest=session.pending;session.pending=null;session.setStatus('saving');
                    try{await session.commit(latest);}
                    catch(error){session.pending??=latest;throw error;}
                    if(session.current())session.setStatus(session.mirrorRetained?'mirror-warning':'ready');
                }
            }catch(error){
                if(error?.message==='chat_archive_changed'||!session.current()){session.revoke();if(this._archiveSession===session)this.refreshLocalChatAuthority();}
                else session.setStatus(session.loaded?'unsaved':'unavailable');
            }finally{session.queued=false;}
        };
        this._storageChain=Promise.resolve(this._storageChain).then(work);
    }

    retryLocalChatSave(){
        const session=this._archiveSession;
        if(!session||!session.current()||session.status!=='unsaved'||!session.pending||!session.loaded)return false;
        session.setStatus('ready');this._queueArchiveSnapshot(session,session.pending);return true;
    }

    save() {
        this._mutationRevision += 1;
        const session=this._archiveSession;
        if(!session||!session.current()){this._notify();return;}
        this._saveTimer = scheduleDebouncedChatSave({
            previousTimer:this._saveTimer,
            getChats:()=>{this._saveTimer=null;return this.chats;},
            persistSnapshot:snapshot=>this._queueArchiveSnapshot(session,snapshot),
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
        if (!this._canMutateLocalArchive()) return {success:false,error:'chat_archive_unavailable'};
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

        return this._commitPreparedMessage(chatIndex,prepared,senderId,onQueued);
    }

    _commitPreparedMessage(chatIndex,prepared,senderId,onQueued,beforeSave){
        const { updatedChat, newMessage } = prepared;
        const chatId=updatedChat.id;
        const ordinary = senderId === this.currentUserId;
        const dispatchGeneration = this._hydrationGeneration;
        const reserveDirect = ordinary && updatedChat.participants.length === 2;
        if (reserveDirect) this._dispatchingReplies.add(chatId);
        try {
            this._replaceChatAt(chatIndex, updatedChat);
            beforeSave?.();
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

    /**
     * One local detail command owns its original incarnation and current
     * field. A marker-producing command publishes metadata plus exactly one
     * ordinary message in the same save queue snapshot; refusal changes
     * neither. This is a local queue receipt, not durable/server delivery.
     */
    applyLocalChatCommand(receipt,command){
        const index=this._resolveLocalChatReceipt(receipt);
        if(index===-1)return localGroupFailure('chat_details_unavailable');
        if(!command||typeof command.kind!=='string')return localGroupFailure('chat_details_invalid');
        const current=this.chats[index],chatId=current.id;
        if(command.kind==='delete'||command.kind==='clear'){
            try{
                if(command.kind==='delete')this.deleteChat(chatId);
                else this.clearChatMessages(chatId);
                return {success:true,queued:true};
            }catch{return {...localGroupFailure('chat_details_unconfirmed'),uncertain:true};}
        }
        if(command.kind==='vote'){
            // The mounted card owns one actual retained transcript marker.
            // An old form cannot vote a hidden/orphaned poll after its source
            // message was deleted, recalled or replaced.
            const markers=current.messages.filter(message=>message.id===command.sourceMessageId);
            const source=markers.length===1?markers[0]:null;
            const id=source&&typeof source.content==='string'?/^\[POLL:([^\]]+)\]/.exec(source.content)?.[1]:null;
            if(!source||source.recalled||['ai_stream','ai_error','tool_event'].includes(source.type)||id!==command.pollId||typeof command.definition!=='string'||!command.definition)return localGroupFailure('Poll unavailable');
            try{return this.votePoll(chatId,command.pollId,command.optionId,command.action,command.definition,receipt);}
            catch{return {...localGroupFailure('chat_details_unconfirmed'),uncertain:true};}
        }
        let change;
        try{change=prepareLocalGroupCommand(current,command,{personas:this.personas,userId:this.currentUserId});}
        catch{return localGroupFailure('chat_details_invalid');}
        if(!change.result.success)return change.result;
        if(change.chat===current)return {...change.result,queued:false,unchanged:true};
        if(!change.marker){
            try{this._replaceChatAt(index,change.chat);this.save();return {...change.result,queued:true};}
            catch{return {...localGroupFailure('chat_details_unconfirmed'),uncertain:true};}
        }
        const busy=Boolean(this._dispatchingReplies.has(chatId)||this._turnRegistry.hasChatTurns(chatId)||this.typingIndicators[chatId]?.length||this.editingIndicators[chatId]?.length);
        let prepared;
        try{prepared=prepareAppendedMessageChatUpdate({chat:change.chat,content:change.marker,senderId:this.currentUserId,personas:this.personas,
            cleanMessageContent,cleanPersonaMessageContent,isAIResponding:busy});}
        catch{return localGroupFailure('chat_details_invalid');}
        if(prepared.status==='busy')return prepared.response;
        if(prepared.status!=='appended')return localGroupFailure('chat_details_invalid');
        let queued=false;
        try{
            this._commitPreparedMessage(index,prepared,this.currentUserId,()=>{queued=true;},change.audienceChanged?()=>this._cancelReplyContext(chatId):undefined);
        }catch{
            if(!queued)return {...localGroupFailure('chat_details_unconfirmed'),uncertain:true};
            console.warn('[Chat] Local details follow-up failed after queue acceptance');
        }
        return {...change.result,queued:true,messageId:prepared.newMessage.id};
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
        if(!this._canMutateLocalArchive())return;
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const old = this.chats[chatIndex];
        const removedSource = old.messages.some(message => message.id === messageId && !['tool_event', 'ai_error', 'ai_stream'].includes(message.type));
        this._replaceChatAt(chatIndex, buildDeletedMessageChatUpdate(old, messageId));
        if (removedSource) this._cancelReplyContext(chatId);
        this.save();
    }

    createChat(name, participantIds, avatar = null) {
        if(!this._canMutateLocalArchive())return;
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
        if(!this._canMutateLocalArchive())return;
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
        if(!this._canMutateLocalArchive())return;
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
        if(!this._canMutateLocalArchive())return;
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        this._chatReceiptTokens.delete(this.chats[chatIndex]);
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
        if(!this._canMutateLocalArchive())return;
        const chatIndex = this.chats.findIndex((c) => c.id === chatId);
        if (chatIndex === -1) return;

        const updated = buildPinnedMessageChatUpdate(this.chats[chatIndex], messageId, isPinned);
        if (!updated) return;

        this._replaceChatAt(chatIndex, updated);
        this.save();
    }

    votePoll(chatId,pollId,optionId,action='switch',definition,receipt){
        if(!this._canMutateLocalArchive())return localGroupFailure('chat_details_unavailable');
        const chatIndex=receipt?this._resolveLocalChatReceipt(receipt):this.chats.findIndex(c=>c.id===chatId);
        if(chatIndex===-1||this.chats[chatIndex].id!==chatId)return localGroupFailure('chat_details_unavailable');
        const current=this.chats[chatIndex];
        const result=votePoll(current,pollId,optionId,action,this.currentUserId,definition);
        if(!result.success)return {success:false,error:result.error};
        if(result.chat===current)return {success:true,queued:false,unchanged:true};
        this._replaceChatAt(chatIndex,result.chat);this.save();
        return {success:true,queued:true};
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
        if(!this._canMutateLocalArchive())return;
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
    retryAIResponse(chatId, errorMessageId) { if(!this._canMutateLocalArchive())return {success:false,error:'chat_archive_unavailable'};return retryChatAIResponse(this, chatId, errorMessageId); }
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
        this._runtimeRetired=true;this._localChatReady=false;this._retireAllLocalChatReceipts();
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
                chats:this.chats,
                persistSnapshot:snapshot=>this._queueArchiveSnapshot(this._archiveSession,snapshot),
            })
        ) {
            this._saveTimer = null;
        }
        clearAllScheduledMessages(this._scheduledMessages);
    }
}

export const chatEngine = new ChatEngine();
