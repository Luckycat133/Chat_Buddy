/** Existing custom-agents store; no new schema or archive fields. */
import { agentStoreSchema, isBrowserIndexedDBAvailable, openDatabase } from '../../services/storage/indexedDB.js';
import { withLocalDataMutation } from '../../config/localBackupStore.js';
import { agentRecordFromDraft, isLocalTaskAgentRecord, sameAgentRecord } from './agentRecords.js';
import { notifyAgentsChanged } from './agentAuthority.js';
import { rotateMemoryConsent } from '../memory/memoryConsent.js';

function transaction(db, mode, enqueue) {
    if (!db) return Promise.reject(new Error('agent_storage_unavailable'));
    return new Promise((resolve, reject) => {
        const tx = db.transaction(agentStoreSchema.storeName, mode);
        let result, failure;
        const abort = error => {
            failure = error;
            try { tx.abort(); } catch { reject(error); }
        };
        const guarded = callback => (...args) => { try { callback(...args); } catch (error) { abort(error); } };
        tx.oncomplete = () => failure ? reject(failure) : resolve(result);
        tx.onabort = () => reject(failure || tx.error || new Error('agent_transaction_aborted'));
        tx.onerror = event => abort(event?.target?.error || tx.error || new Error('agent_transaction_failed'));
        guarded(() => enqueue(tx.objectStore(agentStoreSchema.storeName), value => { result = value; }, guarded))();
    });
}

class AgentStore {
    async init() {
        if (!isBrowserIndexedDBAvailable()) return null;
        if (!this._initPromise) {
            const opening = openDatabase(agentStoreSchema, { rejectBlocked: true });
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

    /** Create is insert-only. An edit must own the exact record the editor
     * opened; compare and patch in the same read/write transaction. */
    async saveAgent(draft, { expectedRecord } = {}) {
        const editing = Boolean(draft?.id);
        const id = editing ? draft.id : `custom-agent-${crypto.randomUUID()}`;
        if (editing && (!expectedRecord || expectedRecord.id !== id)) throw new Error('agent_conflict');
        const result = await withLocalDataMutation(async () => transaction(await this.init(), 'readwrite', (store, finish, guard) => {
            if (!editing) { store.add(agentRecordFromDraft(draft, id)); finish(id); return; }
            const request = store.get(id);
            request.onsuccess = guard(() => {
                const current = request.result;
                if (!isLocalTaskAgentRecord(current) || !sameAgentRecord(current, expectedRecord)) throw new Error('agent_conflict');
                rotateMemoryConsent(id);
                store.put(agentRecordFromDraft(draft, id, current));
                finish(id);
            });
        }));
        notifyAgentsChanged(id);
        return result;
    }

    async getAllAgents() {
        return withLocalDataMutation(async () => transaction(await this.init(), 'readonly', (store, finish, guard) => {
            const request = store.getAll();
            request.onsuccess = guard(() => {
                if (!Array.isArray(request.result)) throw new Error('agent_storage_invalid');
                const time = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0;
                finish([...request.result].sort((a, b) => time(b?.createdAt) - time(a?.createdAt)));
            });
        }));
    }

    async getAgentById(id) {
        return withLocalDataMutation(async () => transaction(await this.init(), 'readonly', (store, finish, guard) => {
            const request = store.get(id);
            request.onsuccess = guard(() => finish(request.result ?? null));
        }));
    }

    async deleteAgent(id, { expectedRecord } = {}) {
        if (!expectedRecord || expectedRecord.id !== id) throw new Error('agent_conflict');
        await withLocalDataMutation(async () => transaction(await this.init(), 'readwrite', (store, _finish, guard) => {
            const request = store.get(id);
            request.onsuccess = guard(() => {
                if (!isLocalTaskAgentRecord(request.result) || !sameAgentRecord(request.result, expectedRecord)) throw new Error('agent_conflict');
                rotateMemoryConsent(id, { disable: true });
                store.delete(id);
            });
        }));
        notifyAgentsChanged(id);
    }
}
export const agentStore = new AgentStore();
