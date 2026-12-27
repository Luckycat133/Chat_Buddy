import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { exportAllData } from './apiConfig';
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

function openedStore(schema, records) {
    return {
        close: vi.fn(),
        objectStoreNames: { contains: (name) => name === schema.storeName },
        transaction: () => ({ objectStore: () => ({ getAll: () => {
            const request = { result: records };
            queueMicrotask(() => request.onsuccess());
            return request;
        } }) }),
    };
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
