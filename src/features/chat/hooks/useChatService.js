import { useSyncExternalStore, useCallback, useEffect, useRef, useState } from 'react';
import { chatEngine } from '../../../core/chat/ChatEngine';
import { getAllPersonas } from '../../../data/personas';
import { memoryStore } from '../../../core/memory/MemoryStore';
import { agentStore } from '../../../core/agents/AgentStore';
import { withBookmarkMutation } from '../services/bookmarkAuthority';
import {withLocalDataMutation} from '../../../config/localBackupStore';
import {CHAT_ARCHIVE_EVENT,CHAT_ARCHIVE_CHANNEL,receiveLocalChatArchiveChange,receiveLocalChatArchiveStorage} from '../../../core/chat/localChatArchiveAuthority';
import { projectAgentCatalog } from '../../../core/agents/agentRecords';
import { AGENT_CHANGE_EVENT, AGENT_CHANGE_CHANNEL, AGENT_CHANGE_SOURCE, LOCAL_CUSTOM_PERSONAS_KEY } from '../../../core/agents/agentAuthority';

// Cached snapshot for useSyncExternalStore
// React 19 requires stable references from getSnapshot - cache and only update when state actually changes
let _cached = null;
let _prev = null;

function getSnapshot() {
    const next = chatEngine.getState();

    // Only create a new reference when something actually changed
    if (!_prev ||
        _prev.chats !== next.chats ||
        _prev.personas !== next.personas ||
        _prev.localChatGeneration!==next.localChatGeneration||_prev.localChatActionsAvailable!==next.localChatActionsAvailable||_prev.localChatPersistenceStatus!==next.localChatPersistenceStatus||
        JSON.stringify(_prev.typingIndicators) !== JSON.stringify(next.typingIndicators) ||
        JSON.stringify(_prev.editingIndicators) !== JSON.stringify(next.editingIndicators) ||
        JSON.stringify(_prev.presenceMap) !== JSON.stringify(next.presenceMap) ||
        JSON.stringify(_prev.moodMap) !== JSON.stringify(next.moodMap)
    ) {
        _prev = next;
        _cached = next;
    }
    return _cached;
}

// Helper to force cache refresh externally (e.g., when typing indicators change)
export function refreshChatSnapshot() {
    _prev = null; // Force next call to return fresh state
}

function getServerSnapshot() {
    return {
        chats: [],
        personas: [],
        localChatGeneration:0,localChatActionsAvailable:false,localChatPersistenceStatus:'loading',
        typingIndicators: {},
        editingIndicators: {},
        presenceMap: {},
        moodMap: {},
    };
}

function subscribe(callback) {
    return chatEngine.subscribe(callback);
}

export function useChatService() {
    const state = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

    const [chatsHydrated, setChatsHydrated] = useState(false);
    const [localAgentCatalog, setLocalAgentCatalog] = useState({ entries: [], rejected: 0, adjusted: 0, status: 'loading' });
    const lifetime = useRef({ active: false, generation: 0, ticket: 0, initialized: false, hydration: null, entries: [] });

    const watchHydration = useCallback((promise, generation) => {
        if (!promise) return;
        promise.then(
            current => { if (lifetime.current.active && lifetime.current.generation === generation && current !== false) setChatsHydrated(true); },
            () => { if (lifetime.current.active && lifetime.current.generation === generation) console.warn('[Chat] Startup failed; automatic read receipts disabled'); }
        );
    }, []);

    const refreshCustomAgents = useCallback(async ({ invalidateId, rebaseNow = false } = {}) => {
        const life = lifetime.current;
        const generation = life.generation, ticket = ++life.ticket;
        const current = () => life.active && life.generation === generation && life.ticket === ticket;
        if (!current()) return false;
        // An explicit committed change withdraws that old runtime authority
        // immediately (including pending turns), before an async read can
        // re-admit the latest record. Full restore/clear withdraws them all.
        if (invalidateId !== undefined) {
            life.entries = invalidateId === null ? [] : life.entries.filter(entry => entry.agent.id !== invalidateId);
        }
        if (life.initialized && (invalidateId !== undefined || rebaseNow)) {
            const base = getAllPersonas();
            const reserved = new Set(base.map(persona => persona.id));
            chatEngine.replacePersonaCatalog([...base, ...life.entries.filter(entry => !reserved.has(entry.agent.id)).map(entry => entry.agent)]);
        }
        const retained = life.entries;
        setLocalAgentCatalog(previous => ({ ...previous, entries: retained, status: 'loading' }));
        let projected, base, status = 'ready';
        try {
            const rows = await agentStore.getAllAgents();
            base = getAllPersonas();
            projected = projectAgentCatalog(rows, base);
        } catch (error) {
            console.warn('[Chat] Local assistant store unavailable:', error);
            base = getAllPersonas();
            projected = { entries: [], rejected: 0, adjusted: 0 };
            status = 'error';
        }
        if (!current()) return false;
        life.entries = projected.entries;
        const catalog = [...base, ...projected.entries.map(entry => entry.agent)];
        if (!life.initialized) {
            // Start once with the committed local assistant catalog, not
            // from whichever route is visited first. If the store is
            // unavailable, the engine's conservative dedupe still retains
            // unknown peers' original topics.
            life.initialized = true;
            try { life.hydration = Promise.resolve(chatEngine.init(catalog)); }
            catch (error) { life.hydration = Promise.reject(error); }
            watchHydration(life.hydration, generation);
            Promise.resolve().then(() => memoryStore.applyDecay()).catch(() => {});
        } else chatEngine.replacePersonaCatalog(catalog);
        setLocalAgentCatalog({ ...projected, status });
        return status === 'ready';
    }, [watchHydration]);

    useEffect(() => {
        const life = lifetime.current;
        life.active = true;
        life.generation++;
        const generation = life.generation;
        if (life.hydration) watchHydration(life.hydration, generation);
        queueMicrotask(() => { if (life.active && life.generation === generation) void refreshCustomAgents(); });
        const changed = detail => { void refreshCustomAgents({ invalidateId: typeof detail?.id === 'string' ? detail.id : null, rebaseNow: true }); };
        const eventChanged = event => changed(event.detail);
        const storageChanged = event => {
            if (event.key == null) changed(null);
            else if (event.key === LOCAL_CUSTOM_PERSONAS_KEY) void refreshCustomAgents({ rebaseNow: true });
        };
        const focus = () => void refreshCustomAgents();
        const visibility = () => { if (document.visibilityState === 'visible') focus(); };
        globalThis.addEventListener(AGENT_CHANGE_EVENT, eventChanged);
        globalThis.addEventListener('storage', storageChanged);
        globalThis.addEventListener('focus', focus);
        document.addEventListener('visibilitychange', visibility);
        let channel;
        try {
            if (typeof BroadcastChannel === 'function') {
                channel = new BroadcastChannel(AGENT_CHANGE_CHANNEL);
                channel.onmessage = event => { if (event.data?.source !== AGENT_CHANGE_SOURCE) changed(event.data); };
            }
        } catch { /* focus refresh remains available */ }
        return () => {
            life.active = false;
            life.ticket++;
            globalThis.removeEventListener(AGENT_CHANGE_EVENT, eventChanged);
            globalThis.removeEventListener('storage', storageChanged);
            globalThis.removeEventListener('focus', focus);
            document.removeEventListener('visibilitychange', visibility);
            channel?.close();
        };
    }, [refreshCustomAgents, watchHydration]);

    const saveCustomAgent = useCallback(async (draft, expectedRecord) => {
        const id = await agentStore.saveAgent(draft, { expectedRecord });
        // A committed save and a failed subsequent read are different
        // outcomes. Keep the receipt and show the catalog's retry state.
        try { await refreshCustomAgents(); }
        catch (error) {
            console.warn('[Chat] Committed assistant saved; catalog refresh failed:', error);
            if (lifetime.current.active) setLocalAgentCatalog(previous => ({ ...previous, status: 'error' }));
        }
        return id;
    }, [refreshCustomAgents]);
    const deleteCustomAgent = useCallback(async (id, expectedRecord) => {
        await agentStore.deleteAgent(id, { expectedRecord });
        try { await refreshCustomAgents(); }
        catch (error) {
            console.warn('[Chat] Committed assistant deleted; catalog refresh failed:', error);
            if (lifetime.current.active) setLocalAgentCatalog(previous => ({ ...previous, status: 'error' }));
        }
    }, [refreshCustomAgents]);

    // Local group edits stop on an observed archive replacement or another
    // document's chat snapshot. The old chat store has no cross-tab merge
    // protocol; do not rebase an opened group form onto an unseen archive.
    useEffect(()=>{
        const rerender=()=>chatEngine.refreshLocalChatAuthority();
        const storage=e=>{if(receiveLocalChatArchiveStorage(e))rerender();};
        globalThis.addEventListener(CHAT_ARCHIVE_EVENT,rerender);
        globalThis.addEventListener('storage',storage);
        let channel;
        try{if(typeof BroadcastChannel==='function'){
            channel=new BroadcastChannel(CHAT_ARCHIVE_CHANNEL);channel.onmessage=e=>{if(receiveLocalChatArchiveChange(e.data))rerender();};
        }}catch{/* native storage is still observable */}
        return ()=>{globalThis.removeEventListener(CHAT_ARCHIVE_EVENT,rerender);globalThis.removeEventListener('storage',storage);channel?.close();};
    },[]);
    const captureLocalChatReceipt=useCallback((chatId,openedChat)=>chatEngine.captureLocalChatReceipt(chatId,openedChat),[]);
    const applyLocalChatCommand=useCallback(async(receipt,command,signal)=>{
        try{
            return await withLocalDataMutation(()=>{
                if(signal?.aborted)return {success:false,error:'chat_details_cancelled'};
                return chatEngine.applyLocalChatCommand(receipt,command);
            });
        }catch(error){
            if(error?.message==='local_data_busy')return {success:false,error:'local_data_busy'};
            return {success:false,error:'chat_details_unconfirmed',uncertain:true};
        }
    },[]);

    const retryLocalChatSave=useCallback(()=>chatEngine.retryLocalChatSave(),[]);
    const sendMessage = useCallback((chatId, content, quotedId) => chatEngine.sendMessage(chatId, content, 'user-me', quotedId), []);
    const forwardMessage = useCallback((chatId, content) => chatEngine.forwardMessage(chatId, content), []);
    const queueLocalMessage = useCallback((chatId, content) => chatEngine.queueLocalMessage(chatId, content), []);
    const deleteMessage = useCallback((chatId, msgId) => chatEngine.deleteMessage(chatId, msgId), []);
    const createChat = useCallback((name, pIds, avatar) => chatEngine.createChat(name, pIds, avatar), []);
    const addPersona = useCallback((persona) => chatEngine.addPersona(persona), []);
    const removePersona = useCallback((personaId) => chatEngine.removePersona(personaId), []);
    const triggerGreeting = useCallback((chatId, msg, pId) => chatEngine.triggerGreeting(chatId, msg, pId), []);
    const updateChat = useCallback((chatId, updates) => chatEngine.updateChat(chatId, updates), []);
    const pinChat = useCallback((chatId, isPinned) => chatEngine.pinChat(chatId, isPinned), []);
    const markChatUnread = useCallback((chatId, isUnread) => chatEngine.markChatUnread(chatId, isUnread), []);
    const deleteChat = useCallback((chatId) => chatEngine.deleteChat(chatId), []);
    const clearChatMessages = useCallback((chatId) => chatEngine.clearChatMessages(chatId), []);
    const pinMessage = useCallback((chatId, msgId, isPinned) => chatEngine.pinMessage(chatId, msgId, isPinned), []);
    const votePoll = useCallback((chatId, pollId, optionId, action) => chatEngine.votePoll(chatId, pollId, optionId, action), []);
    const bookmarkMessage = useCallback((chatId, msgId) =>
        // Validate against the live engine after admission, not the menu's
        // potentially stale selected-message object.
        withBookmarkMutation(() => chatEngine.bookmarkMessage(chatId, msgId)).catch(() => ({ success: false, error: 'bookmark_storage_error' })), []);
    const unbookmarkMessage = useCallback((msgId, chatId) =>
        withBookmarkMutation(() => chatEngine.unbookmarkMessage(msgId, chatId)).catch(() => ({ success: false, error: 'bookmark_storage_error' })), []);
    const getBookmarkedMessages = useCallback(() => chatEngine.getBookmarkedMessages(), []);
    const isMessageBookmarked = useCallback((msgId, chatId) => chatEngine.isMessageBookmarked(msgId, chatId), []);
    const markMessagesAsRead = useCallback((chatId, readerId) => chatEngine.markMessagesAsRead(chatId, readerId), []);
    const getMessageReadStatus = useCallback((msgId, chatId) => chatEngine.getMessageReadStatus(msgId, chatId), []);
    const retryAIResponse = useCallback((chatId, errorMessageId) => chatEngine.retryAIResponse(chatId, errorMessageId), []);

    return {
        chats: state.chats,
        chatsHydrated,localChatGeneration:state.localChatGeneration,localChatActionsAvailable:state.localChatActionsAvailable,localChatPersistenceStatus:state.localChatPersistenceStatus,retryLocalChatSave,
        captureLocalChatReceipt,applyLocalChatCommand,
        typingIndicators: state.typingIndicators,
        editingIndicators: state.editingIndicators || {},
        presenceMap: state.presenceMap || {},
        moodMap: state.moodMap || {},
        personas: state.personas,
        localAgentCatalog, refreshCustomAgents, saveCustomAgent, deleteCustomAgent,
        currentUser: { id: 'user-me', name: 'You', avatar: null },

        sendMessage,
        forwardMessage,
        queueLocalMessage,
        deleteMessage,
        createChat,
        addPersona,
        removePersona,
        triggerGreeting,

        setChats: () => console.warn('setChats deprecated'),
        updateChat,
        pinChat,
        markChatUnread,
        deleteChat,
        clearChatMessages,
        pinMessage,
        votePoll,

        bookmarkMessage,
        unbookmarkMessage,
        getBookmarkedMessages,
        isMessageBookmarked,

        markMessagesAsRead,
        getMessageReadStatus,
        retryAIResponse,

        engine: chatEngine,
    };
}
