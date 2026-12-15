import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from 'react';
import { useLocalStorage } from '../hooks/useLocalStorage';
import {
    buildRAGContext,
    addDocumentToIndex
} from '../utils/ragUtils';
import documentStorage from '../services/storage/DocumentStorageService';

const DocumentContext = createContext();

// eslint-disable-next-line react-refresh/only-export-components
export const useDocuments = () => {
    const context = useContext(DocumentContext);
    if (!context) throw new Error('useDocuments must be used within a DocumentProvider');
    return context;
};

export const DocumentProvider = ({ children }) => {
    // Document metadata now primarily stored in IndexedDB (with legacy migration).
    const [documents, setDocuments] = useState([]);

    // RAG enabled state
    const [ragEnabled, setRagEnabled] = useLocalStorage('chat-buddy-rag-enabled', true);

    // Indexed chunks now primarily stored in IndexedDB.
    const [indexedChunks, setIndexedChunks] = useState([]);

    const hydration = useRef(null);
    useEffect(() => {
        let disposed = false;

        async function hydrate() {
            await documentStorage.migrateFromLocalStorage();
            const [storedDocs, storedIndex] = await Promise.all([
                documentStorage.loadDocuments(),
                documentStorage.loadIndex()
            ]);
            if (disposed) return;
            setDocuments(Array.isArray(storedDocs) ? storedDocs : []);
            setIndexedChunks(Array.isArray(storedIndex) ? storedIndex : []);
        }

        hydration.current = hydrate();
        return () => { disposed = true; };
    }, []);

    const commit = useCallback(async (edit) => {
        await hydration.current;
        const next = await documentStorage.updateDocuments(edit);
        setDocuments(next.documents);
        setIndexedChunks(next.indexedChunks);
    }, []);

    // Add a new document
    const addDocument = useCallback(async (fileData) => {
        const newDoc = {
            id: crypto.randomUUID(),
            name: fileData.name,
            size: fileData.size,
            type: fileData.type,
            icon: fileData.icon,
            content: fileData.content,
            addedAt: new Date().toISOString()
        };

        await commit((docs, chunks) => ({
            documents: [newDoc, ...docs],
            indexedChunks: addDocumentToIndex(newDoc, chunks, { persist: false })
        }));
        return newDoc;
    }, [commit]);

    // Clear only the displayed IDs; keep additions made in another tab.
    const removeDocuments = useCallback((ids) => {
        const removed = new Set(ids);
        return commit((docs, chunks) => ({
            documents: docs.filter(d => !removed.has(d.id)),
            indexedChunks: chunks.filter(c => !removed.has(c.documentId))
        }));
    }, [commit]);
    const removeDocument = useCallback(id => removeDocuments([id]), [removeDocuments]);

    // Search documents for RAG context
    const searchForContext = useCallback((query) => {
        if (!ragEnabled || indexedChunks.length === 0) {
            return null;
        }
        return buildRAGContext(query, indexedChunks);
    }, [ragEnabled, indexedChunks]);

    // Get document by ID
    const getDocument = useCallback((documentId) => {
        return documents.find(d => d.id === documentId);
    }, [documents]);

    // Toggle RAG
    const toggleRAG = useCallback(() => {
        setRagEnabled(prev => !prev);
    }, [setRagEnabled]);

    const value = {
        documents,
        ragEnabled,
        indexedChunks,
        addDocument,
        removeDocument,
        removeDocuments,
        searchForContext,
        getDocument,
        toggleRAG,
        setRagEnabled
    };

    return (
        <DocumentContext.Provider value={value}>
            {children}
        </DocumentContext.Provider>
    );
};
