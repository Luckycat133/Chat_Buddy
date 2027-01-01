/** Existing browser-local background configuration and maintenance authority.
 * No bytes or private metadata are sent in a change notification. */
import { withLocalDataMutation } from '../../config/localBackupStore.js';

export const GLOBAL_BACKGROUND_KEY = 'chat-buddy:background:global-theme';
export const CHAT_BACKGROUNDS_KEY = 'chat-buddy:background:chat-backgrounds';
export const LEGACY_GLOBAL_BACKGROUND_KEY = 'background:global-theme';
export const LEGACY_CHAT_BACKGROUNDS_KEY = 'background:chat-backgrounds';
export const BACKGROUND_MIGRATION_HINT = 'chat-buddy:bg-idb-migrated';
export const BACKGROUND_CHANGE_EVENT = 'chat-buddy:local-backgrounds-changed';
export const BACKGROUND_CHANGE_CHANNEL = 'chat-buddy-local-backgrounds';
export const BACKGROUND_CHANGE_SOURCE = globalThis.crypto?.randomUUID?.() ?? String(Math.random());
const CONFIG_LOCK = 'chat-buddy:background-settings';
let localQueue = Promise.resolve();

export const isBackgroundRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const isInlineBackgroundImage = value => typeof value === 'string' && /^data:image\/[\w.+-]+(?:;[^,]*)?,/i.test(value);
export const isCustomInline = config => config?.type === 'custom' && isInlineBackgroundImage(config.value);

export function readBackgroundRecord(key, fallback) {
    // Keep the StorageService's historical unprefixed lookup, but distinguish
    // read/parse failures from a truly absent record when deciding to write.
    const raw = localStorage.getItem(key) ?? localStorage.getItem(key.slice('chat-buddy:'.length));
    if (raw == null) return fallback;
    const value = JSON.parse(raw);
    if (value == null) return fallback;
    if (!isBackgroundRecord(value)) throw new Error('background_storage_invalid');
    return value;
}
export function writeBackgroundRecord(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
}

// The maintenance lock covers both the image transaction and its config
// publication. A second lock serializes cooperating tabs' config read/edit
// sequences. Without Web Locks only the same-tab queue is claimed.
export function withBackgroundConfigLock(work) {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
    if (typeof locks?.request === 'function') return locks.request(CONFIG_LOCK, work);
    const operation = localQueue.catch(() => {}).then(work);
    localQueue = operation.catch(() => {});
    return operation;
}
export function withBackgroundMutation(work) {
    return withLocalDataMutation(() => withBackgroundConfigLock(work));
}
// Long image decoding/writing holds only the maintenance permit. The short
// config compare-and-publish lock is acquired afterwards so a new selection
// remains responsive while the previous image transaction is pending.
export const withBackgroundMediaOperation = withLocalDataMutation;
/** Compensation must not delete a row if its config was actually published
 * or if the current reference set cannot be read. A leaked fresh row is
 * preferable to damaging a now-referenced image. */
export function disposeUnreferencedBackgroundImage(id, remove) {
    return withBackgroundConfigLock(async () => {
        const global = readBackgroundRecord(GLOBAL_BACKGROUND_KEY, null);
        const chats = readBackgroundRecord(CHAT_BACKGROUNDS_KEY, {});
        const referenced = [global, ...Object.values(chats)].some(config =>
            config?.type === 'custom' && [config.value, config.dayValue, config.nightValue].includes(id));
        if (!referenced) await remove(id);
    });
}

export function notifyBackgroundsChanged(sameTab = true) {
    if (sameTab) {
        try { globalThis.dispatchEvent(new Event(BACKGROUND_CHANGE_EVENT)); } catch { /* non-browser */ }
    }
    if (typeof BroadcastChannel !== 'function') return;
    try {
        const channel = new BroadcastChannel(BACKGROUND_CHANGE_CHANNEL);
        channel.postMessage({ source: BACKGROUND_CHANGE_SOURCE });
        channel.close();
    } catch { /* storage/focus refresh remains available */ }
}

export function newBackgroundImageId() {
    return `img-${crypto.randomUUID()}`;
}
