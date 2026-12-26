import { isBrowserIndexedDBAvailable, openDatabase } from '../services/storage/indexedDB.js';
import { importPortablePreferences } from './portablePreferences';
import { INDEXED_DB_SCHEMAS } from './indexedDbSchemas.js';

const LOCAL_STORAGE_PREFIX = 'chat-buddy';
const ENV_OVERRIDE_STORAGE_SLOT = `${LOCAL_STORAGE_PREFIX}:session-api-key`;
const ENV_FALLBACK_DISABLED_FLAG = ['__CHAT_BUDDY_BLOCK_ENV', 'API', 'KEY__'].join('_');

export const BACKUP_CONSTANTS = Object.freeze({
    currentVersion: 2,
    maxSizeBytes: 50 * 1024 * 1024,
    maxRecordsPerStore: 100000,
    storagePrefix: LOCAL_STORAGE_PREFIX,
    maxKeyLength: 200,
    maxBaseUrlLength: 2048,
    validationTimeoutMs: 15000,
});

const CURRENT_BACKUP_VERSION = BACKUP_CONSTANTS.currentVersion;
const MAX_BACKUP_SIZE_BYTES = BACKUP_CONSTANTS.maxSizeBytes;
const MAX_BACKUP_RECORDS_PER_STORE = BACKUP_CONSTANTS.maxRecordsPerStore;
const PERSISTED_CONFIG_KEYS = ['baseUrl', 'model', 'temperature', 'maxTokens', 'timeout', 'maxRetries'];
const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function stripApiKey(config = {}) {
    if (!config || typeof config !== 'object') return null;
    const sanitized = {};
    for (const key of PERSISTED_CONFIG_KEYS) {
        if (Object.hasOwn(config, key)) sanitized[key] = config[key];
    }
    return sanitized;
}

function disableEnvFallbackForTab() {
    try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
            window.sessionStorage.setItem(ENV_OVERRIDE_STORAGE_SLOT, ENV_FALLBACK_DISABLED_FLAG);
        }
    } catch {
        // best-effort
    }
}

async function getAllStoreRecords(schema) {
    const db = await openDatabase(schema);
    if (!db?.objectStoreNames.contains(schema.storeName)) {
        throw new Error(`missing_backup_store:${schema.dbName}`);
    }

    return new Promise((resolve, reject) => {
        const tx = db.transaction(schema.storeName, 'readonly');
        const store = tx.objectStore(schema.storeName);
        const request = store.getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
    });
}

async function clearStoreRecords(schema) {
    const db = await openDatabase(schema);
    if (!db) throw new Error('clear_database_unavailable');
    try {
        if (!db.objectStoreNames.contains(schema.storeName)) throw new Error('clear_store_unavailable');
        await new Promise((resolve, reject) => {
            const tx = db.transaction(schema.storeName, 'readwrite');
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error || new Error('clear_transaction_aborted'));
            tx.objectStore(schema.storeName).clear();
        });
    } finally {
        db.close();
    }
}

async function replaceStoreRecords(schema, records = [], db) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(schema.storeName, 'readwrite');
        const store = tx.objectStore(schema.storeName);
        let settled = false;
        const fail = (error) => {
            if (settled) return;
            settled = true;
            reject(error || new Error('backup_transaction_failed'));
        };
        tx.oncomplete = () => {
            if (settled) return;
            settled = true;
            resolve(records.length);
        };
        tx.onerror = () => fail(tx.error || new Error('backup_transaction_error'));
        tx.onabort = () => fail(tx.error || new Error('backup_transaction_aborted'));
        try {
            store.clear();
            for (const record of records) store.put(record);
        } catch (error) {
            try {
                tx.abort();
            } catch {
                /* ignore */
            }
            fail(error);
        }
    });
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAllowedStorageKey(key) {
    return typeof key === 'string' && key.length <= BACKUP_CONSTANTS.maxKeyLength && (
        key.startsWith('chat-buddy:') || key.startsWith('chat-buddy-')
    );
}

export function assertSafeBaseUrl(baseUrl) {
    if (baseUrl === undefined || baseUrl === null || baseUrl === '') return;
    if (typeof baseUrl !== 'string' || baseUrl.length > BACKUP_CONSTANTS.maxBaseUrlLength) {
        throw new Error('invalid_backup_base_url');
    }
    if (baseUrl.startsWith('/') && !baseUrl.startsWith('//')) return;

    let parsed;
    try {
        parsed = new URL(baseUrl);
    } catch {
        throw new Error('invalid_backup_base_url');
    }
    if (parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
        throw new Error('invalid_backup_base_url');
    }
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('invalid_backup_base_url');
}

function parseBackupValue(value) {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

function stripDangerousKeys(value, seen = new WeakSet()) {
    if (Array.isArray(value)) {
        if (seen.has(value)) return value;
        seen.add(value);
        return value.map((item) => stripDangerousKeys(item, seen));
    }
    if (!isPlainObject(value)) return value;
    if (seen.has(value)) return value;
    seen.add(value);

    const sanitized = {};
    for (const [key, entry] of Object.entries(value)) {
        if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
        sanitized[key] = stripDangerousKeys(entry, seen);
    }
    return sanitized;
}

function sanitizeBackupValue(key, value) {
    const parsed = stripDangerousKeys(parseBackupValue(value));

    if (key === 'chat-buddy:api-config' || key === 'chat-buddy-api-config') {
        if (!isPlainObject(parsed)) throw new Error('invalid_backup_api_config');
        assertSafeBaseUrl(parsed.baseUrl);
        return stripApiKey(parsed);
    }

    if (key === 'chat-buddy:api-profiles' || key === 'chat-buddy-api-profiles') {
        if (!Array.isArray(parsed)) throw new Error('invalid_backup_api_profiles');
        return parsed.map((profile) => {
            if (!isPlainObject(profile) || !isPlainObject(profile.config)) {
                throw new Error('invalid_backup_api_profiles');
            }
            assertSafeBaseUrl(profile.config.baseUrl);
            return { ...profile, config: stripApiKey(profile.config) };
        });
    }

    return parsed;
}

function validateBackupPayload(data) {
    if (!isPlainObject(data) || !isPlainObject(data._meta) || data._meta.app !== 'Chat Buddy') {
        throw new Error('invalid_backup');
    }

    const isV2 = Object.hasOwn(data, 'localStorage') || Object.hasOwn(data, 'indexedDB');
    const expectedVersion = isV2 ? CURRENT_BACKUP_VERSION : 1;
    if (data._meta.version !== expectedVersion) throw new Error('unsupported_backup_version');

    const rawLocalStorage = isV2
        ? data.localStorage
        : Object.fromEntries(Object.entries(data).filter(([key]) => key !== '_meta'));
    if (!isPlainObject(rawLocalStorage)) throw new Error('invalid_backup_storage');

    const localStorageData = {};
    for (const [key, value] of Object.entries(rawLocalStorage)) {
        if (!isAllowedStorageKey(key)) throw new Error(`invalid_backup_key:${key}`);
        localStorageData[key] = sanitizeBackupValue(key, value);
    }

    const indexedDBData = isV2 ? (data.indexedDB || {}) : {};
    if (!isPlainObject(indexedDBData)) throw new Error('invalid_backup_indexeddb');

    const allowedDatabases = new Set(INDEXED_DB_SCHEMAS.map((schema) => schema.dbName));
    for (const dbName of Object.keys(indexedDBData)) {
        if (!allowedDatabases.has(dbName) || !isPlainObject(indexedDBData[dbName])) {
            throw new Error(`invalid_backup_database:${dbName}`);
        }
    }

    for (const schema of INDEXED_DB_SCHEMAS) {
        const database = indexedDBData[schema.dbName];
        if (!database) continue;
        const storeNames = Object.keys(database);
        if (storeNames.some((storeName) => storeName !== schema.storeName)) {
            throw new Error(`invalid_backup_store:${schema.dbName}`);
        }
        const records = database[schema.storeName];
        if (!Array.isArray(records) || records.length > MAX_BACKUP_RECORDS_PER_STORE || records.some((record) => !isPlainObject(record))) {
            throw new Error(`invalid_backup_records:${schema.dbName}`);
        }
        const key = schema.storeName === 'kv' ? 'key' : 'id';
        const seen = new Set();
        for (const record of records) {
            const value = record[key];
            if (typeof value !== 'string' || !value || seen.has(value)) {
                throw new Error(`invalid_backup_record_key:${schema.dbName}`);
            }
            seen.add(value);
        }
    }

    return { localStorageData, indexedDBData };
}

function getLocalStorageBackupData() {
    const backup = {};
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(LOCAL_STORAGE_PREFIX)) continue;
        try {
            backup[key] = JSON.parse(localStorage.getItem(key));
        } catch (e) {
            console.warn('[apiConfig] localStorage JSON parse failed for key:', key, e?.message);
            backup[key] = localStorage.getItem(key);
        }
    }
    return backup;
}

export async function clearAllAppData(onClearSession) {
    if (typeof onClearSession === 'function') {
        onClearSession();
    } else {
        disableEnvFallbackForTab();
    }

    const keysToRemove = new Set(Object.keys(localStorage));
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key) keysToRemove.add(key);
    }
    for (const key of keysToRemove) {
        if (key.startsWith('chat-buddy:') || key.startsWith('chat-buddy-')) {
            localStorage.removeItem(key);
        }
    }
    // Explicit legacy fallback key.
    localStorage.removeItem('chat-buddy-chats');

    if (!isBrowserIndexedDBAvailable()) throw new Error('clear_app_data_incomplete');

    const results = await Promise.allSettled(INDEXED_DB_SCHEMAS.map(clearStoreRecords));
    if (results.some(({ status }) => status === 'rejected')) {
        throw new Error('clear_app_data_incomplete');
    }
}

/**
 * Export all Chat Buddy data as a JSON blob (chats, settings, profiles…).
 */
export async function buildWebV2Backup({ requireComplete = false } = {}) {
    const indexedDBData = {};
    if (requireComplete && !isBrowserIndexedDBAvailable()) throw new Error('indexeddb_unavailable');
    if (isBrowserIndexedDBAvailable()) {
        await Promise.all(INDEXED_DB_SCHEMAS.map(async (schema) => {
            try {
                const records = await getAllStoreRecords(schema);
                indexedDBData[schema.dbName] = {
                    ...(indexedDBData[schema.dbName] || {}),
                    [schema.storeName]: records
                };
            } catch (e) {
                if (requireComplete) throw e;
                console.warn('[apiConfig] IndexedDB export failed:', schema.dbName, e?.message);
                indexedDBData[schema.dbName] = {
                    ...(indexedDBData[schema.dbName] || {}),
                    [schema.storeName]: []
                };
            }
        }));
    }

    return {
        _meta: {
            app: 'Chat Buddy',
            exportedAt: new Date().toISOString(),
            version: CURRENT_BACKUP_VERSION,
            includesIndexedDB: true
        },
        localStorage: getLocalStorageBackupData(),
        indexedDB: indexedDBData
    };
}

export async function exportAllData() {
    // An empty store is destructive on restore. A failed read is not an empty store.
    const data = await buildWebV2Backup({ requireComplete: true });
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `chat-buddy-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return data;
}

/**
 * Import data from a JSON file (previously exported).
 * Returns number of keys restored.
 */
export function importData(file, onImportSessionReset) {
    return new Promise((resolve, reject) => {
        if (!file || file.size > MAX_BACKUP_SIZE_BYTES) {
            reject(new Error('backup_too_large'));
            return;
        }

        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                const data = JSON.parse(e.target.result);
                if (data?.format === "chat-buddy.preferences") {
                    resolve(importPortablePreferences(data));
                    return;
                }
                const { localStorageData, indexedDBData } = validateBackupPayload(data);
                const sanitizedIndexedDBData = stripDangerousKeys(indexedDBData);

                const indexedDBAvailable = isBrowserIndexedDBAvailable();
                const hasIndexedDBEntries = Object.values(sanitizedIndexedDBData).some((database) =>
                    Object.values(database || {}).some((records) => Array.isArray(records) && records.length > 0),
                );
                if (!indexedDBAvailable && hasIndexedDBEntries) {
                    throw new Error('indexeddb_unavailable');
                }

                let count = 0;

                if (indexedDBAvailable) {
                    // Resolve all stores before the first destructive action.
                    const destinations = [];
                    try {
                        for (const schema of INDEXED_DB_SCHEMAS) {
                            const records = sanitizedIndexedDBData?.[schema.dbName]?.[schema.storeName];
                            if (!Array.isArray(records)) continue;
                            const db = await openDatabase(schema);
                            if (!db?.objectStoreNames.contains(schema.storeName)) {
                                db?.close();
                                throw new Error(`missing_backup_store:${schema.dbName}`);
                            }
                            destinations.push({ schema, records, db });
                        }
                        for (const { schema, records, db } of destinations) {
                            count += await replaceStoreRecords(schema, records, db);
                        }
                    } finally {
                        for (const { db } of destinations) db.close();
                    }
                }

                // Imported endpoints must never inherit the credential from the
                // current tab. The user must explicitly re-enter the API key.
                if (typeof onImportSessionReset === 'function') {
                    onImportSessionReset();
                } else {
                    disableEnvFallbackForTab();
                }

                for (const [key, value] of Object.entries(localStorageData)) {
                    localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
                    count++;
                }

                resolve(count);
            } catch (err) {
                reject(err);
            }
        };
        reader.onerror = () => reject(reader.error);
        reader.readAsText(file);
    });
}
