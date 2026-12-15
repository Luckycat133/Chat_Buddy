/**
 * DocumentStorageService
 * Stores document metadata and RAG index in IndexedDB.
 */

import { mainStoreSchema, MainKeyValueStore } from './indexedDB.js';

const DOCS_KEY = 'chat-buddy-documents';
const INDEX_KEY = 'chat-buddy-rag-index';

class DocumentStorageService extends MainKeyValueStore {
    // Read the latest pair and apply a synchronous edit in one serialized transaction.
    // A put request may succeed even if the transaction subsequently aborts.
    async updateDocuments(edit) {
        const db = await this.init();
        if (!db) throw new Error('Document storage unavailable');

        return new Promise((resolve, reject) => {
            const tx = db.transaction(mainStoreSchema.storeName, 'readwrite');
            const store = tx.objectStore(mainStoreSchema.storeName);
            let next, failure;
            tx.oncomplete = () => resolve(next);
            tx.onabort = () => reject(failure || tx.error || new Error('Document update aborted'));

            const docs = store.get(DOCS_KEY);
            const index = store.get(INDEX_KEY);
            // IndexedDB runs requests in order. A failed read aborts this transaction.
            index.onsuccess = () => {
                try {
                    const documents = docs.result === undefined ? [] : docs.result.value;
                    const indexedChunks = index.result === undefined ? [] : index.result.value;
                    if (!Array.isArray(documents) || !Array.isArray(indexedChunks)) {
                        throw new Error('Invalid document storage');
                    }
                    next = edit(documents, indexedChunks);
                    if (!Array.isArray(next?.documents) || !Array.isArray(next?.indexedChunks)) {
                        throw new Error('Expected a synchronous document edit');
                    }
                    const updatedAt = Date.now();
                    store.put({ key: DOCS_KEY, value: next.documents, updatedAt });
                    store.put({ key: INDEX_KEY, value: next.indexedChunks, updatedAt });
                } catch (error) {
                    // Includes synchronous failures, e.g. cloning the second value.
                    failure = error;
                    tx.abort();
                }
            };
        });
    }

    loadDocuments() {
        return this.loadArray(DOCS_KEY, []);
    }

    saveDocuments(documents) {
        return this.saveArray(DOCS_KEY, documents);
    }

    loadIndex() {
        return this.loadArray(INDEX_KEY, []);
    }

    saveIndex(indexedChunks) {
        return this.saveArray(INDEX_KEY, indexedChunks);
    }

    async migrateFromLocalStorage() {
        try {
            const docs = await this.loadDocuments();
            if (docs.length === 0) {
                const rawDocs = localStorage.getItem(DOCS_KEY);
                if (rawDocs) {
                    try {
                        const parsed = JSON.parse(rawDocs);
                        if (Array.isArray(parsed)) {
                            await this.saveDocuments(parsed);
                        }
                    } catch {
                        // ignore
                    }
                }
            }

            const index = await this.loadIndex();
            if (index.length === 0) {
                const rawIndex = localStorage.getItem(INDEX_KEY);
                if (rawIndex) {
                    try {
                        const parsed = JSON.parse(rawIndex);
                        if (Array.isArray(parsed)) {
                            await this.saveIndex(parsed);
                        }
                    } catch {
                        // ignore
                    }
                }
            }
        } catch {
            // non-fatal
        }
    }
}

export default new DocumentStorageService();
