import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import llmsFull from '../../llms-full.txt?raw';
import { LOCAL_SPEECH_INVALIDATED_EVENT } from '../services/speechAuthority';
import {
    BACKUP_CONSTANTS,
    DEFAULT_CONFIG,
    INDEXED_DB_SCHEMAS,
    PROVIDER_DEFAULTS,
    buildWebV2Backup,
    clearConfig,
    clearAllAppData,
    exportAllData,
    getConfig,
    getProfiles,
    importData,
    isConfigured,
    loadProfile,
    deleteProfile,
    saveConfig,
    saveProfile,
    validateConfig,
    validateConfigInput,
} from './apiConfig';

function createMemoryIndexedDB() {
    const databases = new Map();

    const ensureDb = (name, version, ensureSchema) => {
        let entry = databases.get(name);
        if (!entry) {
            entry = { version, stores: new Map(), indexes: new Map() };
            databases.set(name, entry);
        }
        if (ensureSchema) {
            const dbShim = {
                objectStoreNames: { contains: (s) => entry.stores.has(s) },
                createObjectStore: (s, opts) => {
                    const storeMap = new Map();
                    entry.stores.set(s, { keyPath: opts?.keyPath || 'id', records: storeMap });
                    return {
                        createIndex: (idxName, keyPath) => {
                            entry.indexes.set(`${s}:${idxName}`, keyPath);
                        },
                    };
                },
            };
            ensureSchema(dbShim);
        }
        return entry;
    };

    return {
        open(name, version) {
            const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
            queueMicrotask(() => {
                const entry = ensureDb(name, version, (dbShim) => {
                    if (name === 'chat-buddy-main') dbShim.createObjectStore('kv', { keyPath: 'key' });
                    if (name === 'chat-buddy-images') dbShim.createObjectStore('images', { keyPath: 'id' });
                    if (name === 'chat-buddy-memories') dbShim.createObjectStore('memories', { keyPath: 'id' });
                    if (name === 'chat-buddy-agents') dbShim.createObjectStore('custom-agents', { keyPath: 'id' });
                    if (name === 'chat-buddy-trivia') dbShim.createObjectStore('quiz_history', { keyPath: 'id' });
                });
                const db = {
                    name,
                    version,
                    objectStoreNames: { contains: (s) => entry.stores.has(s) },
                    close() {},
                    transaction(storeName) {
                        const storeObj = entry.stores.get(storeName);
                        const staged = new Map(storeObj?.records ?? []);
                        let pending = 0, finished = false;
                        const scheduleCompletion = () => queueMicrotask(() => {
                            if (finished || pending) return;
                            finished = true;
                            if (storeObj) storeObj.records = staged;
                            tx.oncomplete?.({ target: tx });
                        });
                        const tx = {
                            error: null, oncomplete: null, onabort: null, onerror: null,
                            abort() {
                                finished = true;
                                queueMicrotask(() => tx.onabort?.({ target: tx }));
                            },
                            objectStore() {
                                return {
                                    clear() { staged.clear(); },
                                    put(record) { staged.set(record[storeObj.keyPath], structuredClone(record)); },
                                    getAll() {
                                        const request = { result: null, onsuccess: null, onerror: null };
                                        pending++;
                                        queueMicrotask(() => {
                                            if (finished) return;
                                            request.result = Array.from(staged.values());
                                            request.onsuccess?.({ target: request });
                                            pending--;
                                            scheduleCompletion();
                                        });
                                        return request;
                                    },
                                    openCursor() {
                                        const request = { result: null, onsuccess: null, onerror: null };
                                        const records = Array.from(staged.values());
                                        let index = 0;
                                        pending++;
                                        const next = () => queueMicrotask(() => {
                                            if (finished) return;
                                            request.result = index < records.length ? { value: records[index++], continue: next } : null;
                                            request.onsuccess?.({ target: request });
                                            if (!request.result) { pending--; scheduleCompletion(); }
                                        });
                                        next();
                                        return request;
                                    },
                                };
                            },
                        };
                        scheduleCompletion();
                        return tx;
                    },
                };
                req.result = db;
                req.onsuccess?.({ target: req });
            });
            return req;
        },
    };
}

describe('apiConfig', () => {
    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        clearConfig();
        vi.stubEnv('VITE_AI_API_URL', '');
        vi.stubEnv('VITE_AI_API_KEY', '');
        vi.stubEnv('VITE_AI_MODEL', '');
    });

    afterEach(() => {
        clearConfig();
        localStorage.clear();
        sessionStorage.clear();
        vi.unstubAllEnvs();
    });

    it('test_when_using_default_chat_config_should_not_retry_provider_requests_automatically', () => {
        expect(getConfig().maxRetries).toBe(0);
    });

    it('test_when_save_config_contains_api_key_should_store_key_in_session_only', () => {
        // When
        saveConfig({
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-session-only',
            model: 'gpt-4o',
            temperature: 0.5,
        });

        // Then
        expect(getConfig()).toMatchObject({
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-session-only',
            model: 'gpt-4o',
            temperature: 0.5,
        });

        const persistedConfig = JSON.parse(localStorage.getItem('chat-buddy:api-config'));
        expect(persistedConfig).toEqual({
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o',
            temperature: 0.5,
        });
        expect(persistedConfig).not.toHaveProperty('apiKey');
        expect(sessionStorage.length).toBe(1);
        expect(sessionStorage.getItem(sessionStorage.key(0))).toBe('sk-session-only');
    });

    it('test_when_save_config_contains_unknown_secret_fields_should_drop_them', () => {
        saveConfig({
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o',
            apiKey: 'sk-session-only',
            authorization: 'Bearer should-not-persist',
            accessToken: 'should-not-persist',
        });

        const persistedConfig = JSON.parse(localStorage.getItem('chat-buddy:api-config'));
        expect(persistedConfig).toEqual({
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o',
        });
    });

    it('test_when_legacy_persisted_config_contains_api_key_should_migrate_key_to_session_storage', () => {
        // Given
        localStorage.setItem('chat-buddy:api-config', JSON.stringify({
            baseUrl: 'https://legacy.example.com/v1',
            apiKey: 'sk-legacy',
            model: 'legacy-model',
        }));

        // When
        const config = getConfig();

        // Then
        expect(config).toMatchObject({
            baseUrl: 'https://legacy.example.com/v1',
            apiKey: 'sk-legacy',
            model: 'legacy-model',
        });

        const persistedConfig = JSON.parse(localStorage.getItem('chat-buddy:api-config'));
        expect(persistedConfig).toEqual({
            baseUrl: 'https://legacy.example.com/v1',
            model: 'legacy-model',
        });
        expect(sessionStorage.length).toBe(1);
        expect(sessionStorage.getItem(sessionStorage.key(0))).toBe('sk-legacy');
    });

    it('test_when_profiles_include_api_key_should_strip_it_from_returned_and_persisted_data', () => {
        // Given
        localStorage.setItem('chat-buddy:api-profiles', JSON.stringify([
            {
                name: 'Legacy Profile',
                updatedAt: 1,
                config: {
                    baseUrl: 'https://api.example.com/v1',
                    apiKey: 'sk-profile',
                    model: 'gpt-4o',
                }
            }
        ]));

        // When
        const profiles = getProfiles();

        // Then
        expect(profiles).toHaveLength(1);
        expect(profiles[0].config).toEqual({
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o',
        });

        const persistedProfiles = JSON.parse(localStorage.getItem('chat-buddy:api-profiles'));
        expect(persistedProfiles[0].config).toEqual({
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o',
        });
    });

    it('test_when_save_profile_called_should_exclude_api_key_from_persisted_profile', () => {
        // When
        const profiles = saveProfile('OpenAI', {
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-profile',
            model: 'gpt-4o',
            temperature: 0.7,
        });

        // Then
        expect(profiles[0].config).toEqual({
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o',
            temperature: 0.7,
        });
        expect(profiles[0].config).not.toHaveProperty('apiKey');
    });

    it('test_when_get_config_reads_clean_persisted_config_should_not_rewrite_local_storage', () => {
        localStorage.setItem('chat-buddy:api-config', JSON.stringify({
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o',
            temperature: 0.4,
        }));
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

        const config = getConfig();

        expect(config).toMatchObject({
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o',
            temperature: 0.4,
        });
        expect(setItemSpy).not.toHaveBeenCalled();
        setItemSpy.mockRestore();
    });

    it('test_when_legacy_config_has_api_key_should_strip_and_rewrite_once', () => {
        localStorage.setItem('chat-buddy:api-config', JSON.stringify({
            baseUrl: 'https://legacy.example.com/v1',
            apiKey: 'sk-legacy-once',
            model: 'gpt-4o',
        }));
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

        getConfig();
        expect(setItemSpy).toHaveBeenCalledTimes(1);
        expect(JSON.parse(localStorage.getItem('chat-buddy:api-config'))).not.toHaveProperty('apiKey');

        setItemSpy.mockClear();
        getConfig();
        expect(setItemSpy).not.toHaveBeenCalled();
        setItemSpy.mockRestore();
    });

    it('test_when_schemas_and_backup_helpers_exported_should_match_expected_contracts', async () => {
        expect(Array.isArray(INDEXED_DB_SCHEMAS)).toBe(true);
        expect(INDEXED_DB_SCHEMAS.map((s) => s.dbName)).toContain('chat-buddy-main');
        expect(typeof buildWebV2Backup).toBe('function');
        expect(typeof exportAllData).toBe('function');

        const prevIdb = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true });
        const backup = await buildWebV2Backup();
        expect(backup._meta.version).toBe(BACKUP_CONSTANTS.currentVersion);
        expect(backup._meta.app).toBe('Chat Buddy');
        Object.defineProperty(window, 'indexedDB', { value: prevIdb, configurable: true });
    });

    it('test_when_clear_all_data_should_remove_session_api_key', async () => {
        // Given
        saveConfig({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret', model: 'model' });
        localStorage.setItem('chat-buddy:language', 'en');
        localStorage.setItem('chat-buddy-chats', JSON.stringify([{ id: '1' }]));
        const prevIdb = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: createMemoryIndexedDB(), configurable: true });

        try {
            // When
            await clearAllAppData();

            // Then
            expect(sessionStorage.getItem('chat-buddy:session-api-key')).not.toBe('sk-secret');
            expect(getConfig().apiKey).toBe('');
            expect(localStorage.getItem('chat-buddy:language')).toBeNull();
            expect(localStorage.getItem('chat-buddy-chats')).toBeNull();
        } finally {
            Object.defineProperty(window, 'indexedDB', { value: prevIdb, configurable: true });
        }
    });

    it('R26 explicit app clear also removes only the known unprefixed historical background keys', async () => {
        localStorage.setItem('background:global-theme', JSON.stringify({ type: 'custom', value: 'data:image/png;base64,T0xE' }));
        localStorage.setItem('background:chat-backgrounds', JSON.stringify({ old: { type: 'custom', value: 'img-old' } }));
        localStorage.setItem('background:unrelated-app', 'keep');
        const prevIdb = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: createMemoryIndexedDB(), configurable: true });
        try {
            await clearAllAppData();
            expect(localStorage.getItem('background:global-theme')).toBeNull();
            expect(localStorage.getItem('background:chat-backgrounds')).toBeNull();
            expect(localStorage.getItem('background:unrelated-app')).toBe('keep');
        } finally { Object.defineProperty(window, 'indexedDB', { value: prevIdb, configurable: true }); }
    });

    it('R26 a denied removal leaves the legacy background bytes but suppresses their fallback after clear', async () => {
        const legacy = 'background:global-theme', canonical = 'chat-buddy:background:global-theme';
        const raw = JSON.stringify({ type: 'custom', value: 'data:image/png;base64,T0xE' });
        localStorage.setItem(legacy, raw);
        localStorage.setItem(canonical, raw);
        const originalRemove = localStorage.removeItem.bind(localStorage);
        const failure = vi.spyOn(localStorage, 'removeItem').mockImplementation(key => {
            if (key === legacy) throw new Error('denied');
            return originalRemove(key);
        });
        const prevIdb = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: createMemoryIndexedDB(), configurable: true });
        try {
            await expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete');
            expect(localStorage.getItem(legacy)).toBe(raw);
            expect(localStorage.getItem(canonical)).toBe('null');
        } finally { failure.mockRestore(); Object.defineProperty(window, 'indexedDB', { value: prevIdb, configurable: true }); }
    });

    it('test_when_clear_all_data_without_indexeddb_should_still_wipe_session_and_local_storage_before_rejecting', async () => {
        // Given
        saveConfig({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret', model: 'model' });
        localStorage.setItem('chat-buddy:language', 'en');
        localStorage.setItem('chat-buddy-chats', JSON.stringify([{ id: '1' }]));
        const prevIdb = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true });

        try {
            // When / Then
            await expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete');
            expect(sessionStorage.getItem('chat-buddy:session-api-key')).not.toBe('sk-secret');
            expect(getConfig().apiKey).toBe('');
            expect(localStorage.getItem('chat-buddy:language')).toBeNull();
            expect(localStorage.getItem('chat-buddy-chats')).toBeNull();
        } finally {
            Object.defineProperty(window, 'indexedDB', { value: prevIdb, configurable: true });
        }
    });

    it('test_when_import_has_non_empty_indexeddb_without_indexeddb_should_reject_without_writes', async () => {
        const file = new File([JSON.stringify({
            _meta: { app: 'Chat Buddy', version: 2 },
            localStorage: { 'chat-buddy:language': 'zh' },
            indexedDB: {
                'chat-buddy-main': {
                    kv: [{ key: 'chat-buddy-chats', value: [{ id: 'c1' }], updatedAt: 1 }],
                },
            },
        })], 'backup.json', { type: 'application/json' });

        await expect(importData(file)).rejects.toThrow('indexeddb_unavailable');
        expect(localStorage.getItem('chat-buddy:language')).toBeNull();
    });

    it('test_when_import_contains_prototype_keys_should_strip_them_from_local_storage', async () => {
        const raw = JSON.stringify({
            _meta: { app: 'Chat Buddy', version: 2 },
            localStorage: {
                'chat-buddy:language': JSON.stringify({
                    en: true,
                    ['__proto__']: { polluted: true },
                    constructor: { prototype: {} },
                }),
            },
            indexedDB: {},
        });
        const file = new File([raw], 'proto.json', { type: 'application/json' });

        await expect(importData(file)).resolves.toBe(1);
        const parsed = JSON.parse(localStorage.getItem('chat-buddy:language'));
        expect(parsed).toEqual({ en: true });
        expect(Object.prototype.polluted).toBeUndefined();
    });

    it('accepts the documented v2 backup example with database and store nesting', async () => {
        const example = llmsFull.match(/#### Export Backup Format[^\n]*\n```json\n([\s\S]*?)\n```/);
        expect(example).not.toBeNull();
        const backup = JSON.parse(example[1]);
        expect(backup.indexedDB['chat-buddy-main'].kv).toEqual([
            { key: 'chat-buddy-chats', value: [], updatedAt: expect.any(Number) },
            { key: 'chat-buddy-documents', value: [], updatedAt: expect.any(Number) },
            { key: 'chat-buddy-rag-index', value: [], updatedAt: expect.any(Number) },
        ]);
        const file = new File([JSON.stringify(backup)], 'documented-backup.json', { type: 'application/json' });

        const prevIdb = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: createMemoryIndexedDB(), configurable: true });
        try {
            const expectedIdbCount = backup.indexedDB['chat-buddy-main'].kv.length;
            const expectedTotal = Object.keys(backup.localStorage).length + expectedIdbCount;
            await expect(importData(file)).resolves.toBe(expectedTotal);
            expect(localStorage.getItem('chat-buddy:language')).toBe('en');
        } finally {
            Object.defineProperty(window, 'indexedDB', { value: prevIdb, configurable: true });
        }
    });

    it('a legacy index-only restore cannot reopen cleared document authority', async () => {
        const docsKey = 'chat-buddy-documents', indexKey = 'chat-buddy-rag-index';
        const receipt = '__chat_buddy_document_migration_v1';
        const original = [{ id: 'cleared-doc', name: 'old.txt', content: 'retained old text' }];
        localStorage.setItem(docsKey, JSON.stringify(original));
        localStorage.setItem(receipt, '1'); // an earlier explicit empty main-store restore
        const importedIndex = [{ documentId: 'cleared-doc', chunkIndex: 0, content: 'old index text' }];
        const archive = values => new File([JSON.stringify({ _meta: { app: 'Chat Buddy', version: 1 }, ...values })],
            'legacy.json', { type: 'application/json' });
        await expect(importData(archive({ [indexKey]: importedIndex }))).resolves.toBe(1);
        expect(localStorage.getItem(receipt)).toBe('1');
        expect(JSON.parse(localStorage.getItem(docsKey))).toEqual(original);
        expect(JSON.parse(localStorage.getItem(indexKey))).toEqual(importedIndex);
        const deliberate = [{ id: 'new-doc', name: 'new.txt', content: 'explicit replacement' }];
        await expect(importData(archive({ [docsKey]: deliberate }))).resolves.toBe(1);
        expect(localStorage.getItem(receipt)).toBeNull();
        expect(JSON.parse(localStorage.getItem(docsKey))).toEqual(deliberate);
    });

    it('test_when_import_contains_foreign_storage_key_should_reject_without_writes', async () => {
        // Given
        const file = new File([JSON.stringify({
            _meta: { app: 'Chat Buddy', version: 2 },
            localStorage: { 'unrelated-app-token': 'secret' },
            indexedDB: {},
        })], 'backup.json', { type: 'application/json' });

        // Then
        await expect(importData(file)).rejects.toThrow('invalid_backup_key');
        expect(localStorage.getItem('unrelated-app-token')).toBeNull();
    });

    it('test_when_import_version_is_unknown_should_reject', async () => {
        const file = new File([JSON.stringify({
            _meta: { app: 'Chat Buddy', version: 99 },
            localStorage: {},
            indexedDB: {},
        })], 'backup.json', { type: 'application/json' });

        await expect(importData(file)).rejects.toThrow('unsupported_backup_version');
    });

    it('test_when_import_changes_api_endpoint_should_strip_imported_and_session_keys', async () => {
        // Given
        saveConfig({ baseUrl: 'https://old.example.com/v1', apiKey: 'sk-current', model: 'old-model' });
        const file = new File([JSON.stringify({
            _meta: { app: 'Chat Buddy', version: 2 },
            localStorage: {
                'chat-buddy:api-config': {
                    baseUrl: 'https://new.example.com/v1',
                    apiKey: 'sk-imported',
                    model: 'new-model',
                },
            },
            indexedDB: {},
        })], 'backup.json', { type: 'application/json' });

        // When
        await importData(file);

        // Then
        expect(getConfig()).toMatchObject({
            baseUrl: 'https://new.example.com/v1',
            apiKey: '',
            model: 'new-model',
        });
        expect(sessionStorage.getItem('chat-buddy:session-api-key')).not.toBe('sk-current');
        expect(JSON.parse(localStorage.getItem('chat-buddy:api-config'))).not.toHaveProperty('apiKey');
    });

    it('test_when_import_changes_endpoint_should_not_reuse_build_time_api_key', async () => {
        // Given
        vi.stubEnv('VITE_AI_API_KEY', 'sk-build-time');
        const file = new File([JSON.stringify({
            _meta: { app: 'Chat Buddy', version: 2 },
            localStorage: {
                'chat-buddy:api-config': { baseUrl: 'https://new.example.com/v1', model: 'new-model' },
            },
            indexedDB: {},
        })], 'backup.json', { type: 'application/json' });

        // When
        await importData(file);

        // Then
        expect(getConfig().apiKey).toBe('');
    });

    it('test_when_import_uses_non_local_http_endpoint_should_reject', async () => {
        const file = new File([JSON.stringify({
            _meta: { app: 'Chat Buddy', version: 2 },
            localStorage: {
                'chat-buddy:api-config': { baseUrl: 'http://attacker.example/v1', model: 'model' },
            },
            indexedDB: {},
        })], 'backup.json', { type: 'application/json' });

        await expect(importData(file)).rejects.toThrow('invalid_backup_base_url');
    });

    it('exposes frozen provider defaults and backup constants', () => {
        expect(Object.isFrozen(PROVIDER_DEFAULTS)).toBe(true);
        expect(Object.isFrozen(DEFAULT_CONFIG)).toBe(true);
        expect(Object.isFrozen(BACKUP_CONSTANTS)).toBe(true);
        expect(BACKUP_CONSTANTS.currentVersion).toBe(2);
    });

    it('validates config inputs and rejects unsafe base URLs', () => {
        expect(validateConfigInput(null)).toEqual({ valid: false, error: 'missing_fields' });
        expect(validateConfigInput({ baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' })).toEqual({
            valid: false,
            error: 'missing_fields',
        });
        expect(validateConfigInput({
            baseUrl: 'http://remote.invalid/v1',
            apiKey: 'sk-test',
            model: 'gpt-4o',
        })).toEqual({ valid: false, error: 'invalid_backup_base_url' });
        expect(validateConfigInput({
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-test',
            model: 'gpt-4o',
        })).toEqual({ valid: true });
    });

    it('supports profile lifecycle and isConfigured checks', () => {
        expect(isConfigured()).toBe(false);
        saveProfile('Work', { baseUrl: 'https://work.example.com/v1', apiKey: 'sk-work', model: 'gpt-4o' });
        expect(getProfiles()).toHaveLength(1);
        loadProfile('Work');
        expect(getConfig()).toMatchObject({ baseUrl: 'https://work.example.com/v1', model: 'gpt-4o', apiKey: '' });
        expect(isConfigured()).toBe(false);
        saveConfig({ baseUrl: 'https://work.example.com/v1', apiKey: 'sk-work', model: 'gpt-4o' });
        expect(isConfigured()).toBe(true);
        deleteProfile('Work');
        expect(getProfiles()).toHaveLength(0);
    });

    it('returns missing_fields from validateConfig without calling network', async () => {
        const result = await validateConfig({ baseUrl: '', apiKey: '', model: '' });
        expect(result).toEqual({ valid: false, error: 'missing_fields' });
    });
});

describe('R29 legacy bookmark backup compatibility', () => {
    beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
    afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear(); });
    const legacy = 'message-bookmarks', canonical = 'chat-buddy:message-bookmarks';
    const saved = [{ chatId: 'chat', messageId: 'id', content: 'history' }];
    const raw = JSON.stringify(saved);
    it('explicit application clear removes the historical bookmark alias', async () => {
        localStorage.setItem(legacy, raw);
        localStorage.setItem(canonical, '[]');
        localStorage.setItem('other-app-bookmarks', 'keep');
        const prevIdb = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: createMemoryIndexedDB(), configurable: true });
        try {
            await clearAllAppData();
            expect(localStorage.getItem(legacy)).toBeNull();
            expect(localStorage.getItem(canonical)).toBeNull();
            expect(localStorage.getItem('other-app-bookmarks')).toBe('keep');
        } finally { Object.defineProperty(window, 'indexedDB', { value: prevIdb, configurable: true }); }
    });

    it('does not revive a denied legacy alias after a partial application clear', async () => {
        localStorage.setItem(legacy, raw);
        localStorage.setItem(canonical, raw);
        const remove = localStorage.removeItem.bind(localStorage);
        const failure = vi.spyOn(localStorage, 'removeItem').mockImplementation(key => {
            if (key === legacy) throw new Error('denied');
            return remove(key);
        });
        const prevIdb = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: createMemoryIndexedDB(), configurable: true });
        try {
            await expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete');
            expect(localStorage.getItem(legacy)).toBe(raw);
            expect(localStorage.getItem(canonical)).toBe('[]');
        } finally { failure.mockRestore(); Object.defineProperty(window, 'indexedDB', { value: prevIdb, configurable: true }); }
    });

    it('accepts an explicitly named historical bookmark alias as a canonical archive record', async () => {
        const file = new File([JSON.stringify({ _meta: { app: 'Chat Buddy', version: 1 }, [legacy]: saved })], 'legacy.json', { type: 'application/json' });
        await expect(importData(file)).resolves.toBe(1);
        expect(JSON.parse(localStorage.getItem(canonical))).toEqual(saved);
    });
});

describe('R30 local speech lifetime and backup', () => {
    it('invalidates transient speech before an admitted restore or clear, never when validation rejects', async () => {
        const old = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { value: createMemoryIndexedDB(), configurable: true });
        const observations = [];
        const key = 'chat-buddy:fixture-speech-owner';
        localStorage.setItem(key, 'old');
        const listener = () => observations.push(localStorage.getItem(key));
        window.addEventListener(LOCAL_SPEECH_INVALIDATED_EVENT, listener);
        try {
            const invalid = new File(['not JSON'], 'broken.json');
            await expect(importData(invalid)).rejects.toThrow();
            expect(observations).toEqual([]);
            const valid = new File([JSON.stringify({ _meta: { app: 'Chat Buddy', version: 1 }, [key]: 'new' })], 'valid.json');
            await expect(importData(valid)).resolves.toBe(1);
            expect(observations).toEqual(['old']);
            expect(localStorage.getItem(key)).toBe('new');
            await clearAllAppData();
            expect(observations).toEqual(['old', 'new']);
            expect(localStorage.getItem(key)).toBeNull();
        } finally {
            window.removeEventListener(LOCAL_SPEECH_INVALIDATED_EVENT, listener);
            Object.defineProperty(window, 'indexedDB', { value: old, configurable: true });
            localStorage.removeItem(key);
        }
    });
});

describe('R40 learner history compatibility',()=>{
    const real='sensei_learner_profile',portable='chat-buddy:sensei-learner-profile',report='chat-buddy-sensei-progress',graph='chat-buddy-custom-kg-nodes';
    const saved={mastered:['math_arithmetic'],quiz_history:[],unknown:{keep:true}};
    const archive=values=>new File([JSON.stringify({_meta:{app:'Chat Buddy',version:1},...values})],'r40.json',{type:'application/json'});
    beforeEach(()=>localStorage.clear());
    afterEach(()=>{vi.restoreAllMocks();localStorage.clear();sessionStorage.clear();});
    it('accepts the exact old learner alias and writes the actual reader key; explicit portable value wins',async()=>{
        localStorage.setItem(portable,JSON.stringify({mastered:['stale old-reader alias']}));
        await expect(importData(archive({[real]:saved}))).resolves.toBe(1);
        expect(JSON.parse(localStorage.getItem(real))).toEqual(saved);expect(localStorage.getItem(portable)).toBeNull();
        await expect(importData(archive({[real]:saved,[portable]:{}}))).resolves.toBe(1);
        expect(JSON.parse(localStorage.getItem(real))).toEqual({});
        expect(localStorage.getItem(portable)).toBeNull();
        // No broadened unprefixed-key import policy.
        await expect(importData(archive({sensei_unrelated:'not ours'}))).rejects.toThrow('invalid_backup_key');
    });
    it('a failed later import write restores the exact learner and independent fallback preimages',async()=>{
        const old=JSON.stringify(saved,null,2),fallback=JSON.stringify({mastered:['old fallback']},null,2);
        localStorage.setItem(real,old);localStorage.setItem(portable,fallback);
        const original=localStorage.setItem.bind(localStorage);
        const spy=vi.spyOn(localStorage,'setItem').mockImplementation((key,value)=>{
            if(key===report)throw new Error('fixture quota');
            return original(key,value);
        });
        try{
            await expect(importData(archive({[portable]:{mastered:['replacement']},[report]:{topics:[]}}))).rejects.toThrow('fixture quota');
            expect(localStorage.getItem(real)).toBe(old);expect(localStorage.getItem(portable)).toBe(fallback);
        }finally{spy.mockRestore();}
    });
    it('denied fallback removal during restore compensates the real key instead of claiming success',async()=>{
        const old=JSON.stringify(saved,null,2),fallback=JSON.stringify({mastered:['fallback']});
        localStorage.setItem(real,old);localStorage.setItem(portable,fallback);
        const original=localStorage.removeItem.bind(localStorage);
        const spy=vi.spyOn(localStorage,'removeItem').mockImplementation(key=>{
            if(key===portable)throw new Error('fixture denied fallback');return original(key);
        });
        try{
            await expect(importData(archive({[portable]:{mastered:['replacement']}}))).rejects.toThrow('fixture denied fallback');
            expect(localStorage.getItem(real)).toBe(old);expect(localStorage.getItem(portable)).toBe(fallback);
        }finally{spy.mockRestore();}
    });
    it('privacy clear removes all three learning records and the specific historical learner alias, not neighboring keys',async()=>{
        localStorage.setItem(real,JSON.stringify(saved));localStorage.setItem(portable,'{}');localStorage.setItem(report,'{}');localStorage.setItem(graph,'[]');
        localStorage.setItem('sensei_unrelated','keep');
        const previous=window.indexedDB;Object.defineProperty(window,'indexedDB',{value:createMemoryIndexedDB(),configurable:true});
        try{
            await clearAllAppData();for(const key of [real,portable,report,graph])expect(localStorage.getItem(key)).toBeNull();
            expect(localStorage.getItem('sensei_unrelated')).toBe('keep');
        }finally{Object.defineProperty(window,'indexedDB',{value:previous,configurable:true});}
    });
    it('partial clear reports denial and prevents the retained alias replacing a removed real learner key',async()=>{
        const fallback=JSON.stringify(saved,null,2);
        localStorage.setItem(real,JSON.stringify({mastered:['other']}));localStorage.setItem(portable,fallback);
        const original=localStorage.removeItem.bind(localStorage);
        const spy=vi.spyOn(localStorage,'removeItem').mockImplementation(key=>{
            if(key===portable)throw new Error('fixture denied fallback');return original(key);
        });
        const previous=window.indexedDB;Object.defineProperty(window,'indexedDB',{value:createMemoryIndexedDB(),configurable:true});
        try{
            await expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete');
            expect(localStorage.getItem(portable)).toBe(fallback);expect(localStorage.getItem(real)).toBe('{}');
        }finally{spy.mockRestore();Object.defineProperty(window,'indexedDB',{value:previous,configurable:true});}
    });
});
