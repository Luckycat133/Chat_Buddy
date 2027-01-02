/** Primary local-chat row. A request success is not a committed transaction. */
import { mainStoreSchema, MainKeyValueStore, openDatabase } from './indexedDB.js';
import { CHAT_ARCHIVE_KEYS, CHAT_MIGRATION_RECEIPT } from '../../core/chat/localChatArchiveAuthority.js';

const CHATS_KEY=CHAT_ARCHIVE_KEYS[0];
function transaction(db,mode,work){
    return new Promise((resolve,reject)=>{
        let tx,result,failure;
        const abort=error=>{
            failure??=error||new Error('chat_storage_aborted');
            try{tx.abort();}catch{reject(failure);}
        };
        try{
            tx=db.transaction(mainStoreSchema.storeName,mode);
            tx.oncomplete=()=>failure?reject(failure):resolve(result);
            tx.onabort=()=>reject(failure||tx.error||new Error('chat_storage_aborted'));
            tx.onerror=event=>abort(event?.target?.error||tx.error||new Error('chat_storage_failed'));
            const guarded=callback=>(...args)=>{try{callback(...args);}catch(error){abort(error);}};
            work(tx.objectStore(mainStoreSchema.storeName),value=>{result=value;},guarded);
        }catch(error){if(tx)abort(error);else reject(error);}
    });
}
export function sameChatSnapshot(a,b){
    try{return JSON.stringify(a)===JSON.stringify(b);}catch{return false;}
}

class ChatStorageService extends MainKeyValueStore {
    async init(){
        // A blocked/failed open is not a permanent cached failure. Close old
        // connections on version changes instead of blocking other stores.
        if(!this._initPromise){
            const pending=openDatabase(mainStoreSchema,{rejectBlocked:true}).then(db=>{
                if(db)db.onversionchange=()=>{db.close();if(this._initPromise===pending)this._initPromise=null;};
                return db;
            }).catch(error=>{if(this._initPromise===pending)this._initPromise=null;throw error;});
            this._initPromise=pending;
        }
        const pending=this._initPromise,db=await pending;
        if(!db&&this._initPromise===pending)this._initPromise=null;
        return db;
    }
    async loadChats({strict=false}={}){
        try{
            const db=await this.init();
            if(!db)return null;
            return await transaction(db,'readonly',(store,done,guard)=>{
                const request=store.get(CHATS_KEY);
                request.onsuccess=guard(()=>{
                    if(request.result===undefined){done(null);return;}
                    if(!Array.isArray(request.result.value))throw new Error('chat_storage_invalid');
                    done(request.result.value);
                });
            });
        }catch(error){if(strict)throw error;return null;}
    }

    async saveChats(chats,{expected,isCurrent=()=>true}={}){
        if(!Array.isArray(chats))throw new Error('chat_storage_invalid');
        if(!isCurrent())throw new Error('chat_archive_changed');
        const db=await this.init();
        if(!isCurrent())throw new Error('chat_archive_changed');
        if(!db)return {status:'fallback'};
        return transaction(db,'readwrite',(store,done,guard)=>{
            const request=store.get(CHATS_KEY);
            request.onsuccess=guard(()=>{
                if(!isCurrent())throw new Error('chat_archive_changed');
                const row=request.result;
                // Never erase an unknown or malformed primary row. The
                // expected array was actually observed by this document.
                if(row!==undefined&&!Array.isArray(row.value))throw new Error('chat_storage_invalid');
                if(expected!==undefined&&!(row===undefined?expected===null:Array.isArray(expected)&&sameChatSnapshot(row.value,expected)))throw new Error('chat_archive_changed');
                store.put({key:CHATS_KEY,value:chats,updatedAt:Date.now()});
                done({status:'committed'});
            });
        });
    }

    async migrateFromLocalStorage(candidateKeys=CHAT_ARCHIVE_KEYS,{isCurrent=()=>true}={}){
        try{
            if(!isCurrent()||localStorage.getItem(CHAT_MIGRATION_RECEIPT)==='1')return;
            const legacy=this.readLegacyChats(candidateKeys);
            if(legacy===null)return;
            const db=await this.init();
            if(!db||!isCurrent())return;
            await transaction(db,'readwrite',(store,_done,guard)=>{
                const request=store.get(CHATS_KEY);
                request.onsuccess=guard(()=>{
                    // Check the primary and the current local fallback at the
                    // actual transaction boundary, not before an open wait.
                    if(!isCurrent()||localStorage.getItem(CHAT_MIGRATION_RECEIPT)==='1'||request.result!==undefined)return;
                    const current=this.readLegacyChats(candidateKeys);
                    if(current!==null&&sameChatSnapshot(current,legacy))store.put({key:CHATS_KEY,value:current,updatedAt:Date.now()});
                });
            });
        }catch{/* A strict subsequent read decides whether primary is available. Retain legacy bytes. */}
    }

    readLegacyChats(candidateKeys=CHAT_ARCHIVE_KEYS){
        for(const key of candidateKeys){
            const raw=localStorage.getItem(key);
            if(raw===null)continue;
            try{const parsed=JSON.parse(raw);return Array.isArray(parsed)?parsed:null;}
            catch{return null;}
        }
        return null;
    }
}
export default new ChatStorageService();
