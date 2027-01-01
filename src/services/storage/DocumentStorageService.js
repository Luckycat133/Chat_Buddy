/** Document text is authoritative; the search index is derived data. Both
 * existing persisted keys share a transaction and keep their old wire shape. */
import { mainStoreSchema, MainKeyValueStore, isBrowserIndexedDBAvailable, openDatabase } from './indexedDB.js';
import { withLocalDocumentOperation } from '../../config/localBackupStore.js';
import { DOCUMENTS_KEY as DOCS_KEY, DOCUMENT_INDEX_KEY as INDEX_KEY, DOCUMENT_MIGRATION_KEY, notifyDocumentsChanged } from './documentAuthority.js';

function pairTransaction(db, mode, edit) {
    if (!db) return Promise.reject(new Error('Document storage unavailable'));
    return new Promise((resolve, reject) => {
        const tx = db.transaction(mainStoreSchema.storeName, mode);
        const store = tx.objectStore(mainStoreSchema.storeName);
        let next, failure;
        const abort = error => {
            failure = error;
            try { tx.abort(); } catch { reject(failure); }
        };
        tx.oncomplete = () => failure ? reject(failure) : resolve(next);
        tx.onabort = () => reject(failure || tx.error || new Error('Document transaction aborted'));
        tx.onerror = event => abort(event?.target?.error || tx.error || new Error('Document transaction failed'));
        try {
            const docs = store.get(DOCS_KEY);
            const index = store.get(INDEX_KEY);
            index.onsuccess = () => {
                try {
                    const documents = docs.result === undefined ? [] : docs.result.value;
                    const indexedChunks = index.result === undefined ? [] : index.result.value;
                    if (!Array.isArray(documents) || !Array.isArray(indexedChunks)) throw new Error('Invalid document storage');
                    next = edit ? edit(documents, indexedChunks) : { documents, indexedChunks };
                    if (!Array.isArray(next?.documents) || !Array.isArray(next?.indexedChunks)) throw new Error('Expected a synchronous document edit');
                    if (edit) {
                        const updatedAt = Date.now();
                        store.put({ key: DOCS_KEY, value: next.documents, updatedAt });
                        store.put({ key: INDEX_KEY, value: next.indexedChunks, updatedAt });
                    }
                } catch (error) { abort(error); }
            };
        } catch (error) { abort(error); }
    });
}

function legacyRow(key) {
    const raw = localStorage.getItem(key);
    if (raw === null || raw === undefined) return { present: false };
    try {
        const value = JSON.parse(raw);
        return { present: true, valid: Array.isArray(value), value };
    } catch { return { present: true, valid: false }; }
}
function recordAuthority() {
    // The already committed IDB write remains successful if a browser
    // blocks this optional local authority receipt. Explicit restore sets
    // its own receipt within the existing compensation boundary.
    try { localStorage.setItem?.(DOCUMENT_MIGRATION_KEY, '1'); } catch { /* keep original bytes */ }
}

class DocumentStorageService extends MainKeyValueStore {
    async init() {
        if (!isBrowserIndexedDBAvailable()) return null;
        if (!this._initPromise) {
            const opening = openDatabase(mainStoreSchema, { rejectBlocked: true });
            this._initPromise = opening;
            const reset = () => { if (this._initPromise === opening) this._initPromise = null; };
            opening.then(db => {
                if (!db) { reset(); return; }
                db.onversionchange = () => { db.close(); reset(); };
                db.onclose = reset;
            }, reset);
        }
        return this._initPromise;
    }

    async readSnapshot() {
        return pairTransaction(await this.init(), 'readonly');
    }

    async updateDocuments(edit) {
        const next = await withLocalDocumentOperation(async () => {
            const next = await pairTransaction(await this.init(), 'readwrite', edit);
            recordAuthority();
            return next;
        });
        notifyDocumentsChanged(false); // other tabs; the originating provider already has the receipt
        return next;
    }

    // Retain the existing read helpers for callers, but never hydrate a view
    // by interleaving two independent transactions or swallowing failures.
    loadDocuments() { return this.readSnapshot().then(snapshot => snapshot.documents); }
    loadIndex() { return this.readSnapshot().then(snapshot => snapshot.indexedChunks); }

    saveDocuments(documents) { return this.updateDocuments((_old, indexedChunks) => ({ documents, indexedChunks })); }
    saveIndex(indexedChunks) { return this.updateDocuments((documents) => ({ documents, indexedChunks })); }

    async migrateFromLocalStorage() {
        if (localStorage.getItem(DOCUMENT_MIGRATION_KEY) === '1') return;
        if (!legacyRow(DOCS_KEY).present && !legacyRow(INDEX_KEY).present) return;

        await withLocalDocumentOperation(async () => {
            if (localStorage.getItem(DOCUMENT_MIGRATION_KEY) === '1') return;
            const legacyDocs = legacyRow(DOCS_KEY), legacyIndex = legacyRow(INDEX_KEY);
            if (!legacyDocs.present && !legacyIndex.present) return;
            const db = await this.init();
            if (!db) throw new Error('Document storage unavailable');
            await new Promise((resolve, reject) => {
                const tx = db.transaction(mainStoreSchema.storeName, 'readwrite');
                const store = tx.objectStore(mainStoreSchema.storeName);
                let failure;
                const abort = error => {
                    failure = error;
                    try { tx.abort(); } catch { reject(error); }
                };
                tx.oncomplete = () => failure ? reject(failure) : resolve();
                tx.onabort = () => reject(failure || tx.error || new Error('Document migration aborted'));
                tx.onerror = event => abort(event?.target?.error || tx.error || new Error('Document migration failed'));
                try {
                    const docs = store.get(DOCS_KEY);
                    const index = store.get(INDEX_KEY);
                    index.onsuccess = () => {
                        try {
                            // A retained row, including [], identifies an
                            // existing IndexedDB authority. Never splice a
                            // different legacy half into that snapshot.
                            if (docs.result !== undefined || index.result !== undefined) return;
                            if (!legacyDocs.present) return; // an index alone cannot authorize a document
                            if (!legacyDocs.valid) throw new Error('Invalid legacy document storage');
                            const updatedAt = Date.now();
                            store.put({ key: DOCS_KEY, value: legacyDocs.value, updatedAt });
                            store.put({ key: INDEX_KEY, value: legacyIndex.valid ? legacyIndex.value : [], updatedAt });
                        } catch (error) { abort(error); }
                    };
                } catch (error) { abort(error); }
            });
            recordAuthority();
        });
    }
}

export default new DocumentStorageService();
