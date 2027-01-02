import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildWebV2Backup, exportAllData } from './apiConfig';
import { isBrowserIndexedDBAvailable, openDatabase } from '../services/storage/indexedDB.js';
vi.mock('../services/storage/indexedDB.js', async (original) => ({
    ...await original(), openDatabase: vi.fn(), isBrowserIndexedDBAvailable: vi.fn(),
}));

let click;
beforeEach(() => {
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:backup'), revokeObjectURL: vi.fn() });
    click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    isBrowserIndexedDBAvailable.mockReturnValue(true);
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

function openedStore(schema, records, shouldAbort = false) {
    const database = {
        close: vi.fn(),
        objectStoreNames: { contains: (name) => name === schema.storeName },
        transaction() {
            const tx = { objectStore: () => ({ getAll: () => {
                const request = { result: records };
                queueMicrotask(() => {
                    request.onsuccess();
                    queueMicrotask(() => {
                        if (shouldAbort) tx.onabort();
                        else tx.oncomplete();
                    });
                });
                return request;
            } }) };
            return tx;
        },
    };
    return database;
}

it('does not download a full backup when IndexedDB is unavailable', async () => {
    isBrowserIndexedDBAvailable.mockReturnValue(false);
    await expect(exportAllData()).rejects.toThrow('indexeddb_unavailable');
    expect(click).not.toHaveBeenCalled();
});

it('does not turn an unreadable store into an instruction to erase it on restore', async () => {
    openDatabase.mockImplementation(async (schema) => {
        if (schema.storeName === 'memories') throw new Error('read_failed');
        return openedStore(schema, []);
    });
    await expect(exportAllData()).rejects.toThrow('read_failed');
    expect(click).not.toHaveBeenCalled();
});

it('downloads complete readable stores, retaining genuinely empty stores', async () => {
    openDatabase.mockImplementation(async (schema) => openedStore(schema,
        schema.storeName === 'memories' ? [{ id: 'm1', note: 'fixture' }] : []));
    const backup = await exportAllData();
    expect(backup.indexedDB['chat-buddy-memories'].memories).toEqual([{ id: 'm1', note: 'fixture' }]);
    expect(backup.indexedDB['chat-buddy-images'].images).toEqual([]);
    expect(Object.keys(backup.indexedDB)).toHaveLength(5);
    expect(click).toHaveBeenCalledOnce();
});


it('waits for read transaction outcomes and closes every opened connection on failure', async () => {
    const opened = [];
    openDatabase.mockImplementation(async schema => {
        const db = openedStore(schema, [], schema.storeName === 'images');
        opened.push(db);
        return db;
    });
    await expect(exportAllData()).rejects.toThrow('backup_transaction_aborted');
    expect(click).not.toHaveBeenCalled();
    expect(opened).toHaveLength(5);
    for (const db of opened) expect(db.close).toHaveBeenCalledOnce();
});

it('an explicitly partial snapshot omits a failed store rather than exporting empty deletion instructions', async () => {
    localStorage.setItem('chat-buddy-other-app-data', 'owned');
    localStorage.setItem('chat-buddyOtherApplication', 'not owned');
    openDatabase.mockImplementation(async schema => openedStore(schema, [], schema.storeName === 'images'));
    const backup = await buildWebV2Backup();
    expect(backup.indexedDB).not.toHaveProperty('chat-buddy-images');
    expect(backup.indexedDB['chat-buddy-memories'].memories).toEqual([]);
    expect(backup.localStorage['chat-buddy-other-app-data']).toBe('owned');
    expect(backup.localStorage).not.toHaveProperty('chat-buddyOtherApplication');
    expect(click).not.toHaveBeenCalled();
    localStorage.clear();
});

it('includes a legacy-only bookmark shelf in the canonical Web v2 key without mutating its bytes', async () => {
    localStorage.clear();
    const saved = [{ messageId: 'old-id', chatId: 'old-chat', content: 'saved' }];
    const raw = JSON.stringify(saved, null, 2);
    localStorage.setItem('message-bookmarks', raw);
    openDatabase.mockImplementation(async schema => openedStore(schema, []));
    const backup = await buildWebV2Backup();
    expect(backup.localStorage['chat-buddy:message-bookmarks']).toEqual(saved);
    expect(localStorage.getItem('message-bookmarks')).toBe(raw);
    expect(localStorage.getItem('chat-buddy:message-bookmarks')).toBeNull();
    localStorage.clear();
});

it('omits only the known legacy Moments session credential from Web v2 copy without changing retained local bytes',async()=>{
    localStorage.clear();
    const raw=JSON.stringify({posts:[{id:'legacy',content:'Synthetic retained'}],imageApiKey:'synthetic-old-key',imageApiUrl:'/local-images',unknown:{keep:true}},null,2);
    localStorage.setItem('chat-buddy-moments',raw);
    openDatabase.mockImplementation(async schema=>openedStore(schema,[]));
    const backup=await buildWebV2Backup();
    expect(backup.localStorage['chat-buddy-moments']).toEqual({posts:[{id:'legacy',content:'Synthetic retained'}],imageApiUrl:'/local-images',unknown:{keep:true}});
    expect(localStorage.getItem('chat-buddy-moments')).toBe(raw);localStorage.clear();
});

it('uses the effective historical learner key as a portable v2 record without rewriting it or exporting unrelated old keys',async()=>{
    localStorage.clear();
    const real='sensei_learner_profile',portable='chat-buddy:sensei-learner-profile';
    const value={mastered:['math_arithmetic'],quiz_history:[],unknown:{retain:true}},raw=JSON.stringify(value,null,2);
    localStorage.setItem(real,raw);localStorage.setItem(portable,JSON.stringify({mastered:['stale']}));
    localStorage.setItem('sensei_unrelated','keep');
    openDatabase.mockImplementation(async schema=>openedStore(schema,[]));
    try{
        const backup=await buildWebV2Backup();
        expect(backup.localStorage[portable]).toEqual(value);
        expect(backup.localStorage).not.toHaveProperty(real);expect(backup.localStorage).not.toHaveProperty('sensei_unrelated');
        expect(localStorage.getItem(real)).toBe(raw);
        expect(JSON.parse(localStorage.getItem(portable))).toEqual({mastered:['stale']});
        localStorage.removeItem(real);
        expect((await buildWebV2Backup()).localStorage[portable]).toEqual({mastered:['stale']});
    }finally{localStorage.clear();}
});
