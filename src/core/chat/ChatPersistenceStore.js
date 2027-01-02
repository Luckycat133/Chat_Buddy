import { normalizeChat } from './ChatNormalizer';
import { dedupeDirectSocialChats } from './ChatDeduplicator';
import { settleReplyArtifacts } from './ChatAIOperator';
import {CHAT_MIGRATION_RECEIPT,localChatArchiveEpoch,broadcastLocalChatSnapshotChanged} from './localChatArchiveAuthority';
import {withLocalDataMutation} from '../../config/localBackupStore';


export const durableChats = chats => chats.map(chat => settleReplyArtifacts(chat, null, false));

export const DEFAULT_CHAT_STORAGE_KEY = 'chat-buddy-chats';
export const DEFAULT_CHAT_STORAGE_CANDIDATES = [
    'chat-buddy-chats',
    'chat-buddy:chat-buddy-chats',
];
export const DEFAULT_MIGRATION_META_KEY = 'migrations';
export const DEFAULT_CHAT_MIGRATION_FLAG = 'chatStorageV2';
const MISSING = Symbol('missing chat snapshot');
const UNREADABLE = Symbol('unreadable chat snapshot');
function same(a,b){try{return JSON.stringify(a)===JSON.stringify(b);}catch{return false;}}
export function chatMigrationSuppressed(){
    try{return globalThis.localStorage?.getItem(CHAT_MIGRATION_RECEIPT)==='1';}
    catch{return true;}
}
export function readChatMirror(storage,candidates=DEFAULT_CHAT_STORAGE_CANDIDATES){
    for(const key of candidates){
        const value=storage.get(key,MISSING,UNREADABLE);
        if(value===MISSING)continue;
        return {key,value,valid:Array.isArray(value)};
    }
    return {key:null,value:null,valid:true};
}
function sameMirror(a,b){return a.key===b.key&&a.valid===b.valid&&(a.valid?same(a.value,b.value):a.value===b.value);}
function normalizedRows(value){return Array.isArray(value)?value.map(normalizeChat).filter(Boolean):[];}
function copySnapshot(value){return typeof globalThis.structuredClone==='function'?globalThis.structuredClone(value):JSON.parse(JSON.stringify(value));}


/** Hydration reads the primary and publishes a projection. Only the actual
 * archive session may synchronize or queue a snapshot. */
export async function hydrateChatsFromIndexedDB({
    chatStorage,
    storageKeyCandidates = DEFAULT_CHAT_STORAGE_CANDIDATES,
    isCurrentGeneration,
    hasConcurrentMutation,
    getCurrentChats,
    personas,
    getPersonas = () => personas,
    requireKnownPeer = Boolean(personas?.length),
    currentUserId = 'user-me',
    onPrimary,
    preserveMutation,
    synchronizeMirror,
}) {
    await chatStorage.migrateFromLocalStorage(storageKeyCandidates,{isCurrent:isCurrentGeneration});
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };

    const hydrated = await chatStorage.loadChats({ strict: true });
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
    onPrimary?.(hydrated);
    if (!Array.isArray(hydrated)) return { status: 'empty', chats: null };

    const normalized = hydrated.map(normalizeChat).filter(Boolean);
    const currentChats = getCurrentChats();
    if (same(normalized,currentChats)) {
        synchronizeMirror?.(currentChats,hydrated);
        return { status: 'unchanged', chats: null };
    }

    // A user mutation that occurred while IndexedDB was loading is newer than
    // the persisted snapshot. Persist the in-memory state instead of clobbering it.
    if (hasConcurrentMutation()) {
        if(!preserveMutation)return {status:'conflict',chats:null};
        const result=await preserveMutation(hydrated);
        return isCurrentGeneration()?result:{status:'aborted',chats:null};
    }

    const dedupedChats = dedupeDirectSocialChats(normalized, getPersonas(), currentUserId, { requireKnownPeer }).chats;
    if (!isCurrentGeneration()) return { status: 'aborted', chats: null };
    if (hasConcurrentMutation()) {
        if(!preserveMutation)return {status:'conflict',chats:null};
        const result=await preserveMutation(hydrated);
        return isCurrentGeneration()?result:{status:'aborted',chats:null};
    }

    // Successful IDB recovery may populate memory. Preserve unreadable local bytes
    // for recovery instead of overwriting them as a side effect of app startup.
    synchronizeMirror?.(dedupedChats,hydrated);
    return { status: 'replaced', chats: dedupedChats };
}

export function scheduleDebouncedChatSave({
    previousTimer,getChats,persistSnapshot,
}) {
    clearTimeout(previousTimer);
    return setTimeout(() => {
        const chats = durableChats(getChats());
        persistSnapshot(chats);
    }, 0);
}

export function flushPendingChatSave({
    pendingTimer,chats,persistSnapshot,
}) {
    if (!pendingTimer) return false;
    clearTimeout(pendingTimer);
    const snapshot = durableChats(chats);
    persistSnapshot(snapshot);
    return true;
}


/** One document's observed archive head. Writes serialize behind startup and
 * compare the primary inside its native transaction. The old mirror is not
 * a second writable authority, nor a replacement for a failed primary put. */
export function withChatArchiveMutation(work){
    return withLocalDataMutation(()=>{
        const locks=globalThis.navigator?.locks;
        return typeof locks?.request==='function'?locks.request('chat-buddy:local-chat-archive-write',work):work();
    });
}

export class LocalChatArchiveSession {
    constructor({storage,chatStorage,storageKey=DEFAULT_CHAT_STORAGE_KEY,candidates=DEFAULT_CHAT_STORAGE_CANDIDATES,notify=()=>{}}){
        this.storage=storage;this.chatStorage=chatStorage;this.storageKey=storageKey;this.candidates=candidates;this.notify=notify;
        this.epoch=localChatArchiveEpoch();this.mirror=readChatMirror(storage,candidates);this.suppressed=chatMigrationSuppressed();
        this.status='loading';this.expected=undefined;this.pending=null;this.queued=false;this.revoked=false;this.loaded=false;this.mirrorRetained=false;
    }
    current(){return !this.revoked&&this.epoch===localChatArchiveEpoch();}
    setStatus(status){if(this.status!==status){this.status=status;this.notify();}}
    revoke(){this.revoked=true;this.setStatus('stale');}
    /** The preview is only for a fast first render. An explicit main-store
     * replacement forbids reviving an omitted local fallback. */
    preview(){return this.suppressed||!this.mirror.valid?[]:normalizedRows(this.mirror.value);}
    observePrimary(value){this.expected=copySnapshot(value);this.loaded=true;}
    compatiblePreview(primary){
        if(this.suppressed)return primary===null;
        if(!this.mirror.valid)return false;
        return primary===null||same(primary,this.mirror.value)||same(normalizedRows(primary),normalizedRows(this.mirror.value));
    }
    synchronizeMirror(chats,primary){
        if(!this.current())return;
        // If the two older copies differ, keep the raw legacy evidence for
        // export instead of silently destroying it on a startup read.
        const matchesPrimary=primary===null&&!this.suppressed||Array.isArray(primary)&&(same(primary,this.mirror.value)||same(normalizedRows(primary),normalizedRows(this.mirror.value)));
        if(!this.mirror.valid||!sameMirror(this.mirror,readChatMirror(this.storage,this.candidates))||
            (this.mirror.key!==null&&!matchesPrimary)){
            this.mirrorRetained=true;return;
        }
        // Explicit restoration owns the raw archive. A startup projection
        // must not change even a compatible imported mirror.
        if(this.suppressed||primary===null&&this.mirror.key===null)return;
        // A normalized canonical mirror is safe only for the copy actually
        // observed in this session.
        this.writeMirror(chats);
    }
    writeMirror(chats){
        if(!this.current()||!this.mirror.valid||!sameMirror(this.mirror,readChatMirror(this.storage,this.candidates)))return false;
        const oldKey=this.mirror.key;
        this.storage.set(this.storageKey,chats);
        const actual=readChatMirror(this.storage,this.candidates);
        if(actual.key!==this.storageKey||!actual.valid||!same(actual.value,chats))return false;
        this.mirror=actual;
        if(oldKey&&oldKey!==this.storageKey){
            const metadata=this.storage.get(DEFAULT_MIGRATION_META_KEY,{});
            this.storage.set(DEFAULT_MIGRATION_META_KEY,{...metadata,[DEFAULT_CHAT_MIGRATION_FLAG]:{from:oldKey,to:this.storageKey,migratedAt:new Date().toISOString()}});
        }
        return true;
    }
    async commit(chats){
        const ensure=()=>{if(!this.current())throw new Error('chat_archive_changed');if(!this.loaded)throw new Error('chat_storage_unavailable');};
        ensure();
        // Own the actual queued bytes even if an older component holds a
        // mutable nested object while the native write lock is pending.
        const snapshot=copySnapshot(chats);
        return withChatArchiveMutation(async()=>{
                ensure();
                const currentMirror=readChatMirror(this.storage,this.candidates);
                if(!sameMirror(this.mirror,currentMirror))throw new Error('chat_archive_changed');
                const receipt=await this.chatStorage.saveChats(snapshot,{expected:this.expected,isCurrent:()=>this.current()});
                if(receipt?.status==='fallback'){
                    if(this.expected!==null||this.suppressed||this.mirrorRetained||!this.writeMirror(snapshot))throw new Error('chat_storage_unavailable');
                }else if(receipt?.status==='committed'){
                    this.expected=copySnapshot(snapshot);
                    // The primary commit, not the optional mirror, owns the
                    // durable receipt. A denied mirror cannot cause a resend.
                    try{if(!this.mirrorRetained&&!this.writeMirror(snapshot))this.mirrorRetained=true;}catch{this.mirrorRetained=true;}
                    if(this.mirrorRetained)broadcastLocalChatSnapshotChanged();
                }else throw new Error('chat_storage_unconfirmed');
        });
    }
}
