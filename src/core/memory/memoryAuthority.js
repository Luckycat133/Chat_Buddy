/** Browser-local memory notifications carry only an affected character ID.
 * Content and model prompts never cross this channel. */
export const MEMORY_CHANGE_EVENT = 'chat-buddy:local-memories-changed';
export const MEMORY_CONSENT_PREFIX = 'chat-buddy:local-memory-consent-v1:';
export function memoryConsentId(key) {
    if (typeof key !== 'string' || !key.startsWith(MEMORY_CONSENT_PREFIX)) return null;
    try { return decodeURIComponent(key.slice(MEMORY_CONSENT_PREFIX.length)) || null; } catch { return null; }
}
const CHANNEL = 'chat-buddy-local-memories';
const SOURCE = globalThis.crypto?.randomUUID?.() ?? String(Math.random());

export function subscribeMemoryChanges(listener) {
    const changed = event => listener(event.detail);
    const storageChanged = event => {
        const characterId = memoryConsentId(event.key);
        if (event.key === null || characterId) listener({ characterId, invalidated: true });
    };
    globalThis.addEventListener?.(MEMORY_CHANGE_EVENT, changed);
    globalThis.addEventListener?.('storage', storageChanged);
    let channel;
    try {
        if (typeof BroadcastChannel === 'function') {
            channel = new BroadcastChannel(CHANNEL);
            channel.onmessage = event => {
                if (event.data?.source !== SOURCE) listener(event.data);
            };
        }
    } catch { /* same-tab notifications and explicit refresh remain */ }
    return () => {
        globalThis.removeEventListener?.(MEMORY_CHANGE_EVENT, changed);
        globalThis.removeEventListener?.('storage', storageChanged);
        channel?.close();
    };
}

export function notifyMemoryChanged(characterId = null, { invalidated = false } = {}) {
    const detail = { characterId: typeof characterId === 'string' ? characterId : null, invalidated, source: SOURCE };
    try { globalThis.dispatchEvent?.(new CustomEvent(MEMORY_CHANGE_EVENT, { detail })); } catch { /* non-browser */ }
    if (typeof BroadcastChannel !== 'function') return;
    try {
        const channel = new BroadcastChannel(CHANNEL);
        channel.postMessage(detail);
        channel.close();
    } catch { /* focus refresh remains available */ }
}

/** A short-lived admission receipt for work begun before an async model
 * call or prompt read. Forget/restore/clear revokes only affected scopes.
 * Do not hold database transactions or backup locks across model calls. */
export function captureMemoryScope(characterIds, signal, authorize = () => true) {
    const ids = new Set(characterIds);
    const retired = new Set();
    const callbacks = new Set();
    let released = false;
    const current = id => !released && !signal?.aborted && ids.has(id) && !retired.has(id) && authorize(id);
    const invalidate = characterId => {
        for (const id of ids) {
            if (characterId === null || characterId === id) retired.add(id);
        }
        for (const entry of [...callbacks]) if (!current(entry.id)) entry.callback();
    };
    const unsubscribe = subscribeMemoryChanges(detail => {
        if (detail?.invalidated === true && (detail.characterId === null || typeof detail.characterId === 'string')) {
            invalidate(detail.characterId);
        }
    });
    const onAbort = () => invalidate(null);
    signal?.addEventListener('abort', onAbort, { once: true });
    return {
        isCurrent: current,
        onInvalidate(id, callback) {
            const entry = { id, callback };
            if (!current(id)) callback();
            else callbacks.add(entry);
            return () => callbacks.delete(entry);
        },
        release() {
            if (released) return;
            released = true;
            unsubscribe();
            signal?.removeEventListener('abort', onAbort);
            callbacks.clear();
        },
    };
}
