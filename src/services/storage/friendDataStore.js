import { withLocalDataMutation } from '../../config/localBackupStore.js';
import { FRIEND_DATA_KEY, friendDataEpoch, notifyFriendDataChanged } from './friendDataAuthority.js';

const DEFAULT_GROUPS = [
    { id: 'group-anime', name: '二次元', name_en: 'Anime', color: '#FF6B9D', icon: '🌸' },
    { id: 'group-study', name: '学习伙伴', name_en: 'Study Buddies', color: '#4ECDC4', icon: '📚' },
];
export const ACTIVITY_TYPES = {
    VIEWED_MOMENT: { en: 'viewed your moment', zh: '查看了你的动态' },
    SENT_GIFT: { en: 'sent you a gift', zh: '送了你一份礼物' },
    CHATTED: { en: 'had a chat with you', zh: '和你聊了天' },
    LIKED_MOMENT: { en: 'liked your moment', zh: '赞了你的动态' },
    COMMENTED: { en: 'commented on your moment', zh: '评论了你的动态' },
    MENTIONED: { en: 'mentioned you', zh: '提到了你' },
};
const LOCK = 'chat-buddy:local-friend-data';
const GROUP_FIELDS = ['name', 'name_en', 'color', 'icon'];
const DEFAULT_META = Object.freeze({ starred: false, pinned: false, groupId: null, remark: '', signature: '' });
let queue = Promise.resolve();
let groupSerial = 0;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const own = (record, key) => record && Object.hasOwn(record, key) ? record[key] : undefined;
const string = value => typeof value === 'string' ? value : '';
const colorValid = value => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);
const identity = value => typeof value === 'string' && !!value.trim();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const emptyRecord = () => ({ groups: DEFAULT_GROUPS, friendMeta: {}, interactions: {} });
const failure = error => ({ ok: false, error });
const conflict = () => failure('friend_data_conflict');
const invalid = () => failure('friend_data_invalid_record');

function parse(raw) {
    if (raw === null) return null;
    const record = JSON.parse(raw);
    if (!object(record)) throw new Error('friend_data_read_failed');
    return record;
}
function storedGroups(record) {
    const value = own(record, 'groups');
    return value === undefined ? DEFAULT_GROUPS : Array.isArray(value) ? value : null;
}
function storedMap(record, name) {
    const value = own(record, name);
    return value === undefined ? {} : object(value) ? value : null;
}
function groupView(row) {
    if (!object(row) || !identity(row.id)) return null;
    const name = string(row.name).trim() || string(row.name_en).trim();
    if (!name) return null;
    return { id: row.id, name, name_en: string(row.name_en).trim() || name,
        color: colorValid(row.color) ? row.color : '#808080', icon: string(row.icon) || '📁' };
}
function projectedGroups(rows) {
    const counts = new Map();
    for (const row of rows || []) if (object(row) && identity(row.id)) counts.set(row.id, (counts.get(row.id) || 0) + 1);
    return (rows || []).map(groupView).filter(row => row && counts.get(row.id) === 1);
}
export function friendMetaView(record, groupIds) {
    return { starred: record?.starred === true, pinned: record?.pinned === true,
        groupId: groupIds.has(record?.groupId) ? record.groupId : null,
        remark: string(record?.remark), signature: string(record?.signature) };
}
export function projectFriendData(record) {
    const stored = storedGroups(record);
    const groups = projectedGroups(stored);
    const unavailableGroups = !stored || groups.length !== stored.length;
    const groupIds = new Set(groups.map(group => group.id));
    const meta = storedMap(record, 'friendMeta'), history = storedMap(record, 'interactions');
    const friendMeta = Object.fromEntries(Object.entries(meta || {})
        .filter(([, value]) => object(value)).map(([id, value]) => [id, friendMetaView(value, groupIds)]));
    const interactions = Object.fromEntries(Object.entries(history || {})
        .filter(([, rows]) => Array.isArray(rows)).map(([id, rows]) => [id, rows.filter(row => object(row) &&
            identity(row.type) && typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)))
            .map(row => ({ type: row.type, timestamp: row.timestamp }))]));
    const hasRetainedIssues = unavailableGroups || !meta || !history ||
        Object.values(meta).some(row => !object(row) ||
            (row.groupId != null && !groupIds.has(row.groupId)) ||
            ['remark','signature'].some(field => own(row, field) != null && typeof row[field] !== 'string') ||
            ['starred','pinned'].some(field => own(row, field) != null && typeof row[field] !== 'boolean')) ||
        Object.entries(history).some(([id, rows]) => !Array.isArray(rows) || rows.length !== interactions[id].length);
    return { groups, friendMeta, interactions, unavailableGroups, hasRetainedIssues };
}
export const getProjectedMeta = (view, friendId) => own(view.friendMeta, friendId) || DEFAULT_META;
export function readFriendDataSnapshot() {
    const raw = window.localStorage.getItem(FRIEND_DATA_KEY);
    return { raw, view: projectFriendData(parse(raw)), epoch: friendDataEpoch() };
}
function withFriendMutation(work, signal) {
    return withLocalDataMutation(() => {
        if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        const locks = globalThis.navigator?.locks;
        if (typeof locks?.request === 'function') return signal ? locks.request(LOCK, { signal }, work) : locks.request(LOCK, work);
        const result = queue.catch(() => {}).then(work);
        queue = result.catch(() => {});
        return result;
    });
}
function findGroup(rows, id) {
    const matching = (rows || []).filter(row => object(row) && row.id === id);
    return matching.length === 1 && groupView(matching[0]) ? matching[0] : undefined;
}
function uniqueGroupId(rows) {
    const ids = new Set(rows.filter(object).map(row => row.id));
    let id = globalThis.crypto?.randomUUID?.();
    if (id && !ids.has('group-' + id)) return 'group-' + id;
    do { id = `group-${Date.now()}-${++groupSerial}`; } while (ids.has(id));
    return id;
}
function validGroupField(field, value) {
    if (field === 'color') return colorValid(value);
    if (field === 'name') return identity(value) && value.length <= 10;
    if (field === 'name_en') return identity(value) && value.length <= 15;
    return identity(value);
}
function applyOperation(before, now, operation) {
    const { kind, id } = operation;
    let groups, oldGroup, currentGroup;
    if (['addGroup', 'updateGroup', 'deleteGroup'].includes(kind)) {
        groups = storedGroups(now);
        if (!groups) return invalid();
        if (kind !== 'addGroup') {
            oldGroup = findGroup(storedGroups(before), id);
            currentGroup = findGroup(groups, id);
            if (!oldGroup || !currentGroup) return conflict();
        }
    }
    if (kind === 'addGroup') {
        const fields = operation.fields;
        if (!GROUP_FIELDS.every(field => validGroupField(field, own(fields, field)))) return failure('friend_data_invalid_value');
        const group = { id: uniqueGroupId(groups), ...fields };
        return { record: { ...now, groups: [...groups, group] }, id: group.id };
    }
    if (kind === 'updateGroup') {
        const patch = {};
        for (const field of GROUP_FIELDS) {
            if (!Object.hasOwn(operation.fields, field)) continue;
            const value = operation.fields[field];
            if (!validGroupField(field, value)) return failure('friend_data_invalid_value');
            if (!same(oldGroup[field], currentGroup[field]) && !same(value, currentGroup[field])) return conflict();
            if (!same(value, currentGroup[field])) patch[field] = value;
        }
        return { record: Object.keys(patch).length ? { ...now, groups: groups.map(row => row === currentGroup ? { ...row, ...patch } : row) } : now };
    }
    if (kind === 'deleteGroup') {
        if (!same(oldGroup, currentGroup)) return conflict();
        const map = storedMap(now, 'friendMeta');
        if (!map) return invalid();
        return { record: { ...now, groups: groups.filter(row => row !== currentGroup),
            friendMeta: Object.fromEntries(Object.entries(map).map(([key, row]) => [key, object(row) && row.groupId === id ? { ...row, groupId: null } : row])) } };
    }
    if (!identity(id)) return failure('friend_data_invalid_value');
    if (kind === 'meta') {
        const oldMap = storedMap(before, 'friendMeta'), map = storedMap(now, 'friendMeta');
        if (!oldMap || !map) return invalid();
        const oldRow = own(oldMap, id), row = own(map, id);
        if ((oldRow !== undefined && !object(oldRow)) || (row !== undefined && !object(row))) return invalid();
        if (oldRow !== undefined && row === undefined) return conflict();
        const { field } = operation;
        if (!Object.hasOwn(DEFAULT_META, field)) return failure('friend_data_invalid_value');
        const value = operation.toggle ? own(row, field) !== true : operation.value;
        if (field === 'starred' || field === 'pinned') {
            if (typeof value !== 'boolean') return failure('friend_data_invalid_value');
        } else if (field === 'groupId') {
            // Old orphan assignments stay raw, but a new selection must point
            // to an unambiguous group still present at the actual commit.
            if (value !== null && !findGroup(storedGroups(now), value)) return conflict();
        } else if (typeof value !== 'string' || value.length > (field === 'remark' ? 20 : 50)) return failure('friend_data_invalid_value');
        if (!operation.toggle && !same(own(oldRow, field), own(row, field)) && !same(value, own(row, field))) return conflict();
        if (same(value, own(row, field))) return { record: now };
        return { record: { ...now, friendMeta: { ...map, [id]: { ...row, [field]: value } } } };
    }
    if (kind === 'interaction') {
        if (!Object.hasOwn(ACTIVITY_TYPES, operation.type)) return failure('friend_data_invalid_value');
        const map = storedMap(now, 'interactions');
        if (!map) return invalid();
        const rows = own(map, id);
        if (rows !== undefined && !Array.isArray(rows)) return invalid();
        return { record: { ...now, interactions: { ...map, [id]: [{ type: operation.type, timestamp: new Date().toISOString() }, ...(rows || []).slice(0, 9)] } } };
    }
    return failure('friend_data_invalid_value');
}

/** LocalStorage is the existing durable authority; don't publish optimistic
 * state or replay a stale cached object. Check only the requested edit against
 * the latest record, while the common maintenance and specific Web Locks are
 * held. The previous missing-record state cannot resurrect a cleared record. */
export async function mutateFriendData(opened, operation, signal) {
    try {
        return await withFriendMutation(() => {
            if (signal?.aborted) return failure('friend_data_cancelled');
            if (!opened) return failure('friend_data_read_failed');
            if (opened.epoch !== friendDataEpoch()) return conflict();
            let before, current;
            try { before = parse(opened.raw); current = readFriendDataSnapshot(); }
            catch { return failure('friend_data_read_failed'); }
            if (opened.raw !== null && current.raw === null) return conflict();
            const now = parse(current.raw) || emptyRecord();
            const outcome = applyOperation(before || emptyRecord(), now, operation);
            if (!outcome.record) return outcome;
            if (outcome.record === now) return { ok: true, snapshot: current, id: outcome.id };
            const raw = JSON.stringify(outcome.record);
            window.localStorage.setItem(FRIEND_DATA_KEY, raw);
            const snapshot = { raw, view: projectFriendData(outcome.record), epoch: friendDataEpoch() };
            notifyFriendDataChanged();
            return { ok: true, snapshot, id: outcome.id };
        }, signal);
    } catch (error) {
        return failure(signal?.aborted || error?.name === 'AbortError' ? 'friend_data_cancelled' :
            error?.message === 'local_data_busy' ? 'local_data_busy' : 'friend_data_storage_failed');
    }
}
