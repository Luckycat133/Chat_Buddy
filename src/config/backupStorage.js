import { isBrowserIndexedDBAvailable, mainStoreSchema, imageStoreSchema, agentStoreSchema, memoryStoreSchema } from '../services/storage/indexedDB.js';
import { DOCUMENT_MIGRATION_KEY, DOCUMENTS_KEY, DOCUMENT_INDEX_KEY, notifyDocumentsChanged } from '../services/storage/documentAuthority.js';
import { GLOBAL_BACKGROUND_KEY, CHAT_BACKGROUNDS_KEY, LEGACY_GLOBAL_BACKGROUND_KEY, LEGACY_CHAT_BACKGROUNDS_KEY, notifyBackgroundsChanged } from '../services/storage/backgroundAuthority.js';
import { LOCAL_CUSTOM_PERSONAS_KEY, notifyAgentsChanged } from '../core/agents/agentAuthority.js';
import { isLocalTaskAgentRecord, sameAgentRecord } from '../core/agents/agentRecords.js';
import { INITIAL_PERSONAS, getTaskSpecialists, getCustomPersonas } from '../data/personas.js';
import { notifyMemoryChanged } from '../core/memory/memoryAuthority.js';
import { isMemoryConsentKey, rotateAllMemoryConsents, rotateMemoryConsent } from '../core/memory/memoryConsent.js';
import { clearBackupStore, createRollbackBudget, openBackupStore, readBackupStore, replaceBackupStore, rollbackBackupStore, replaceBackupRecord, rollbackBackupRecord, withLocalBackupOperation } from './localBackupStore.js';
import { importPortablePreferences } from './portablePreferences';
import { BOOKMARKS_KEY, LEGACY_BOOKMARKS_KEY, notifyBookmarksChanged } from '../features/chat/services/bookmarkAuthority.js';
import { INDEXED_DB_SCHEMAS } from './indexedDbSchemas.js';
import { invalidateLocalSpeech } from '../services/speechAuthority.js';
import { PROFILE_KEY, notifyProfileChanged } from '../services/storage/profileAuthority.js';
import { FRIEND_DATA_KEY, notifyFriendDataChanged } from '../services/storage/friendDataAuthority.js';
import { STICKER_KEY, notifyStickerChanged } from '../services/storage/stickerAuthority.js';
import { PREFERENCE_KEYS, notifyPreferencesChanged } from './preferenceAuthority.js';
import { SOCIAL_KEY, notifySocialChanged } from '../services/storage/socialAuthority.js';
import {CHAT_ARCHIVE_KEYS,CHAT_MIGRATION_RECEIPT,notifyLocalChatArchiveChanged} from '../core/chat/localChatArchiveAuthority.js';
import {MOMENTS_KEY,notifyMomentsChanged,withoutLegacyMomentCredential} from '../features/moments/services/localMomentsStore.js';
import {EDUCATION_KEYS,LEARNER_PROFILE_KEY,LEARNER_PORTABLE_KEY,notifyEducationChanged} from '../services/storage/educationAuthority.js';

const LOCAL_STORAGE_PREFIX = 'chat-buddy';
const ENV_OVERRIDE_STORAGE_SLOT = `${LOCAL_STORAGE_PREFIX}:session-api-key`;
const ENV_FALLBACK_DISABLED_FLAG = ['__CHAT_BUDDY_BLOCK_ENV', 'API', 'KEY__'].join('_');

export const BACKUP_CONSTANTS = Object.freeze({
    currentVersion: 2,
    maxSizeBytes: 50 * 1024 * 1024,
    maxRecordsPerStore: 100000,
    maxRollbackBytes: 100 * 1024 * 1024,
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

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAppStorageKey(key) {
    return typeof key === 'string' && (key.startsWith('chat-buddy:') || key.startsWith('chat-buddy-'));
}
function isAllowedStorageKey(key) {
    return isAppStorageKey(key) && key.length <= BACKUP_CONSTANTS.maxKeyLength;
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
    if(key===MOMENTS_KEY)return withoutLegacyMomentCredential(parsed);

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
        // One precisely known historical bookmark alias is readable. The
        // canonical key, even an empty shelf, takes precedence when both exist.
        if (key === LEGACY_BOOKMARKS_KEY && Object.hasOwn(rawLocalStorage, BOOKMARKS_KEY)) continue;
        if (key === LEARNER_PROFILE_KEY && Object.hasOwn(rawLocalStorage, LEARNER_PORTABLE_KEY)) continue;
        const destination = key === LEGACY_BOOKMARKS_KEY ? BOOKMARKS_KEY :
            key === LEARNER_PROFILE_KEY ? LEARNER_PORTABLE_KEY : key;
        if (!isAllowedStorageKey(destination)) throw new Error(`invalid_backup_key:${key}`);
        // A portable archive never grants this browser consent to remember.
        if (isMemoryConsentKey(destination)) continue;
        localStorageData[destination] = sanitizeBackupValue(destination, value);
    }

    const indexedDBData = isV2 && Object.hasOwn(data, 'indexedDB') ? data.indexedDB : {};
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
        if (!isAppStorageKey(key) || isMemoryConsentKey(key)) continue;
        const raw = localStorage.getItem(key);
        if(raw!==null){const parsed=parseBackupValue(raw);backup[key]=key===MOMENTS_KEY?withoutLegacyMomentCredential(parsed):parsed;}
    }
    // Older builds stored a bookmark shelf outside the normal app prefix.
    // Export that effective fallback under its existing canonical key, but
    // never replace/shadow the historical bytes just to create an archive.
    if (!Object.hasOwn(backup, BOOKMARKS_KEY)) {
        const raw = localStorage.getItem(LEGACY_BOOKMARKS_KEY);
        if (raw !== null) backup[BOOKMARKS_KEY] = parseBackupValue(raw);
    }
    // The live learner tool key predates the prefix. Keep the existing
    // v2 localStorage map and validator-compatible portable namespace.
    // The historical real key, including an explicitly empty record, wins
    // over a copy previously imported by an older reader.
    const learner = localStorage.getItem(LEARNER_PROFILE_KEY);
    if (learner !== null) backup[LEARNER_PORTABLE_KEY] = parseBackupValue(learner);
    return backup;
}

// These two real consumers use useLocalStorage, which expects JSON even for
// strings. Keep the Web v1/v2 wire representation and all older raw keys as
// before (including the documented legacy chat-buddy:language key).
function serializeLocalValue(key, value) {
    if (key === 'chat-buddy-lang' || key === 'chat-buddy-ai-lang') return JSON.stringify(value);
    return typeof value === 'string' ? value : JSON.stringify(value);
}

function resetImportSession(reset) {
    if (typeof reset === 'function') reset();
    else disableEnvFallbackForTab();
}

export function clearAllAppData(onClearSession) {
    let started = false;
    return withLocalBackupOperation(async () => {
        started = true;
        invalidateLocalSpeech();
        // Clearing is deliberately best-effort. Unlike restore, never undo a
        // successful deletion when an independently owned store is inaccessible.
        let incomplete = false, legacyDocumentRemovalFailed = false, legacyBookmarkRemovalFailed = false, legacyChatRemovalFailed=false, learnerAliasRemovalFailed=false;
        const failedLegacyBackgrounds = new Set();
        try { resetImportSession(onClearSession); } catch { incomplete = true; }
        try { rotateAllMemoryConsents({ disable: true }); } catch { incomplete = true; }
        const keysToRemove = new Set([...CHAT_ARCHIVE_KEYS,CHAT_MIGRATION_RECEIPT, ...EDUCATION_KEYS, ...PREFERENCE_KEYS, SOCIAL_KEY, MOMENTS_KEY, STICKER_KEY, DOCUMENT_MIGRATION_KEY, LEGACY_GLOBAL_BACKGROUND_KEY, LEGACY_CHAT_BACKGROUNDS_KEY, LEGACY_BOOKMARKS_KEY, BOOKMARKS_KEY]);
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (isAppStorageKey(key)) keysToRemove.add(key);
            }
        } catch { incomplete = true; }
        for (const key of keysToRemove) {
            try { localStorage.removeItem(key); } catch {
                incomplete = true;
                if (key === DOCUMENTS_KEY || key === DOCUMENT_INDEX_KEY) legacyDocumentRemovalFailed = true;
                if (key === LEGACY_BOOKMARKS_KEY) legacyBookmarkRemovalFailed = true;
                if(CHAT_ARCHIVE_KEYS.includes(key))legacyChatRemovalFailed=true;
                if(key===LEARNER_PORTABLE_KEY)learnerAliasRemovalFailed=true;
                if (key === LEGACY_GLOBAL_BACKGROUND_KEY || key === LEGACY_CHAT_BACKGROUNDS_KEY) failedLegacyBackgrounds.add(key);
            }
        }
        // The clear remains incomplete if an old key could not be removed.
        // Suppress that specific fallback rather than re-migrating its image
        // into a just-cleared browser store. No unrelated keys are touched.
        for (const key of failedLegacyBackgrounds) {
            try {
                if (key === LEGACY_GLOBAL_BACKGROUND_KEY) localStorage.setItem(GLOBAL_BACKGROUND_KEY, 'null');
                else localStorage.setItem(CHAT_BACKGROUNDS_KEY, '{}');
            } catch { incomplete = true; }
        }
        if (learnerAliasRemovalFailed) {
            // If the effective real learner key was removed but an older
            // imported alias could not be, suppress only that fallback.
            // Keep reporting incomplete clear and preserve unrelated keys.
            try {
                if (localStorage.getItem(LEARNER_PROFILE_KEY) === null) localStorage.setItem(LEARNER_PROFILE_KEY, '{}');
            } catch { incomplete = true; }
        }
        if (legacyBookmarkRemovalFailed) {
            // A denied legacy removal is reported as incomplete, but cannot
            // resurrect bookmarks via the just-cleared canonical fallback.
            try { localStorage.setItem(BOOKMARKS_KEY, '[]'); } catch { incomplete = true; }
        }
        try {
            if (isBrowserIndexedDBAvailable()) {
                const results = await Promise.allSettled(INDEXED_DB_SCHEMAS.map(clearBackupStore));
                if (results.some(({ status }) => status === 'rejected')) incomplete = true;
                const main = INDEXED_DB_SCHEMAS.findIndex(schema => schema.dbName === mainStoreSchema.dbName);
                if(legacyChatRemovalFailed&&results[main]?.status==='fulfilled'){
                    // Incomplete clear must not seed the primary from a
                    // denied legacy removal on the next startup.
                    try{localStorage.setItem(CHAT_MIGRATION_RECEIPT,'1');}catch{incomplete=true;}
                }
                if (legacyDocumentRemovalFailed && results[main]?.status === 'fulfilled') {
                    // The main store was actually cleared. A failed removal
                    // of a legacy local key must not resurrect deleted docs.
                    try { localStorage.setItem(DOCUMENT_MIGRATION_KEY, '1'); } catch { incomplete = true; }
                }
            } else { incomplete = true; }
        } catch { incomplete = true; }
        if (incomplete) throw new Error('clear_app_data_incomplete');
    }).finally(() => { if (started) { notifyDocumentsChanged(); notifyBackgroundsChanged(); notifyAgentsChanged(); notifyMemoryChanged(null, { invalidated: true }); notifyBookmarksChanged(); notifyProfileChanged(true); notifyFriendDataChanged(true); notifyStickerChanged(true); notifyPreferencesChanged(true); notifySocialChanged(true); notifyMomentsChanged(true); notifyLocalChatArchiveChanged(); notifyEducationChanged(true); } });
}

async function buildBackup({ requireComplete }) {
    const indexedDBData = {};
    const available = isBrowserIndexedDBAvailable();
    if (requireComplete && !available) throw new Error('indexeddb_unavailable');
    if (available) {
        const results = await Promise.allSettled(INDEXED_DB_SCHEMAS.map(readBackupStore));
        // Wait for every opened connection to close, even when another fails.
        for (const [index, result] of results.entries()) {
            const schema = INDEXED_DB_SCHEMAS[index];
            if (result.status === 'fulfilled') {
                indexedDBData[schema.dbName] = { [schema.storeName]: result.value };
            } else if (requireComplete) { throw result.reason; }
            else {
                // An unavailable store is not an empty store. A partial read
                // must omit it, otherwise a later restore would erase it.
                console.warn('[apiConfig] IndexedDB export failed:', schema.dbName, result.reason?.message);
            }
        }
    }
    return {
        _meta: {
            app: 'Chat Buddy', exportedAt: new Date().toISOString(), version: CURRENT_BACKUP_VERSION,
            includesIndexedDB: Object.keys(indexedDBData).length > 0,
        },
        localStorage: getLocalStorageBackupData(), indexedDB: indexedDBData,
    };
}

/** Export a Web v2 document. User-facing downloads require every store. */
export function buildWebV2Backup({ requireComplete = false } = {}) {
    return withLocalBackupOperation(() => buildBackup({ requireComplete }));
}

export function exportAllData() {
    return withLocalBackupOperation(async () => {
        const data = await buildBackup({ requireComplete: true });
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `chat-buddy-backup-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        try { a.click(); } finally { a.remove(); URL.revokeObjectURL(url); }
        return data;
    });
}

function readImportFile(file) {
    if (!file || file.size > MAX_BACKUP_SIZE_BYTES) return Promise.reject(new Error('backup_too_large'));
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error('backup_read_failed'));
        reader.onabort = () => reject(new Error('backup_read_aborted'));
        reader.readAsText(file);
    });
}

class BackupRollbackIncomplete extends Error {
    constructor(cause, failures) {
        super('backup_rollback_incomplete', { cause });
        this.failures = failures;
    }
}

/** A changed/replaced local assistant is not the same consent holder.
 * Identical rows keep an explicit device decision; restored new identities
 * do not inherit one. Built-ins never become custom through a collision. */
function revokeReplacedPersonaConsent(previous, next, reserved, valid) {
    const map = rows => new Map((Array.isArray(rows) ? rows : []).filter(row => valid(row) && !reserved.has(row.id)).map(row => [row.id, row]));
    const before = map(previous), after = map(next);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        if (!sameAgentRecord(before.get(id), after.get(id))) rotateMemoryConsent(id, { disable: true });
    }
}

async function restoreBackup(localStorageData, indexedDBData, onImportSessionReset) {
    const storePlans = INDEXED_DB_SCHEMAS.flatMap(schema => {
        const records = indexedDBData?.[schema.dbName]?.[schema.storeName];
        return Array.isArray(records) ? [{ schema, records }] : [];
    });
    // Presence matters even for an explicitly empty store.
    if (storePlans.length && !isBrowserIndexedDBAvailable()) throw new Error('indexeddb_unavailable');
    const localWrites = Object.entries(localStorageData).map(([key, value]) => [
        key === LEARNER_PORTABLE_KEY ? LEARNER_PROFILE_KEY : key, serializeLocalValue(key, value)
    ]);
    const importedLocalCount = localWrites.length;
    // An explicit learner restore patches its actual old reader key; an
    // older-build fallback copy must not later replace that chosen record.
    // This is part of the same compensated local write sequence.
    if (Object.hasOwn(localStorageData, LEARNER_PORTABLE_KEY)) localWrites.push([LEARNER_PORTABLE_KEY, null]);
    const explicitMain=storePlans.some(plan=>plan.schema.dbName===mainStoreSchema.dbName);
    const legacyChatKey=CHAT_ARCHIVE_KEYS.find(key=>Object.hasOwn(localStorageData,key));
    let chatPatch=null;
    if(explicitMain){
        // An explicit empty or partial main store is authoritative. Keep
        // unlisted local mirror bytes for recovery, but do not migrate them.
        localWrites.push([CHAT_MIGRATION_RECEIPT,'1']);
    }else if(legacyChatKey){
        const value=localStorageData[legacyChatKey];
        if(!Array.isArray(value))throw new Error('invalid_backup_chat_archive');
        // Canonical beats the historical alias when both are explicitly
        // supplied; an alias-only v1 still replaces the effective mirror.
        if(legacyChatKey!==CHAT_ARCHIVE_KEYS[0])localWrites.push([CHAT_ARCHIVE_KEYS[0],serializeLocalValue(CHAT_ARCHIVE_KEYS[0],value)]);
        const primary=isBrowserIndexedDBAvailable();
        if(primary)chatPatch={schema:mainStoreSchema,record:{key:CHAT_ARCHIVE_KEYS[0],value,updatedAt:Date.now()}};
        localWrites.push([CHAT_MIGRATION_RECEIPT,primary?'1':null]);
    }
    // An explicitly replaced main store is authoritative even when empty.
    // Preserve any unlisted raw legacy bytes, but do not re-migrate them over
    // that restored state after reload. A legacy-only import can still use
    // the normal first-migration path when both document rows are absent.
    // Only an explicit document import can reopen it; an index-only patch
    // cannot authorize old preserved document bytes after a clear.
    if (storePlans.some(plan => plan.schema.dbName === mainStoreSchema.dbName)) localWrites.push([DOCUMENT_MIGRATION_KEY, '1']);
    else if (Object.hasOwn(localStorageData, DOCUMENTS_KEY)) {
        localWrites.push([DOCUMENT_MIGRATION_KEY, null]);
    }
    const destinations = [];
    const committed = [];
    const applied = [];
    const budget = createRollbackBudget(BACKUP_CONSTANTS.maxRollbackBytes, MAX_BACKUP_RECORDS_PER_STORE);
    try {
        // Resolve every destination before the first destructive action.
        for (const plan of storePlans) destinations.push({ ...plan, db: await openBackupStore(plan.schema) });
        if(chatPatch)destinations.push({...chatPatch,db:await openBackupStore(chatPatch.schema)});
        if (storePlans.some(plan => plan.schema.dbName === memoryStoreSchema.dbName)) rotateAllMemoryConsents();
        const builtinIds = new Set([...INITIAL_PERSONAS, ...getTaskSpecialists()].map(persona => persona.id));
        if (Object.hasOwn(localStorageData, LOCAL_CUSTOM_PERSONAS_KEY)) {
            revokeReplacedPersonaConsent(getCustomPersonas(), localStorageData[LOCAL_CUSTOM_PERSONAS_KEY], builtinIds,
                row => row && typeof row.id === 'string' && Boolean(row.id));
        }
        for (const destination of destinations) {
            const previous = destination.record?await replaceBackupRecord(destination.db,destination.schema,destination.record,budget):await replaceBackupStore(destination.db, destination.schema, destination.records, budget);
            committed.push({ ...destination, previous });
            if (destination.schema.dbName === agentStoreSchema.dbName) {
                const reserved = new Set([...builtinIds, ...getCustomPersonas().filter(Boolean).map(persona => persona.id)]);
                revokeReplacedPersonaConsent(previous, destination.records, reserved, isLocalTaskAgentRecord);
            }
        }
        // Imported endpoints must never inherit the current tab's key. Keep
        // this fail-safe reset ahead of local writes even if those writes fail.
        resetImportSession(onImportSessionReset);
        for (const [key, value] of localWrites) {
            const previous = localStorage.getItem(key);
            if (previous === value) continue;
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
            applied.push({ key, previous, value });
        }
        return importedLocalCount + storePlans.reduce((sum, { records }) => sum + records.length, 0);
    } catch (error) {
        const failures = [];
        // Successful writes are compensated in reverse order; keep trying
        // independent stores if one compensation fails. Never overwrite a
        // concurrent change from another tab or active app writer.
        for (const { key, previous, value } of applied.reverse()) {
            try {
                if (localStorage.getItem(key) !== value) throw new Error('backup_rollback_conflict', { cause: error });
                if (previous === null) localStorage.removeItem(key);
                else localStorage.setItem(key, previous);
            } catch (failure) { failures.push({ key, failure }); }
        }
        for (const { db, schema, records, record, previous } of committed.reverse()) {
            try { if(record)await rollbackBackupRecord(db,schema,previous,record);else await rollbackBackupStore(db, schema, previous, records); }
            catch (failure) { failures.push({ database: schema.dbName, failure }); }
        }
        if (failures.length) throw new BackupRollbackIncomplete(error, failures);
        throw error;
    } finally {
        for (const { db } of destinations) db.close();
    }
}

/** Import v1/v2 or portable preferences through the existing Settings entry. */
export function importData(file, onImportSessionReset) {
    let touchesDocuments = false, touchesBackgrounds = false, touchesAgents = false, touchesMemories = false, touchesBookmarks = false, touchesProfile = false, touchesFriendData = false, touchesStickers = false, touchesPreferences = false, touchesSocial = false, touchesMoments = false, touchesChats = false, touchesEducation = false;
    return withLocalBackupOperation(async () => {
        const data = JSON.parse(await readImportFile(file));
        if (data?.format === 'chat-buddy.preferences') { touchesPreferences = true; return importPortablePreferences(data); }
        const { localStorageData, indexedDBData } = validateBackupPayload(data);
        touchesEducation=EDUCATION_KEYS.some(key=>Object.hasOwn(localStorageData,key));
        touchesChats=CHAT_ARCHIVE_KEYS.some(key=>Object.hasOwn(localStorageData,key))||Array.isArray(indexedDBData?.[mainStoreSchema.dbName]?.[mainStoreSchema.storeName]);
        touchesDocuments = Array.isArray(indexedDBData?.[mainStoreSchema.dbName]?.[mainStoreSchema.storeName]) ||
            Object.hasOwn(localStorageData, DOCUMENTS_KEY) || Object.hasOwn(localStorageData, DOCUMENT_INDEX_KEY);
        touchesBackgrounds = Array.isArray(indexedDBData?.[imageStoreSchema.dbName]?.[imageStoreSchema.storeName]) ||
            Object.hasOwn(localStorageData, GLOBAL_BACKGROUND_KEY) || Object.hasOwn(localStorageData, CHAT_BACKGROUNDS_KEY);
        touchesAgents = Array.isArray(indexedDBData?.[agentStoreSchema.dbName]?.[agentStoreSchema.storeName]) ||
            Object.hasOwn(localStorageData, LOCAL_CUSTOM_PERSONAS_KEY);
        touchesMemories = Array.isArray(indexedDBData?.[memoryStoreSchema.dbName]?.[memoryStoreSchema.storeName]);
        touchesBookmarks = Object.hasOwn(localStorageData, BOOKMARKS_KEY);
        touchesProfile = Object.hasOwn(localStorageData, PROFILE_KEY);
        touchesFriendData = Object.hasOwn(localStorageData, FRIEND_DATA_KEY);
        touchesStickers = Object.hasOwn(localStorageData, STICKER_KEY);
        touchesPreferences = PREFERENCE_KEYS.some(key=>Object.hasOwn(localStorageData,key));
        // A full restore may replace a gift notice’s target chat even if the
        // export omitted the social ledger. Invalidate intents, never clear
        // or invent the omitted key.
        touchesSocial = true; touchesMoments = true;
        invalidateLocalSpeech();
        return restoreBackup(localStorageData, stripDangerousKeys(indexedDBData), onImportSessionReset);
    }).finally(() => { if (touchesDocuments) notifyDocumentsChanged(); if (touchesBackgrounds) notifyBackgroundsChanged(); if (touchesAgents) notifyAgentsChanged(); if (touchesMemories) notifyMemoryChanged(null, { invalidated: true }); if (touchesBookmarks) notifyBookmarksChanged(); if (touchesProfile) notifyProfileChanged(true); if (touchesFriendData) notifyFriendDataChanged(true); if (touchesStickers) notifyStickerChanged(true); if (touchesPreferences) notifyPreferencesChanged(true); if (touchesSocial) notifySocialChanged(true); if(touchesMoments)notifyMomentsChanged(true); if(touchesChats)notifyLocalChatArchiveChanged(); if(touchesEducation)notifyEducationChanged(true); });
}
