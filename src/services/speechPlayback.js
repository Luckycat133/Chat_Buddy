import { getCloud } from '../api/cloud-adapter';
import { cloudAccountChangedEvent, loadTokensForBase } from '../api/cloud-session';
import { buildSpeechRequest, requestSpeech, isMiniMaxConfigured } from './minimaxService';
import { LOCAL_SPEECH_INVALIDATED_EVENT } from './speechAuthority';

const MAX_CACHE_ENTRIES = 50;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const AUDIO_TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', pcm: 'audio/L16' };
export const SPEECH_IDLE = Object.freeze({ state: 'idle', error: null, lastVoiceId: null });

/** Preserve the current 400 UTF-16 code-unit UI request budget, never read
 * code blocks verbatim, and avoid sending an orphaned surrogate. */
export function readAloudText(text, language) {
    if (typeof text !== 'string') return '';
    const marker = language === 'zh' ? '（代码块）' : '(code block)';
    return text.replace(/```[\s\S]*?(?:```|$)/g, marker).trim().slice(0, 400).replace(/[\uD800-\uDBFF]$/, '');
}

export const speechConfigured = mode => mode === 'cloud' || isMiniMaxConfigured();

function cloudScope(baseUrl) {
    try {
        const { accountId, actorId, accessToken, refreshToken } = loadTokensForBase(baseUrl);
        return accountId && actorId && (accessToken || refreshToken)
            ? JSON.stringify([baseUrl, accountId, actorId]) : null;
    } catch { return null; }
}

function decodeCloudSpeech(result) {
    const type = Object.hasOwn(AUDIO_TYPES, result?.format) ? AUDIO_TYPES[result.format] : null;
    const encoded = result?.audioBase64;
    // Keep decoding bounded; the real server emits MP3. The other supported
    // legacy formats still depend on the browser's actual media decoder.
    if (!type || typeof encoded !== 'string' || !encoded.length ||
        encoded.length > 64 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
        throw new Error('tts_invalid_audio');
    }
    let binary;
    try { binary = atob(encoded); } catch { throw new Error('tts_invalid_audio'); }
    if (!binary.length) throw new Error('tts_invalid_audio');
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return { audioBlob: new Blob([bytes], { type }) };
}

function prepare(mode, personaId, text, override, sourceKey) {
    if (mode === 'cloud') {
        const client = getCloud();
        const scope = cloudScope(client.baseUrl);
        if (!scope) throw new Error('tts_account_unavailable');
        // The server chooses its configured voice. Never send a local persona
        // ID or a local archive's text as an implicit cloud capability call.
        const input = { text };
        return {
            key: JSON.stringify([mode, scope, sourceKey, personaId, input]),
            isCurrent: () => cloudScope(client.baseUrl) === scope,
            synthesize: async signal => {
                const result = await client.synthesizeSpeech(input, { signal });
                if (signal.aborted) throw new DOMException('Request aborted', 'AbortError');
                return decodeCloudSpeech(result);
            },
        };
    }
    if (!isMiniMaxConfigured()) throw new Error('tts_not_configured');
    const body = buildSpeechRequest(text, personaId, override);
    return {
        key: JSON.stringify([mode, sourceKey, personaId, body]),
        isCurrent: () => true,
        synthesize: signal => requestSpeech(body, { signal }),
    };
}

// The cache holds Blobs, not live URLs. Each playback owns exactly one URL.
// A byte budget bounds retained media even for the older hook's long input.
const cache = new Map();
let retainedBytes = 0;
function forget(key) {
    const old = cache.get(key);
    if (!old) return;
    retainedBytes -= old.result.audioBlob.size;
    cache.delete(key);
}
function cached(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    cache.delete(key); cache.set(key, entry);
    return entry.result;
}
function remember(job, result, maxCacheSize) {
    const bytes = result.audioBlob.size;
    const max = Number.isFinite(maxCacheSize) ? Math.min(MAX_CACHE_ENTRIES, Math.max(0, Math.floor(maxCacheSize))) : MAX_CACHE_ENTRIES;
    if (!max || bytes > MAX_CACHE_BYTES) return;
    forget(job.key);
    while (cache.size >= max || retainedBytes + bytes > MAX_CACHE_BYTES) forget(cache.keys().next().value);
    cache.set(job.key, { mode: job.mode, result });
    retainedBytes += bytes;
}

// One accountable operation from click through synthesis, media start and
// terminal release. A newer click fences both a pending provider result and
// asynchronous browser events belonging to the former owner.
let active = null;
function release(job, error = null, notify = true) {
    if (active !== job) return;
    active = null;
    job.controller?.abort();
    const { audio, url } = job;
    if (audio && job.external) {
        try { audio.pause(); } catch { /* detached element */ }
    } else if (audio) {
        audio.onended = audio.onerror = audio.onpause = null;
        try { audio.pause(); } catch { /* continue releasing the URL */ }
        try { audio.removeAttribute('src'); audio.load(); } catch { /* detached element */ }
    }
    if (url) URL.revokeObjectURL(url);
    if (notify) job.notify?.({ state: 'idle', error, lastVoiceId: job.voiceId ?? null });
}

/** An explicitly supplied real legacy voice source shares the same
 * playback ownership. The source is caller-owned; do not revoke it. */
export function claimVoiceAudio(owner, audio) {
    if (audio.paused || (active?.owner === owner && active.audio === audio)) return;
    if (active) release(active);
    active = { owner, mode: 'local', audio, external: true };
}

export function stopSpeech(owner, notify = true) {
    if (!active || active.owner !== owner) return false;
    release(active, null, notify);
    return true;
}

function stillCurrent(job) {
    if (active !== job) return false;
    if (job.isCurrent()) return true;
    release(job);
    return false;
}

export async function startSpeech({ owner, mode, personaId, sourceKey, text, override, silent, maxCacheSize, notify }) {
    if (typeof text !== 'string' || !text.trim()) return;
    // Prepare first so an unconfigured/unknown account cannot accidentally
    // issue a request. A valid newer action then takes ownership immediately.
    let request;
    try { request = prepare(mode, personaId, text, override, sourceKey); }
    catch (error) {
        stopSpeech(owner);
        notify({ ...SPEECH_IDLE, error: error?.message || 'tts_synthesis_failed' });
        return;
    }
    if (active) release(active);
    const job = { ...request, mode, owner, notify, controller: new AbortController(), audio: null, url: null };
    active = job;
    notify({ ...SPEECH_IDLE, state: 'loading' });
    try {
        let result = cached(job.key);
        if (!result) {
            result = await job.synthesize(job.controller.signal);
            if (!stillCurrent(job)) return;
            if (!(result?.audioBlob instanceof Blob) || !result.audioBlob.size) throw new Error('tts_invalid_audio');
            remember(job, result, maxCacheSize);
        }
        if (!stillCurrent(job)) return;
        job.voiceId = result.voiceId ?? null;
        if (silent) { release(job); return; }
        job.url = URL.createObjectURL(result.audioBlob);
        const audio = job.audio = new Audio(job.url);
        audio.onended = () => release(job);
        audio.onpause = () => release(job);
        audio.onerror = () => {
            if (active !== job) return;
            forget(job.key);
            release(job, 'tts_playback_failed');
        };
        // Never claim playback merely because play() was called. A browser
        // may reject it asynchronously (e.g. autoplay/decoding restrictions).
        try { await audio.play(); }
        catch (error) {
            if (active !== job) return;
            if (error?.name === 'NotSupportedError') forget(job.key);
            release(job, 'tts_playback_failed');
            return;
        }
        if (!stillCurrent(job)) return;
        if (audio.paused) { release(job, 'tts_playback_failed'); return; }
        notify({ state: 'playing', error: null, lastVoiceId: job.voiceId });
    } catch (error) {
        if (!stillCurrent(job)) return;
        release(job, error?.message || 'tts_synthesis_failed');
    }
}

function invalidate(mode) {
    if (active && (!mode || active.mode === mode)) release(active);
    for (const [key, entry] of cache) if (!mode || entry.mode === mode) forget(key);
}
// Ordinary token rotation does not emit accountChanged; explicit replacement
// (including the same IDs), sign-out and local data replacement do invalidate.
globalThis.addEventListener?.(cloudAccountChangedEvent, () => invalidate('cloud'));
globalThis.addEventListener?.(LOCAL_SPEECH_INVALIDATED_EVENT, () => invalidate('local'));
globalThis.addEventListener?.('pagehide', () => invalidate());
