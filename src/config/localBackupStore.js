import { openDatabase } from '../services/storage/indexedDB.js';

const LOCK_NAME = 'chat-buddy:local-backup-maintenance';
let active = false;
let mutationUsers = 0;

// Reject overlapping maintenance operations instead of silently queuing a
// destructive restore/clear. Web Locks also coordinate cooperating tabs.
export async function withLocalBackupOperation(work) {
    if (active || mutationUsers) throw new Error('local_data_busy');
    active = true;
    try {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (typeof locks?.request === 'function') {
            return await locks.request(LOCK_NAME, { ifAvailable: true }, lock => {
                if (!lock) throw new Error('local_data_busy');
                return work();
            });
        }
        return await work();
    } finally { active = false; }
}

// Browser-local document/media mutations cooperate with destructive
// maintenance, while independent stores can still serialize locally.
export async function withLocalDataMutation(work) {
    if (active) throw new Error('local_data_busy');
    mutationUsers++;
    try {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (typeof locks?.request === 'function') {
            return await locks.request(LOCK_NAME, { mode: 'shared', ifAvailable: true }, lock => {
                if (!lock) throw new Error('local_data_busy');
                return work();
            });
        }
        return await work();
    } finally { mutationUsers--; }
}

// Preserve the document module’s existing helper contract.
export const withLocalDocumentOperation = withLocalDataMutation;

export async function openBackupStore(schema) {
    const db = await openDatabase(schema, { rejectBlocked: true });
    try {
        if (!db?.objectStoreNames.contains(schema.storeName)) {
            throw new Error(`missing_backup_store:${schema.dbName}`);
        }
        return db;
    } catch (error) {
        db?.close();
        throw error;
    }
}

// Resolve only on transaction completion, including read-only transactions.
// An individual getAll/put success is not proof that its transaction survived.
function transaction(db, schema, mode, enqueue) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(schema.storeName, mode);
        let result;
        let failure;
        const abort = (error) => {
            failure ??= error || new Error('backup_transaction_failed');
            try { tx.abort(); } catch { reject(failure); }
        };
        const guarded = callback => (...args) => {
            try { callback(...args); } catch (error) { abort(error); }
        };
        tx.oncomplete = () => failure ? reject(failure) : resolve(result);
        tx.onabort = () => reject(failure || tx.error || new Error('backup_transaction_aborted'));
        tx.onerror = event => abort(event?.target?.error || tx.error || new Error('backup_transaction_error'));
        guarded(() => enqueue(tx.objectStore(schema.storeName), value => { result = value; }, guarded))();
    });
}

export async function readBackupStore(schema) {
    const db = await openBackupStore(schema);
    try {
        return await transaction(db, schema, 'readonly', (store, setResult, guarded) => {
            const request = store.getAll();
            request.onsuccess = guarded(() => {
                if (!Array.isArray(request.result)) throw new Error('invalid_backup_read');
                setResult(request.result);
            });
        });
    } finally { db.close(); }
}

export async function clearBackupStore(schema) {
    const db = await openBackupStore(schema);
    try {
        await transaction(db, schema, 'readwrite', store => { store.clear(); });
    } finally { db.close(); }
}

// Keep original structured-cloned records in memory for compensation, not a
// JSON re-encoding (which would lose e.g. a Date or a typed array). Bound the
// estimated retained size and record count before each destructive write.
export function createRollbackBudget(maxBytes, maxRecordsPerStore) {
    let remaining = maxBytes;
    const consume = amount => {
        remaining -= amount;
        if (remaining < 0) throw new Error('backup_rollback_snapshot_too_large');
    };
    return {
        reserve(record, count) {
            if (count > maxRecordsPerStore) throw new Error('backup_rollback_snapshot_too_large');
            const seen = new WeakSet();
            const pending = [record];
            while (pending.length) {
                const value = pending.pop();
                consume(24); // conservative per-value bookkeeping
                if (typeof value === 'string') { consume(value.length * 2); continue; }
                if (!value || typeof value !== 'object') continue;
                if (seen.has(value)) continue;
                seen.add(value);
                if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) { consume(value.byteLength); continue; }
                if (typeof Blob !== 'undefined' && value instanceof Blob) { consume(value.size); continue; }
                if (value instanceof Date) continue;
                if (value instanceof Map) {
                    for (const [key, entry] of value) { consume(32); pending.push(key, entry); }
                    continue;
                }
                if (value instanceof Set) {
                    for (const entry of value) { consume(16); pending.push(entry); }
                    continue;
                }
                if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
                    throw new Error('backup_rollback_snapshot_unsupported');
                }
                for (const key of Object.keys(value)) { consume(key.length * 2 + 16); pending.push(value[key]); }
            }
        },
    };
}

function putAll(store, records) {
    store.clear();
    for (const record of records) store.put(record);
}

// The preimage is acquired inside the very same read/write transaction as
// replacement. A later failure can therefore compensate the exact committed
// preceding stores without racing a separate snapshot/read transaction.
export function replaceBackupStore(db, schema, records, budget) {
    return transaction(db, schema, 'readwrite', (store, setResult, guarded) => {
        const previous = [];
        const request = store.openCursor();
        request.onsuccess = guarded(() => {
            const cursor = request.result;
            if (cursor) {
                budget.reserve(cursor.value, previous.length + 1);
                previous.push(cursor.value);
                cursor.continue();
                return;
            }
            putAll(store, records);
            setResult(previous);
        });
    });
}

function sameImportedValue(current, expected) {
    if (Object.is(current, expected)) return true;
    if (!current || !expected || typeof current !== 'object' || typeof expected !== 'object') return false;
    if (Array.isArray(expected)) {
        if (!Array.isArray(current) || current.length !== expected.length) return false;
    } else if (Object.getPrototypeOf(current) !== Object.prototype || Object.getPrototypeOf(expected) !== Object.prototype) return false;
    const keys = Object.keys(expected);
    return Object.keys(current).length === keys.length &&
        keys.every(key => Object.hasOwn(current, key) && sameImportedValue(current[key], expected[key]));
}

// Another tab may have edited a committed store. Never overwrite newer data
// while attempting compensation: compare and restore in one transaction.
export function rollbackBackupStore(db, schema, previous, imported) {
    return transaction(db, schema, 'readwrite', (store, _setResult, guarded) => {
        const key = schema.storeName === 'kv' ? 'key' : 'id';
        const expected = new Map(imported.map(row => [row[key], row]));
        const request = store.getAll(undefined, imported.length + 1);
        request.onsuccess = guarded(() => {
            const rows = request.result;
            if (!Array.isArray(rows) || rows.length !== imported.length ||
                rows.some(row => !expected.has(row[key]) || !sameImportedValue(row, expected.get(row[key])))) {
                throw new Error('backup_rollback_conflict');
            }
            putAll(store, previous);
        });
    });
}

// An explicit older chat-only archive is a patch to its own kv record, not
// permission to clear documents, indexes or other independently owned data.
export function replaceBackupRecord(db,schema,record,budget){
    return transaction(db,schema,'readwrite',(store,done,guard)=>{
        const key=schema.storeName==='kv'?'key':'id';
        const request=store.get(record[key]);
        request.onsuccess=guard(()=>{
            const previous=request.result;
            if(previous!==undefined)budget.reserve(previous,1);
            store.put(record);done(previous);
        });
    });
}
export function rollbackBackupRecord(db,schema,previous,imported){
    return transaction(db,schema,'readwrite',(store,_done,guard)=>{
        const key=schema.storeName==='kv'?'key':'id',identity=imported[key];
        const request=store.get(identity);
        request.onsuccess=guard(()=>{
            if(!sameImportedValue(request.result,imported))throw new Error('backup_rollback_conflict');
            if(previous===undefined)store.delete(identity);
            else store.put(previous);
        });
    });
}
