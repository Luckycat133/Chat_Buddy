import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentProvider, useDocuments } from './DocumentContext';
import { projectDocumentSnapshot } from '../utils/documentProjection';
import { DOCUMENT_CHANGE_EVENT } from '../services/storage/documentAuthority';

const mock = vi.hoisted(() => ({ migrate: vi.fn(), read: vi.fn(), update: vi.fn() }));
vi.mock('../services/storage/DocumentStorageService', () => ({
    default: { migrateFromLocalStorage: mock.migrate, readSnapshot: mock.read, updateDocuments: mock.update },
}));
const doc = (id, content = 'Current bounded text') => ({ id, name: id + '.txt', content, size: content.length, type: 'txt' });
const chunk = (documentId, content, chunkIndex = 0) => ({ documentId, documentName: 'stale name', chunkIndex, content, keywords: ['synthetic'] });
function deferred() { let resolve; const promise = new Promise(ok => { resolve = ok; }); return { promise, resolve }; }
beforeEach(() => {
    localStorage.clear();
    mock.migrate.mockReset().mockResolvedValue();
    mock.read.mockReset().mockResolvedValue({ documents: [], indexedChunks: [] });
    mock.update.mockReset();
});

describe('document projection authority', () => {
    it('uses actual document text instead of stale chunks, and preserves but never projects an orphan or ambiguous record', () => {
        const documents = [doc('retained', 'Current only content'), doc('duplicate', 'first'), doc('duplicate', 'second')];
        const indexedChunks = [chunk('retained', 'Old confidential text'), chunk('deleted', 'Orphan confidential text'), chunk('duplicate', 'Ambiguous')];
        const raw = JSON.stringify({ documents, indexedChunks });
        const view = projectDocumentSnapshot({ documents, indexedChunks });
        expect(view.documents.map(row => row.id)).toEqual(['retained']);
        expect(view.indexedChunks).toMatchObject([{ documentId: 'retained', documentName: 'retained.txt', content: 'Current only content' }]);
        expect(view.warning).toBe(true);
        expect(JSON.stringify({ documents, indexedChunks })).toBe(raw);
    });

    it('retains legitimate owned legacy index text for a metadata-only document, but bounds oversized chunks', () => {
        const documents = [{ id: 'legacy', name: 'old.txt', type: 'text/plain' }];
        const text = '旧'.repeat(1700) + '结尾';
        const view = projectDocumentSnapshot({ documents, indexedChunks: [chunk('legacy', text), chunk('foreign', 'No document')] });
        expect(view.documents.map(row => row.id)).toEqual(['legacy']);
        expect(view.indexedChunks.length).toBeGreaterThan(1);
        expect(view.indexedChunks.every(row => row.documentId === 'legacy' && row.content.length <= 500)).toBe(true);
        expect(view.indexedChunks.at(-1).content).toContain('结尾');
    });
});

describe('document context view and durable edit lifecycle', () => {
    it('invalidates a prior search projection immediately when storage changes, then reads the authoritative pair', async () => {
        mock.read.mockResolvedValueOnce({ documents: [doc('old', 'confidential evidence old')], indexedChunks: [] });
        const { result } = renderHook(useDocuments, { wrapper: DocumentProvider });
        await waitFor(() => expect(result.current.status).toBe('ready'));
        expect(result.current.searchForContext('confidential evidence')?.context).toContain('confidential evidence old');
        const delayed = deferred();
        mock.read.mockReturnValueOnce(delayed.promise);
        act(() => window.dispatchEvent(new Event(DOCUMENT_CHANGE_EVENT)));
        expect(result.current.status).toBe('loading');
        expect(result.current.searchForContext('confidential evidence')).toBeNull();
        await act(async () => delayed.resolve({ documents: [], indexedChunks: [chunk('old', 'confidential evidence old')] }));
        await waitFor(() => expect(result.current.status).toBe('ready'));
        expect(result.current.documents).toEqual([]);
        expect(result.current.searchForContext('confidential evidence')).toBeNull();
        expect(result.current.warning).toBe(true);
    });

    it('exposes a strict read failure and allows an actual retry rather than treating corruption as an empty library', async () => {
        mock.read.mockRejectedValueOnce(Error('synthetic transaction abort'));
        const { result } = renderHook(useDocuments, { wrapper: DocumentProvider });
        await waitFor(() => expect(result.current.status).toBe('error'));
        expect(result.current.storageError).toContain('transaction abort');
        mock.read.mockResolvedValueOnce({ documents: [doc('retained')], indexedChunks: [] });
        await act(async () => result.current.refresh());
        expect(result.current.documents.map(row => row.id)).toEqual(['retained']);
        expect(result.current.status).toBe('ready');
    });

    it('applies explicit removals to the latest stored pair and does not erase unrelated or concurrently added raw records', async () => {
        const old = doc('old'), other = doc('other');
        mock.read.mockResolvedValueOnce({ documents: [old], indexedChunks: [chunk('old', old.content)] });
        const { result } = renderHook(useDocuments, { wrapper: DocumentProvider });
        await waitFor(() => expect(result.current.status).toBe('ready'));
        const raw = { documents: [old, other, null], indexedChunks: [chunk('old', old.content), chunk('other', other.content), null] };
        mock.update.mockImplementation(async edit => edit(raw.documents, raw.indexedChunks));
        await act(async () => result.current.removeDocuments(['old']));
        expect(result.current.documents.map(row => row.id)).toEqual(['other']);
        const returned = await mock.update.mock.results[0].value;
        expect(returned.documents).toEqual([other, null]); // unknown original bytes retained
        expect(returned.indexedChunks).toEqual([chunk('other', other.content), null]);
    });

    it('serializes edits after hydration and does not publish an older read over a later edit', async () => {
        const first = deferred(), write = deferred();
        mock.read.mockReturnValueOnce(first.promise);
        mock.update.mockImplementation(async edit => { await write.promise; return edit([doc('concurrent')], []); });
        const { result } = renderHook(useDocuments, { wrapper: DocumentProvider });
        let pending;
        act(() => { pending = result.current.addDocument({ name: 'new.txt', size: 3, type: 'txt', content: 'new' }); });
        expect(mock.update).not.toHaveBeenCalled();
        await act(async () => first.resolve({ documents: [doc('old')], indexedChunks: [] }));
        await waitFor(() => expect(mock.update).toHaveBeenCalledTimes(1));
        expect(result.current.status).toBe('loading');
        await act(async () => { write.resolve(); await pending; });
        expect(result.current.documents.map(row => row.name)).toEqual(['new.txt', 'concurrent.txt']);
        expect(result.current.status).toBe('ready');
    });
});

it('does not turn a committed document receipt into a retryable failure if its view cannot be derived', async () => {
    const { result } = renderHook(useDocuments, { wrapper: DocumentProvider });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    mock.update.mockResolvedValueOnce({ documents: [{ get id() { throw Error('synthetic view failure'); } }], indexedChunks: [] });
    let receipt;
    await act(async () => { receipt = await result.current.addDocument({ name: 'saved.txt', size: 5, type: 'txt', content: 'saved' }); });
    expect(receipt).toMatchObject({ name: 'saved.txt', content: 'saved' });
    expect(mock.update).toHaveBeenCalledOnce();
    expect(result.current.status).toBe('error');
    expect(result.current.storageError).toContain('view failure');
});
