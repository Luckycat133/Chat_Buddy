import { withLocalDataMutation } from '../../config/localBackupStore.js';
import { sanitizeImageURL } from '../../utils/sanitizeUtils.js';
import { PROFILE_KEY, notifyProfileChanged, profileReplacementEpoch } from './profileAuthority.js';

const PROFILE_LOCK = 'chat-buddy:local-profile';
const KNOWN_FIELDS = ['nickname', 'signature', 'avatar'];
let queue = Promise.resolve();
const string = value => typeof value === 'string' ? value : '';

export function profileView(record) {
    return {
        id: string(record?.id) || 'user-me',
        nickname: string(record?.nickname),
        signature: string(record?.signature),
        avatar: sanitizeImageURL(record?.avatar) || null,
        createdAt: typeof record?.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt)) ? record.createdAt : null,
    };
}

/** New local-chat avatar projection must not turn an old imported remote
 * reference into a new network fetch on every message bubble. Existing
 * profile views retain their historical safe references and raw bytes. */
export function localChatAvatar(value) {
    const source = sanitizeImageURL(value);
    if (!source) return null;
    if (source.startsWith('data:image/')) return source;
    try { return new URL(source, globalThis.location?.href).origin === globalThis.location?.origin ? source : null; }
    catch { return null; }
}

function parse(raw) {
    if (raw === null) return null;
    const record = JSON.parse(raw);
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('profile_read_failed');
    return record;
}

export function readProfileSnapshot() {
    const raw = window.localStorage.getItem(PROFILE_KEY);
    return { raw, view: profileView(parse(raw)), epoch: profileReplacementEpoch() };
}

function withProfileMutation(work, signal) {
    return withLocalDataMutation(() => {
        const locks = globalThis.navigator?.locks;
        if (signal?.aborted) throw new DOMException('Profile cancelled', 'AbortError');
        if (typeof locks?.request === 'function') return signal ? locks.request(PROFILE_LOCK, { signal }, work) : locks.request(PROFILE_LOCK, work);
        const result = queue.catch(() => {}).then(work);
        queue = result.catch(() => {});
        return result;
    });
}

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/** Patch explicitly edited fields only. A missing/invalidated/replaced old
 * record or a field conflict is not permission to overwrite another owner.
 * The actual write occurs inside the common local-data maintenance guard
 * and a profile-specific Web Lock (same-tab queue on older browsers). */
export async function saveProfilePatch(opened, edits, isCurrent = () => true, signal) {
    try {
        return await withProfileMutation(() => {
            if (signal?.aborted || !isCurrent()) return { ok: false, error: 'profile_cancelled' };
            if (!opened || opened.epoch !== profileReplacementEpoch()) return { ok: false, error: 'profile_conflict' };
            let current, before;
            try {
                current = readProfileSnapshot();
                before = parse(opened.raw);
            } catch { return { ok: false, error: 'profile_read_failed' }; }
            const now = parse(current.raw);
            if ((before === null) !== (now === null) ||
                (before && (!same(before.id, now.id) || !same(before.createdAt, now.createdAt)))) {
                return { ok: false, error: 'profile_conflict' };
            }
            const patch = {};
            for (const field of KNOWN_FIELDS) {
                if (!Object.hasOwn(edits, field)) continue;
                const next = edits[field];
                if (field === 'avatar' ? next !== null && (typeof next !== 'string' || sanitizeImageURL(next) !== next) :
                    typeof next !== 'string' || (field === 'nickname' ? !next.trim() || next.length > 20 : next.length > 100)) {
                    return { ok: false, error: 'profile_invalid_value' };
                }
                if (before && !same(before[field], now[field]) && !same(next, now[field])) {
                    return { ok: false, error: 'profile_conflict' };
                }
                if (!same(next, now?.[field])) patch[field] = next;
            }
            if (!Object.keys(patch).length) return { ok: true, snapshot: current };
            const record = { ...(now || { id: 'user-me', nickname: '', avatar: null, signature: '', createdAt: new Date().toISOString() }), ...patch };
            const raw = JSON.stringify(record);
            window.localStorage.setItem(PROFILE_KEY, raw);
            // Storage has acknowledged precisely one complete write. Do not
            // re-read after committing and mistake a later read error for a
            // failed write; subsequent change notifications refresh views.
            const snapshot = { raw, view: profileView(record), epoch: profileReplacementEpoch() };
            notifyProfileChanged();
            return { ok: true, snapshot };
        }, signal);
    } catch (error) {
        return { ok: false, error: signal?.aborted || error?.name === 'AbortError' ? 'profile_cancelled' : error?.message === 'local_data_busy' ? 'local_data_busy' : 'profile_storage_failed' };
    }
}

export async function resetSavedProfile() {
    try {
        return await withProfileMutation(() => {
            window.localStorage.removeItem(PROFILE_KEY);
            notifyProfileChanged(true);
            return true;
        });
    } catch { return false; }
}
