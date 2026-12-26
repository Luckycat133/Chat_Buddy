import { afterEach, describe, expect, it, vi } from 'vitest';
import storage from './DocumentStorageService.js';

const DOCS = 'chat-buddy-documents';
const INDEX = 'chat-buddy-rag-index';

// Control the transaction boundary separately from individual requests.
function database(rows = {}) {
    const store = {
        get: vi.fn(key => {
            const request = { result: rows[key] };
            queueMicrotask(() => request.onsuccess?.());
            return request;
        }),
        put: vi.fn()
    };
    const tx = {
        objectStore: () => store,
        abort: vi.fn(() => tx.onabort())
    };
    const db = { transaction: vi.fn(() => tx) };
    vi.spyOn(storage, 'init').mockResolvedValue(db);
    return { store, tx, db };
}

const append = (docs, chunks) => ({
    documents: [...docs, { id: 'new' }],
    indexedChunks: [...chunks, { documentId: 'new' }]
});

describe('Document and search index transaction', () => {
    afterEach(() => vi.restoreAllMocks());

    it('reads the current pair, queues both writes and waits for complete', async () => {
        const { store, db, tx } = database({
            [DOCS]: { value: [{ id: 'other-tab' }] },
            [INDEX]: { value: [{ documentId: 'other-tab' }] }
        });
        const saved = vi.fn();
        const pending = storage.updateDocuments(append).then(saved);
        await vi.waitFor(() => expect(store.put).toHaveBeenCalledTimes(2));
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.transaction).toHaveBeenCalledWith('kv', 'readwrite');
        expect(saved).not.toHaveBeenCalled();
        const next = append([{ id: 'other-tab' }], [{ documentId: 'other-tab' }]);
        const updatedAt = expect.any(Number);
        expect(store.put.mock.calls).toEqual([
            [{ key: DOCS, value: next.documents, updatedAt }],
            [{ key: INDEX, value: next.indexedChunks, updatedAt }]
        ]);
        tx.oncomplete();
        await pending;
        expect(saved).toHaveBeenCalledWith(next);
    });

    it('rejects a late abort even after both writes were queued', async () => {
        const { store, tx } = database();
        const pending = storage.updateDocuments(append);
        await vi.waitFor(() => expect(store.put).toHaveBeenCalledTimes(2));
        tx.abort();
        await expect(pending).rejects.toThrow('aborted');
    });

    it('aborts the first write when the second put throws synchronously', async () => {
        const { store, tx } = database();
        store.put.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
            throw new DOMException('Clone failed', 'DataCloneError');
        });
        await expect(storage.updateDocuments(append)).rejects.toThrow('Clone failed');
        expect(tx.abort).toHaveBeenCalledOnce();
    });

    it.each([DOCS, INDEX])('does not replace an invalid %s row with an empty array', async key => {
        const { store, tx } = database({ [key]: { value: null } });
        await expect(storage.updateDocuments(append)).rejects.toThrow('Invalid document storage');
        expect(tx.abort).toHaveBeenCalledOnce();
        expect(store.put).not.toHaveBeenCalled();
    });

    it('rejects an incomplete edit before either key can be overwritten', async () => {
        const { store } = database();
        await expect(storage.updateDocuments(() => ({ documents: [] }))).rejects.toThrow('synchronous');
        expect(store.put).not.toHaveBeenCalled();
    });

    it('does not acknowledge a change without IndexedDB', async () => {
        vi.spyOn(storage, 'init').mockResolvedValue(null);
        await expect(storage.updateDocuments(append)).rejects.toThrow('unavailable');
    });
});

describe('Legacy document migration', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it.each([{}, { [DOCS]: { value: [] }, [INDEX]: { value: [] } }])(
        'imports only missing rows from legacy storage (%j)',
        async rows => {
            const { store, tx, db } = database(rows);
            const legacy = {
                [DOCS]: JSON.stringify([{ id: 'legacy' }]),
                [INDEX]: JSON.stringify([{ documentId: 'legacy' }])
            };
            vi.stubGlobal('localStorage', { getItem: key => legacy[key] ?? null });
            const completed = vi.fn();
            const pending = storage.migrateFromLocalStorage().then(completed);
            await vi.waitFor(() => expect(store.get).toHaveBeenCalledTimes(2));
            expect(db.transaction).toHaveBeenCalledTimes(1);
            expect(db.transaction).toHaveBeenCalledWith('kv', 'readwrite');
            expect(completed).not.toHaveBeenCalled();
            expect(store.put.mock.calls.map(([row]) => [row.key, row.value]))
                .toEqual(Object.keys(rows).length ? [] : [
                    [DOCS, [{ id: 'legacy' }]],
                    [INDEX, [{ documentId: 'legacy' }]]
                ]);
            tx.oncomplete();
            await pending;
            expect(completed).toHaveBeenCalledOnce();
        }
    );
});
