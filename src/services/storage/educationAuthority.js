import { withLocalDataMutation } from '../../config/localBackupStore.js';

// The original learner tool store predates the app prefix. Export only its
// effective value under a portable, prefix-compatible alias. No migration is
// triggered by opening a panel or checking a prerequisite.
export const LEARNER_PROFILE_KEY = 'sensei_learner_profile';
export const LEARNER_PORTABLE_KEY = 'chat-buddy:sensei-learner-profile';
export const LEGACY_REPORT_KEY = 'chat-buddy-sensei-progress';
export const CUSTOM_GRAPH_KEY = 'chat-buddy-custom-kg-nodes';
export const EDUCATION_KEYS = [LEARNER_PROFILE_KEY, LEARNER_PORTABLE_KEY, LEGACY_REPORT_KEY, CUSTOM_GRAPH_KEY];
export const EDUCATION_LOCK = 'chat-buddy:local-education';
export const EDUCATION_EVENT = 'chat-buddy:local-education-changed';
export const EDUCATION_CHANNEL = 'chat-buddy-local-education';
const source = globalThis.crypto?.randomUUID?.() ?? String(Math.random());
let epoch = 0, queue = Promise.resolve();
export const educationEpoch = () => epoch;
export const plain = value => !!value && typeof value === 'object' && !Array.isArray(value);
export const text = value => typeof value === 'string' && value.trim().length > 0;
export const own = (object, key) => object && Object.hasOwn(object, key) ? object[key] : undefined;

export function notifyEducationChanged(invalidated = false) {
    if (invalidated) epoch++;
    const detail = { source, invalidated };
    try { globalThis.dispatchEvent(new CustomEvent(EDUCATION_EVENT, { detail })); } catch { /* non-browser */ }
    try {
        if (typeof BroadcastChannel !== 'function') return;
        const channel = new BroadcastChannel(EDUCATION_CHANNEL);
        channel.postMessage(detail);
        channel.close();
    } catch { /* native storage and focus refresh remain available */ }
}
export function receiveEducationChange(detail) {
    if (detail?.source === source) return false;
    if (detail?.invalidated === true) epoch++;
    return true;
}
export function receiveEducationStorage(event) {
    if (event.key !== null && !EDUCATION_KEYS.includes(event.key)) return false;
    // Deletion is an observed replacement, not permission to replay a
    // previously opened form. Ordinary writes can re-read the latest rows.
    if (event.key === null || event.newValue === null) epoch++;
    return true;
}

export function readEducationRaw(key) {
    try { return localStorage.getItem(key); } catch { return undefined; }
}
export function readEducationSnapshot() {
    const raw = Object.fromEntries(EDUCATION_KEYS.map(key => [key, readEducationRaw(key)]));
    // The historical real store is authoritative, including an explicit
    // empty profile. A previous build importing the portable alias alone is
    // still readable when that real store is genuinely absent.
    const learnerRaw = raw[LEARNER_PROFILE_KEY] === null ? raw[LEARNER_PORTABLE_KEY] : raw[LEARNER_PROFILE_KEY];
    return { raw, learnerRaw, epoch };
}
export function sameEducationSnapshot(a, b) {
    return a?.epoch === b?.epoch && EDUCATION_KEYS.every(key => a?.raw[key] === b?.raw[key]);
}

export function parseEducationRaw(raw, empty, accepts) {
    if (raw === undefined) return null;
    if (raw === null) return empty;
    try {
        const record = JSON.parse(raw);
        return accepts(record) ? record : null;
    } catch { return null; }
}

export function educationError(code) { return new Error(code); }
function requireOpen(signal) { signal?.throwIfAborted?.(); }
function serialize(work, signal) {
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request === 'function') {
        return signal ? locks.request(EDUCATION_LOCK, { signal }, work) : locks.request(EDUCATION_LOCK, work);
    }
    const result = queue.catch(() => {}).then(work);
    queue = result.catch(() => {});
    return result;
}

/** All active writes are local, bounded to the current record, and share
 * the existing backup maintenance permit. Across cooperating tabs, Web Locks
 * serialize actual read-modify-write; without Web Locks only this tab is
 * serialized. No model operation is performed under either lock. */
export async function withEducationMutation(work, { signal } = {}) {
    requireOpen(signal);
    const admitted = epoch;
    return withLocalDataMutation(() => serialize(() => {
        requireOpen(signal);
        if (admitted !== epoch) throw educationError('education_conflict');
        return work(readEducationSnapshot());
    }, signal));
}
export function commitEducationRaw(key, previousRaw, nextRaw) {
    if (previousRaw === undefined || readEducationRaw(key) !== previousRaw) throw educationError('education_conflict');
    if (nextRaw === previousRaw) return false;
    if (nextRaw === null) localStorage.removeItem(key);
    else localStorage.setItem(key, nextRaw);
    notifyEducationChanged();
    return true;
}
