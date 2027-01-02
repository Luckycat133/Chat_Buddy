import { beforeEach, describe, expect, it, vi } from 'vitest';
import { profileView, localChatAvatar, readProfileSnapshot, saveProfilePatch, resetSavedProfile } from './profileStore';
import { PROFILE_KEY, notifyProfileChanged, receiveProfileChange, PROFILE_CHANGE_SOURCE } from './profileAuthority';
import { withLocalBackupOperation } from '../../config/localBackupStore';
import { importData } from '../../config/backupStorage';

const original = { id: 'historical-id', createdAt: '2025-01-01T00:00:00.000Z', nickname: 'A', signature: 'S', avatar: null, legacy: { raw: 42 } };
const read = () => JSON.parse(localStorage.getItem(PROFILE_KEY));
beforeEach(() => { vi.restoreAllMocks(); localStorage.clear(); localStorage.setItem(PROFILE_KEY, JSON.stringify(original)); });

describe('local profile commit authority', () => {
    it('serializes disjoint local updates using the exact opened source record', async () => {
        const opened = readProfileSnapshot();
        const [left, right] = await Promise.all([
            saveProfilePatch(opened, { nickname: 'B' }),
            saveProfilePatch(opened, { signature: 'T' }),
        ]);
        expect(left.ok && right.ok).toBe(true);
        expect(read()).toEqual({ ...original, nickname: 'B', signature: 'T' });
    });
    it('only one conflicting field edit commits, and the loser cannot silently retry itself', async () => {
        const opened = readProfileSnapshot();
        const [first, second] = await Promise.all([
            saveProfilePatch(opened, { nickname: 'B' }),
            saveProfilePatch(opened, { nickname: 'C' }),
        ]);
        expect(first.ok).toBe(true);
        expect(second).toEqual({ ok: false, error: 'profile_conflict' });
        expect(read()).toEqual({ ...original, nickname: 'B' });
    });
    it('declines a competing backup operation and retries only after it releases', async () => {
        let release;
        const hold = withLocalBackupOperation(() => new Promise(resolve => { release = resolve; }));
        try {
            const opened = readProfileSnapshot();
            expect(await saveProfilePatch(opened, { nickname: 'B' })).toEqual({ ok: false, error: 'local_data_busy' });
            expect(read()).toEqual(original);
        } finally { release(); await hold; }
        expect((await saveProfilePatch(readProfileSnapshot(), { nickname: 'B' })).ok).toBe(true);
    });
    it('cancels a queued editor lifetime without touching the record', async () => {
        let current = true;
        const work = saveProfilePatch(readProfileSnapshot(), { nickname: 'B' }, () => current);
        current = false;
        expect(await work).toEqual({ ok: false, error: 'profile_cancelled' });
        expect(read()).toEqual(original);
    });
    it('an explicit same-ID restore invalidates an old draft even when the profile bytes match', async () => {
        const opened = readProfileSnapshot();
        const file = new File([JSON.stringify({ _meta: { app: 'Chat Buddy', version: 1 }, [PROFILE_KEY]: original })], 'profile.json');
        await expect(importData(file)).resolves.toBe(1);
        expect(await saveProfilePatch(opened, { nickname: 'B' })).toEqual({ ok: false, error: 'profile_conflict' });
        expect(read()).toEqual(original);
    });
    it('a same-origin replacement notice advances the edit lifetime without containing profile values', async () => {
        const opened = readProfileSnapshot();
        expect(receiveProfileChange({ source: PROFILE_CHANGE_SOURCE, invalidated: true })).toBe(false);
        expect(receiveProfileChange({ source: 'other-tab', invalidated: true })).toBe(true);
        expect(await saveProfilePatch(opened, { nickname: 'B' })).toEqual({ ok: false, error: 'profile_conflict' });
        expect(read()).toEqual(original);
    });
    it('a read failure is not an editable empty record and makes no storage write', async () => {
        const opened = readProfileSnapshot();
        const get = localStorage.getItem.bind(localStorage);
        vi.spyOn(localStorage, 'getItem').mockImplementation(k => { if (k === PROFILE_KEY) throw new Error('denied'); return get(k); });
        const writes = vi.spyOn(localStorage, 'setItem');
        expect(await saveProfilePatch(opened, { nickname: 'B' })).toEqual({ ok: false, error: 'profile_read_failed' });
        expect(writes).not.toHaveBeenCalled();
    });
    it('reset removes the actual local key and invalidates stale editors; display defaults do not write a new profile', async () => {
        const opened = readProfileSnapshot();
        expect(await resetSavedProfile()).toBe(true);
        expect(localStorage.getItem(PROFILE_KEY)).toBeNull();
        expect(readProfileSnapshot().view).toEqual(profileView(null));
        expect(await saveProfilePatch(opened, { nickname: 'B' })).toEqual({ ok: false, error: 'profile_conflict' });
        expect(localStorage.getItem(PROFILE_KEY)).toBeNull();
    });
    it('preserves malformed and unknown raw fields unless the edited field explicitly replaces them', async () => {
        const old = { ...original, avatar: { historical: true }, signature: 42 };
        localStorage.setItem(PROFILE_KEY, JSON.stringify(old));
        const opened = readProfileSnapshot();
        expect(opened.view).toMatchObject({ avatar: null, signature: '' });
        expect((await saveProfilePatch(opened, { nickname: 'B' })).ok).toBe(true);
        expect(read()).toEqual({ ...old, nickname: 'B' });
    });
    it('rejects invalid direct field edits without truncating or replacing existing bytes', async () => {
        const opened = readProfileSnapshot();
        for (const patch of [{ nickname: '' }, { nickname: 'x'.repeat(21) }, { signature: 'x'.repeat(101) }, { avatar: {} }]) {
            expect(await saveProfilePatch(opened, patch)).toEqual({ ok: false, error: 'profile_invalid_value' });
        }
        expect(read()).toEqual(original);
    });
    it('keeps historical remote avatar references without adding a new chat-bubble network fetch', () => {
        const remote = 'https://fixture.example.test/avatar.png';
        expect(profileView({ avatar: remote }).avatar).toBe(remote);
        expect(localChatAvatar(remote)).toBeNull();
        expect(localChatAvatar('/avatars/default_cat.png')).toBe('/avatars/default_cat.png');
        expect(localChatAvatar('data:image/png;base64,QUJD')).toBe('data:image/png;base64,QUJD');
    });
    it('a no-change save does not touch the existing localStorage record', async () => {
        const set = vi.spyOn(localStorage, 'setItem');
        expect((await saveProfilePatch(readProfileSnapshot(), {})).ok).toBe(true);
        expect(set).not.toHaveBeenCalled();
    });
    it('same-tab profile replacement notification fences an old record even before a UI refresh', async () => {
        const old = readProfileSnapshot();
        notifyProfileChanged(true);
        expect(await saveProfilePatch(old, { nickname: 'B' })).toEqual({ ok: false, error: 'profile_conflict' });
    });
});
