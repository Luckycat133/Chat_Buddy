/**
 * T02 — Unified API Configuration System
 *
 * Priority: session apiKey + local runtime config > .env (build-time) > defaults
 * Supports multiple saved provider profiles.
 */
import { storage } from '../services/storage/StorageService';
import APIClient from '../services/api/APIClient';
import { normalizeBaseUrlForDevProxy } from '../utils/apiUtils';
import { INDEXED_DB_SCHEMAS } from './indexedDbSchemas.js';
import {
    BACKUP_CONSTANTS,
    assertSafeBaseUrl,
    buildWebV2Backup,
    clearAllAppData as clearAllAppDataStorage,
    exportAllData,
    importData as importDataStorage,
} from './backupStorage.js';

export { INDEXED_DB_SCHEMAS, BACKUP_CONSTANTS, buildWebV2Backup, exportAllData };

const CONFIG_KEY = 'api-config';
const PROFILES_KEY = 'api-profiles';
const LOCAL_STORAGE_PREFIX = 'chat-buddy';
const SESSION_API_KEY_KEY = `${LOCAL_STORAGE_PREFIX}:session-api-key`;
const BLOCK_ENV_API_KEY_SENTINEL = '__CHAT_BUDDY_BLOCK_ENV_API_KEY__';
const PERSISTED_CONFIG_KEYS = ['baseUrl', 'model', 'temperature', 'maxTokens', 'timeout', 'maxRetries'];

function hasOwnApiKey(config) {
    return Boolean(config && typeof config === 'object' && Object.hasOwn(config, 'apiKey'));
}

/** Sensible defaults — chat works out-of-the-box with just URL + key + model */
export const PROVIDER_DEFAULTS = Object.freeze({
    temperature: 0.8,
    maxTokens: null,      // null = let provider decide
    timeout: 60000,       // 60 s
    // A failed chat request is surfaced with an explicit retry button. Hidden
    // automatic retries would spend another provider request without consent.
    maxRetries: 0,
});

export const DEFAULT_CONFIG = Object.freeze({
    baseUrl: '',
    apiKey: '',
    model: '',
    ...PROVIDER_DEFAULTS,
});

let sessionApiKeyCache = null;

function getSessionStorage() {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage;
}

function setSessionApiKey(apiKey, { blockEnv = false } = {}) {
    const value = typeof apiKey === 'string' ? apiKey : '';
    const storedValue = value || (blockEnv ? BLOCK_ENV_API_KEY_SENTINEL : '');
    sessionApiKeyCache = storedValue;

    try {
        const sessionStorage = getSessionStorage();
        if (!sessionStorage) return;

        if (storedValue) sessionStorage.setItem(SESSION_API_KEY_KEY, storedValue);
        else sessionStorage.removeItem(SESSION_API_KEY_KEY);
    } catch (e) {
        console.warn('[apiConfig] sessionStorage write failed (best-effort):', e?.message);
    }
}

function getSessionApiKey() {
    if (sessionApiKeyCache !== null) return sessionApiKeyCache;

    try {
        const sessionStorage = getSessionStorage();
        sessionApiKeyCache = sessionStorage?.getItem(SESSION_API_KEY_KEY) || '';
        return sessionApiKeyCache;
    } catch (e) {
        console.warn('[apiConfig] sessionStorage read failed:', e?.message);
        sessionApiKeyCache = '';
        return sessionApiKeyCache;
    }
}

function stripApiKey(config = {}) {
    if (!config || typeof config !== 'object') return null;
    const sanitized = {};
    for (const key of PERSISTED_CONFIG_KEYS) {
        if (Object.hasOwn(config, key)) sanitized[key] = config[key];
    }
    return sanitized;
}

// ─── Config read ────────────────────────────────────────────

/** Build-time env vars (read-only, set by .env / Vite) */
function getEnvConfig() {
    return {
        baseUrl: import.meta.env.VITE_AI_API_URL || '',
        apiKey: import.meta.env.VITE_AI_API_KEY || '',
        model: import.meta.env.VITE_AI_MODEL || '',
    };
}

/** Runtime overrides persisted in localStorage */
function getSavedConfig() {
    const saved = storage.get(CONFIG_KEY, null);
    if (!saved || typeof saved !== 'object') return saved;

    if (saved.apiKey) {
        setSessionApiKey(saved.apiKey);
    }

    const sanitized = stripApiKey(saved);
    if (hasOwnApiKey(saved)) {
        storage.set(CONFIG_KEY, sanitized);
    }
    return sanitized;
}

/**
 * Merged config: saved (runtime) > env (build) > defaults.
 * Empty strings from env are NOT treated as overrides.
 */
export function getConfig() {
    const env = getEnvConfig();
    const saved = getSavedConfig();
    const sessionApiKey = getSessionApiKey();

    // Strip empty-string env values so defaults still apply
    const cleanEnv = {};
    for (const [k, v] of Object.entries(env)) {
        if (v !== '') cleanEnv[k] = v;
    }

    const merged = {
        ...DEFAULT_CONFIG,
        ...cleanEnv,
        ...(saved || {}),
    };

    if (sessionApiKey === BLOCK_ENV_API_KEY_SENTINEL) {
        merged.apiKey = '';
    } else if (sessionApiKey) {
        merged.apiKey = sessionApiKey;
    }

    return merged;
}

/** Does the user have a usable API setup? */
export function isConfigured() {
    const c = getConfig();
    return Boolean(c.baseUrl && c.apiKey && c.model);
}

// ─── Config write ───────────────────────────────────────────

/**
 * Persist runtime config. Caller should also call resetAIClient()
 * (from aiClient.js) to pick up changes.
 */
export function saveConfig(config) {
    const apiKey = config?.apiKey;
    const publicConfig = stripApiKey(config) || {};

    // Only persist non-default, non-empty fields
    const toSave = {};
    for (const [k, v] of Object.entries(publicConfig)) {
        if (v !== '' && v !== null && v !== undefined) {
            toSave[k] = v;
        }
    }
    storage.set(CONFIG_KEY, toSave);
    if (typeof apiKey === 'string') setSessionApiKey(apiKey, { blockEnv: !apiKey });
}

/** Wipe runtime overrides (revert to .env / defaults) */
export function clearConfig() {
    storage.remove(CONFIG_KEY);
    setSessionApiKey('');
}

// ─── Provider profiles ──────────────────────────────────────

export function getProfiles() {
    const profiles = storage.get(PROFILES_KEY, []);
    if (!Array.isArray(profiles)) return [];

    let changed = false;
    const sanitizedProfiles = profiles.map((profile) => {
        if (!profile?.config || typeof profile.config !== 'object') return profile;
        const sanitizedConfig = stripApiKey(profile.config);
        const sanitizedProfile = {
            ...profile,
            config: sanitizedConfig
        };
        if (JSON.stringify(profile) !== JSON.stringify(sanitizedProfile)) changed = true;
        return sanitizedProfile;
    });

    if (changed) storage.set(PROFILES_KEY, sanitizedProfiles);
    return sanitizedProfiles;
}

export function saveProfile(name, config) {
    const profiles = getProfiles();
    const idx = profiles.findIndex(p => p.name === name);
    const entry = { name, config: stripApiKey(config), updatedAt: Date.now() };

    if (idx >= 0) profiles[idx] = entry;
    else profiles.push(entry);

    storage.set(PROFILES_KEY, profiles);
    return profiles;
}

export function deleteProfile(name) {
    const profiles = getProfiles().filter(p => p.name !== name);
    storage.set(PROFILES_KEY, profiles);
    return profiles;
}

export function loadProfile(name) {
    const profile = getProfiles().find(p => p.name === name);
    if (profile) saveConfig(profile.config);
    return profile;
}

// ─── Validation ─────────────────────────────────────────────

export function validateConfigInput(config) {
    if (!config || typeof config !== 'object') {
        return { valid: false, error: 'missing_fields' };
    }
    if (!config.baseUrl || !config.apiKey || !config.model) {
        return { valid: false, error: 'missing_fields' };
    }
    try {
        assertSafeBaseUrl(config.baseUrl);
    } catch (err) {
        return { valid: false, error: err?.message || 'invalid_backup_base_url' };
    }
    return { valid: true };
}

/**
 * Test API connectivity with a minimal chat completion.
 * Returns { valid: boolean, error?: string, latency?: number }
 */
export async function validateConfig(config) {
    const inputCheck = validateConfigInput(config);
    if (!inputCheck.valid) {
        return { valid: false, error: inputCheck.error };
    }

    // Use APIClient so relative baseUrls (e.g. /proxy/perplexity) go through
    // the Vite dev proxy — same path as real callAI() calls.
    const normalizedBase = normalizeBaseUrlForDevProxy(config.baseUrl);

    const client = new APIClient({
        baseURL: normalizedBase,
        timeout: BACKUP_CONSTANTS.validationTimeoutMs,
        maxRetries: 0,
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${config.apiKey}`,
        },
    });

    const endpoints = ['/chat/completions'];
    if (
        normalizedBase &&
        !/\/v\d+$/i.test(normalizedBase) &&
        !/\/chat\/completions$/i.test(normalizedBase)
    ) {
        endpoints.push('/v1/chat/completions');
    }

    const start = Date.now();
    try {
        let lastResult = { valid: false, error: 'request_failed', latency: Date.now() - start };

        for (let i = 0; i < endpoints.length; i++) {
            const endpoint = endpoints[i];
            const res = await client.post(endpoint, {
                model: config.model,
                messages: [{ role: 'user', content: 'Hi' }],
                max_tokens: 5,
            });

            const latency = Date.now() - start;

            if (res.ok) return { valid: true, latency };

            const body = await res.json().catch(() => null);
            const error = body?.error?.message || `HTTP ${res.status}`;
            lastResult = { valid: false, error, latency };

            if ((res.status === 404 || res.status === 405) && i < endpoints.length - 1) {
                continue;
            }

            return lastResult;
        }

        return lastResult;
    } catch (err) {
        return { valid: false, error: err.name === 'TimeoutError' ? 'timeout' : err.message };
    }
}

// ─── Data export / import ───────────────────────────────────

export async function clearAllAppData() {
    return clearAllAppDataStorage(() => setSessionApiKey('', { blockEnv: true }));
}

export function importData(file) {
    return importDataStorage(file, () => setSessionApiKey('', { blockEnv: true }));
}
