/**
 * DocumentStorageService
 * Stores document metadata and RAG index in IndexedDB.
 */

import { MainKeyValueStore } from './indexedDB.js';

const DOCS_KEY = 'chat-buddy-documents';
const INDEX_KEY = 'chat-buddy-rag-index';

class DocumentStorageService extends MainKeyValueStore {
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
