import React, { createContext, useContext, useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useLocalStorage } from '../hooks/useLocalStorage';
import { buildRAGContext, addDocumentToIndex } from '../utils/ragUtils';
import { projectDocumentSnapshot } from '../utils/documentProjection';
import { isFileTypeSupported, MAX_FILE_SIZE } from '../utils/fileUtils';
import documentStorage from '../services/storage/DocumentStorageService';
import { DOCUMENT_CHANGE_EVENT, DOCUMENT_CHANGE_CHANNEL, DOCUMENT_CHANGE_SOURCE } from '../services/storage/documentAuthority';

const DocumentContext = createContext();
const empty = (status, storageError = null) => ({ documents: [], indexedChunks: [], warning: false, status, storageError });

// eslint-disable-next-line react-refresh/only-export-components
export const useDocuments = () => {
    const context = useContext(DocumentContext);
    if (!context) throw new Error('useDocuments must be used within a DocumentProvider');
    return context;
};

function preparedDocument(fileData) {
    if (!isFileTypeSupported(fileData?.name) || !Number.isSafeInteger(fileData.size) || fileData.size < 0 ||
        fileData.size > MAX_FILE_SIZE || typeof fileData.content !== 'string' || fileData.content.includes('\u0000') ||
        new TextEncoder().encode(fileData.content).byteLength > MAX_FILE_SIZE) throw new Error('invalid_file');
    return {
        id: crypto.randomUUID(), name: fileData.name, size: fileData.size, type: fileData.type,
        icon: fileData.icon, content: fileData.content, addedAt: new Date().toISOString(),
    };
}

export const DocumentProvider = ({ children }) => {
    const [view, setView] = useState(() => empty('loading'));
    const [ragEnabled, setRagEnabled] = useLocalStorage('chat-buddy-rag-enabled', true);
    const currentView = useRef(view);
    const lifecycle = useRef({ active: false, generation: 0, epoch: 0, chain: Promise.resolve() });

    const begin = useCallback(() => {
        const life = lifecycle.current;
        const ticket = { generation: life.generation, epoch: ++life.epoch };
        const next = empty('loading');
        currentView.current = next;
        if (life.active) setView(next);
        return ticket;
    }, []);
    const publish = useCallback((ticket, next) => {
        const life = lifecycle.current;
        if (!life.active || ticket.generation !== life.generation || ticket.epoch !== life.epoch) return;
        currentView.current = next;
        setView(next);
    }, []);
    const enqueue = useCallback(work => {
        const life = lifecycle.current;
        const operation = life.chain.catch(() => {}).then(work);
        life.chain = operation.catch(() => {});
        return operation;
    }, []);

    const refresh = useCallback(() => {
        const ticket = begin();
        return enqueue(async () => {
            try {
                await documentStorage.migrateFromLocalStorage();
                const raw = await documentStorage.readSnapshot();
                publish(ticket, { ...projectDocumentSnapshot(raw), status: 'ready', storageError: null });
                return true;
            } catch (error) {
                publish(ticket, empty('error', error?.message || 'Document storage unavailable'));
                return false;
            }
        });
    }, [begin, enqueue, publish]);

    useLayoutEffect(() => {
        const life = lifecycle.current;
        life.active = true;
        return () => {
            life.active = false;
            life.generation++;
            currentView.current = empty('loading');
        };
    }, []);
    useEffect(() => {
        void refresh();
        const changed = () => void refresh();
        const visible = () => { if (document.visibilityState === 'visible') changed(); };
        globalThis.addEventListener(DOCUMENT_CHANGE_EVENT, changed);
        globalThis.addEventListener('focus', changed);
        document.addEventListener('visibilitychange', visible);
        let channel;
        try {
            if (typeof BroadcastChannel === 'function') {
                channel = new BroadcastChannel(DOCUMENT_CHANGE_CHANNEL);
                channel.onmessage = event => { if (event.data?.source !== DOCUMENT_CHANGE_SOURCE) changed(); };
            }
        } catch { /* focus/read maintenance remain available */ }
        return () => {
            globalThis.removeEventListener(DOCUMENT_CHANGE_EVENT, changed);
            globalThis.removeEventListener('focus', changed);
            document.removeEventListener('visibilitychange', visible);
            channel?.close();
        };
    }, [refresh]);

    const commit = useCallback(edit => {
        const ticket = begin();
        return enqueue(async () => {
            let raw;
            try {
                await documentStorage.migrateFromLocalStorage();
                raw = await documentStorage.updateDocuments(edit);
            } catch (error) {
                publish(ticket, empty('error', error?.message || 'Document storage unavailable'));
                throw error;
            }
            // The transaction already committed. A derived-view failure is
            // a read error, never a reason to retry this durable mutation.
            try { publish(ticket, { ...projectDocumentSnapshot(raw), status: 'ready', storageError: null }); }
            catch (error) { publish(ticket, empty('error', error?.message || 'Document view unavailable')); }
        });
    }, [begin, enqueue, publish]);

    const addDocument = useCallback(async (fileData) => {
        const newDoc = preparedDocument(fileData);
        // Build the accepted document's derived index once, inside its paired
        // write. The edit always reads the latest raw arrays in IndexedDB.
        await commit((docs, chunks) => ({
            documents: [newDoc, ...docs],
            indexedChunks: addDocumentToIndex(newDoc, chunks, { persist: false })
        }));
        return newDoc;
    }, [commit]);

    const removeDocuments = useCallback((ids) => {
        const removed = new Set(ids);
        return commit((docs, chunks) => ({
            documents: docs.filter(d => !removed.has(d?.id)),
            indexedChunks: chunks.filter(c => !removed.has(c?.documentId))
        }));
    }, [commit]);
    const removeDocument = useCallback(id => removeDocuments([id]), [removeDocuments]);

    const searchForContext = useCallback((query) => {
        const snapshot = currentView.current;
        if (!ragEnabled || snapshot.status !== 'ready' || !snapshot.indexedChunks.length) return null;
        return buildRAGContext(query, snapshot.indexedChunks);
    }, [ragEnabled]);
    const getDocument = useCallback(id => currentView.current.status === 'ready'
        ? currentView.current.documents.find(doc => doc.id === id) : undefined, []);
    // A retry of a chat reference must prove the original saved document is
    // still present, not rely on a possibly stale cross-tab UI snapshot.
    const confirmDocument = useCallback(async id => {
        const raw = await documentStorage.readSnapshot();
        const matches = raw.documents.filter(doc => doc?.id === id);
        return matches.length === 1 ? matches[0] : null;
    }, []);
    const toggleRAG = useCallback(() => setRagEnabled(prev => !prev), [setRagEnabled]);

    return <DocumentContext.Provider value={{
        ...view, ragEnabled, refresh, addDocument, removeDocument, removeDocuments,
        searchForContext, getDocument, confirmDocument, toggleRAG, setRagEnabled
    }}>{children}</DocumentContext.Provider>;
};
