import {afterEach,describe,expect,it,vi} from 'vitest';
import storage from './ChatStorageService';
const KEY='chat-buddy-chats',RECEIPT='__chat_buddy_chat_migration_v1';
const old=[{id:'old',messages:[]}],next=[{id:'new',messages:[]}];
function fixture(row){
    let latest=row===null?undefined:{key:KEY,value:row,updatedAt:1};
    let staged;
    const tx={error:null,abort:vi.fn(()=>tx.onabort?.())};
    const store={
        get:vi.fn(()=>{const r={result:latest};queueMicrotask(()=>r.onsuccess?.());return r;}),
        put:vi.fn(record=>{staged=record;const r={};queueMicrotask(()=>r.onsuccess?.());return r;})
    };
    tx.objectStore=()=>store;
    vi.spyOn(storage,'init').mockResolvedValue({transaction:()=>tx});
    return {tx,store,complete:()=>{if(staged)latest=staged;tx.oncomplete?.();},current:()=>latest?.value};
}
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
describe('local chat primary transaction receipts',()=>{
    it('strict read does not publish a get result that aborts afterward',async()=>{
        const f=fixture(old),settled=vi.fn();const pending=storage.loadChats({strict:true}).then(value=>{settled(value);return {ok:true};},()=>({ok:false}));
        await vi.waitFor(()=>expect(f.store.get).toHaveBeenCalled());await Promise.resolve();await Promise.resolve();
        const early=settled.mock.calls.length;f.tx.abort();
        expect(await pending).toEqual({ok:false});expect(early).toBe(0);
    });
    it('a successful put request is not a successful primary save until complete',async()=>{
        const f=fixture(old),settled=vi.fn();const pending=storage.saveChats(next,{expected:old}).then(settled);
        await vi.waitFor(()=>expect(f.store.put).toHaveBeenCalled());await Promise.resolve();await Promise.resolve();
        const early=settled.mock.calls.length;f.complete();await pending;expect(early).toBe(0);expect(f.current()).toEqual(next);expect(settled).toHaveBeenCalledWith({status:'committed'});
    });
    it('rejects a native late-write abort rather than quietly accepting the snapshot',async()=>{
        const f=fixture(old);const pending=storage.saveChats(next,{expected:old}).then(()=>({ok:true}),()=>({ok:false}));
        await vi.waitFor(()=>expect(f.store.put).toHaveBeenCalled());f.tx.abort();expect(await pending).toEqual({ok:false});expect(f.current()).toEqual(old);
    });
    it('an independent primary change rejects a stale whole-snapshot write before put',async()=>{
        const other=[{id:'other',messages:[]}],f=fixture(other);
        const pending=storage.saveChats(next,{expected:old}).then(()=>({ok:true}),()=>({ok:false}));
        await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();f.complete();
        expect(await pending).toEqual({ok:false});expect(f.store.put).not.toHaveBeenCalled();expect(f.current()).toEqual(other);
    });
    it('an observed replacement revokes a queued write before touching the primary row',async()=>{
        const f=fixture(old);const pending=storage.saveChats(next,{expected:old,isCurrent:()=>false}).then(()=>({ok:true}),()=>({ok:false}));
        await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();f.complete();
        expect(await pending).toEqual({ok:false});expect(f.store.put).not.toHaveBeenCalled();expect(f.current()).toEqual(old);
    });
    it('a restored-empty main-store receipt suppresses stale legacy migration without rewriting old bytes',async()=>{
        const f=fixture(null),raw=JSON.stringify(old);vi.stubGlobal('localStorage',{getItem:key=>key===RECEIPT?'1':key===KEY?raw:null});
        const work=storage.migrateFromLocalStorage();await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();f.complete();await work;
        expect(f.store.put).not.toHaveBeenCalled();expect(f.current()).toBeUndefined();expect(localStorage.getItem(KEY)).toBe(raw);
    });
});
