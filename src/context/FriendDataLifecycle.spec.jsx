import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FriendProvider, useFriend } from './FriendContext';
import { clearAllAppData, importData } from '../config/backupStorage';
import { withLocalBackupOperation } from '../config/localBackupStore';

const key = 'chat-buddy-friend-data';
const first = { id: 'group-a', name: '甲', name_en: 'Alpha', icon: '🌸', color: '#FF6B9D', historical: 42 };
const second = { id: 'group-b', name: '乙', name_en: 'Beta', icon: '📚', color: '#4ECDC4' };
const seed = () => ({ groups: [first, second], friendMeta: { a: { groupId: 'group-a', remark: 'Old note', legacy: { keep: 1 } }, b: { groupId: 'group-b', starred: true } }, interactions: {}, retained: { version: 1 } });
const read = () => JSON.parse(localStorage.getItem(key));
const hook = () => renderHook(useFriend, { wrapper: FriendProvider });
const call = async (fn) => { let result; await act(async () => { result = await fn(); }); return result; };
beforeEach(() => localStorage.setItem(key, JSON.stringify(seed())));
afterEach(() => { localStorage.removeItem(key); vi.restoreAllMocks(); });

describe('R32 local friend data durability and lifecycle', () => {
    it('reports a storage write failure rather than advancing any displayed state', async () => {
        const { result } = hook();
        const spy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
        expect(await call(() => result.current.setRemark('a', 'New note'))).toMatchObject({ ok: false, error: 'friend_data_storage_failed' });
        expect(result.current.getFriendMeta('a').remark).toBe('Old note');
        expect(read()).toEqual(seed());
        spy.mockRestore();
        expect(await call(() => result.current.setRemark('a', 'New note'))).toMatchObject({ ok: true });
        expect(read().friendMeta.a).toEqual({ ...seed().friendMeta.a, remark: 'New note' });
    });
    it('rejects writes while the existing shared backup maintenance is busy', async () => {
        let release;
        const hold = withLocalBackupOperation(() => new Promise(resolve => { release = resolve; }));
        const { result } = hook();
        try {
            expect(await call(() => result.current.deleteGroup('group-a'))).toMatchObject({ ok: false, error: 'local_data_busy' });
            expect(read()).toEqual(seed());
        } finally { release(); await hold; }
        expect(await call(() => result.current.deleteGroup('group-a'))).toMatchObject({ ok: true });
        expect(read().friendMeta.a).toEqual({ ...seed().friendMeta.a, groupId: null });
    });
    it('merges disjoint committed changes from two providers and refreshes both', async () => {
        const a = hook(), b = hook();
        await call(() => a.result.current.setRemark('a', 'New note'));
        await call(() => b.result.current.toggleStar('b'));
        expect(read().friendMeta.a.remark).toBe('New note');
        expect(read().friendMeta.b.starred).toBe(false);
        expect(a.result.current.getFriendMeta('b').starred).toBe(false);
        expect(b.result.current.getFriendMeta('a').remark).toBe('New note');
        expect(read().retained).toEqual(seed().retained);
    });
    it('allocates distinct identities even for two additions in the same millisecond', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        const { result } = hook();
        await call(() => result.current.addGroup('一', 'One'));
        await call(() => result.current.addGroup('二', 'Two'));
        expect(new Set(read().groups.map(g => g.id)).size).toBe(4);
        expect(read().groups.map(g => g.name_en)).toEqual(['Alpha','Beta','One','Two']);
    });
    it('keeps missing group assignments visible as ungrouped without rewriting raw history', () => {
        const data = seed(); data.friendMeta.a.groupId = 'gone';
        localStorage.setItem(key, JSON.stringify(data));
        const { result } = hook();
        expect(result.current.getFriendGroup('a')).toBeNull();
        expect(result.current.hasRetainedIssues).toBe(true);
        expect(result.current.getUngroupedFriends([{ id: 'a' }, { id: 'b' }])).toEqual([{ id: 'a' }]);
        expect(read()).toEqual(data);
    });
    it('ignores malformed display rows, ambiguous groups, and bad history without changing raw bytes', () => {
        const data = seed();
        data.groups = [null, first, { ...first, name: 'Duplicate' }, { ...second, name_en: null }, { id: 'empty' }];
        data.friendMeta.a = { remark: { malformed: true }, starred: 'false', signature: ['bad'], groupId: 'group-a' };
        data.interactions.a = [{ type: 'CHATTED', timestamp: 'not-a-date' }, null, { type: 'CHATTED', timestamp: '2025-01-01T00:00:00.000Z' }];
        const raw = JSON.stringify(data); localStorage.setItem(key, raw);
        const { result } = hook();
        expect(result.current.groups).toEqual([{ ...second, name_en: '乙' }]);
        expect(result.current.hasRetainedIssues).toBe(true);
        expect(result.current.unavailableGroups).toBe(true);
        expect(result.current.getDisplayName({ id: 'a', name: 'Mira' })).toBe('Mira');
        expect(result.current.getFriendMeta('a')).toMatchObject({ remark: '', starred: false, groupId: null });
        expect(result.current.getSignature('a')).toBe('This AI is mysterious...');
        expect(result.current.interactions.a).toEqual([data.interactions.a[2]]);
        expect(localStorage.getItem(key)).toBe(raw);
    });
    it('retains malformed root bytes and refuses to overwrite an unreadable record', async () => {
        localStorage.setItem(key, 'not json');
        const { result } = hook();
        expect(await call(() => result.current.addGroup('新', 'New'))).toMatchObject({ ok: false, error: 'friend_data_read_failed' });
        expect(localStorage.getItem(key)).toBe('not json');
    });
    it('does not let a new assignment target a removed group', async () => {
        const { result } = hook();
        await call(() => result.current.deleteGroup('group-a'));
        expect(await call(() => result.current.setFriendGroup('a', 'group-a'))).toMatchObject({ ok: false });
        expect(read().friendMeta.a.groupId).toBeNull();
    });
    it('refreshes after actual same-document version-one import and preserves explicit empty groups', async () => {
        const { result } = hook();
        const replacement = { groups: [], friendMeta: { a: { remark: 'Restored', historical: 42 } }, interactions: {} };
        await call(() => importData(new File([JSON.stringify({ _meta: { app:'Chat Buddy', version:1 }, [key]: replacement })], 'backup.json', { type: 'application/json' })));
        expect(read()).toEqual(replacement);
        expect(result.current.groups).toEqual([]);
        expect(result.current.getFriendMeta('a').remark).toBe('Restored');
    });
    it('clear removes the record and immediately removes stale data from the existing view', async () => {
        const { result } = hook();
        // jsdom has no IndexedDB; the actual API reports incomplete, but
        // still successfully removes available localStorage data.
        await call(() => expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete'));
        expect(localStorage.getItem(key)).toBeNull();
        expect(result.current.getFriendMeta('a').remark).toBe('');
        expect(result.current.groups.map(g=>g.id)).toEqual(['group-anime','group-study']);
        expect(localStorage.getItem(key)).toBeNull();
    });
    it('merges different fields of a stale group draft but rejects conflicting edits and stale deletion', async () => {
        const a = hook(), b = hook();
        const opened = b.result.current.friendSnapshot;
        expect((await call(() => a.result.current.updateGroup('group-a', { name_en: 'New Alpha' }))).ok).toBe(true);
        expect((await call(() => b.result.current.updateGroup('group-a', { color: '#112233' }, opened))).ok).toBe(true);
        expect(read().groups[0]).toEqual({ ...first, name_en: 'New Alpha', color: '#112233' });
        expect(await call(() => b.result.current.updateGroup('group-a', { name_en: 'Stale Alpha' }, opened))).toMatchObject({ ok: false, error: 'friend_data_conflict' });
        expect(await call(() => b.result.current.deleteGroup('group-a', opened))).toMatchObject({ ok: false, error: 'friend_data_conflict' });
        expect(read().groups[0]).toEqual({ ...first, name_en: 'New Alpha', color: '#112233' });
    });
    it('rejects a stale remark after another confirmed edit but does not overwrite another metadata field', async () => {
        const { result } = hook(); const opened = result.current.friendSnapshot;
        await call(() => result.current.setRemark('a', 'Committed'));
        expect(await call(() => result.current.setRemark('a', 'Stale note', opened))).toMatchObject({ ok:false, error:'friend_data_conflict' });
        expect((await call(() => result.current.setStarred('a', true, opened))).ok).toBe(true);
        expect(read().friendMeta.a).toEqual({ ...seed().friendMeta.a, remark:'Committed', starred:true });
    });
    it('keeps an old same-byte import draft fenced even when no storage event changes the bytes', async () => {
        const { result } = hook(); const opened = result.current.friendSnapshot;
        await call(() => importData(new File([JSON.stringify({ _meta:{ app:'Chat Buddy',version:1 }, [key]:seed() })], 'same.json')));
        expect(read()).toEqual(seed());
        expect(await call(() => result.current.updateGroup('group-a', { name:'Old draft' }, opened))).toMatchObject({ ok:false, error:'friend_data_conflict' });
        expect(read()).toEqual(seed());
    });
    it('never recreates the key from an open draft after clear or queues a cancelled mutation', async () => {
        const { result } = hook(), opened = result.current.friendSnapshot;
        await call(() => expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete'));
        expect(await call(() => result.current.setRemark('a', 'Old draft', opened))).toMatchObject({ ok:false, error:'friend_data_conflict' });
        const controller = new AbortController(); controller.abort();
        expect(await call(() => result.current.addGroup('旧','Old',undefined,undefined,result.current.friendSnapshot,controller.signal))).toMatchObject({ ok:false,error:'friend_data_cancelled' });
        expect(localStorage.getItem(key)).toBeNull();
    });
    it('does not replace malformed sections or records when attempting an edit, and preserves unknown rows on unrelated writes', async () => {
        const data = seed(); data.friendMeta.a = 'historical malformed row'; data.groups.push(null);
        localStorage.setItem(key, JSON.stringify(data));
        const { result } = hook();
        expect(await call(() => result.current.setRemark('a','Try'))).toMatchObject({ ok: false, error:'friend_data_invalid_record' });
        expect(read()).toEqual(data);
        expect((await call(() => result.current.updateGroup('group-b',{ name_en:'Changed' }))).ok).toBe(true);
        expect(read().groups[2]).toBeNull(); expect(read().friendMeta.a).toBe('historical malformed row');
        const latest = { ...data, groups: { old: 'keep' } }; localStorage.setItem(key,JSON.stringify(latest));
        await act(async()=>{ result.current.retryFriendDataRead(); });
        expect(await call(() => result.current.addGroup('新','New'))).toMatchObject({ ok:false,error:'friend_data_invalid_record' });
        expect(read()).toEqual(latest);
    });
    it('keeps existing ten-event history ordering and latest valid projection', async () => {
        const data = seed(); data.interactions.a = Array.from({length:10},(_,i)=>({type:'CHATTED',timestamp:`2025-01-${String(i+1).padStart(2,'0')}T00:00:00.000Z`, legacy:i}));
        localStorage.setItem(key, JSON.stringify(data)); const { result } = hook();
        expect((await call(() => result.current.recordInteraction('a','LIKED_MOMENT'))).ok).toBe(true);
        expect(read().interactions.a).toHaveLength(10);
        expect(read().interactions.a.slice(1)).toEqual(data.interactions.a.slice(0,9));
        expect(result.current.getRecentActivity('a').text).toBe('liked your moment');
        expect(result.current.interactions.a[0]).toMatchObject({type:'LIKED_MOMENT'});
    });
    it('round-trips explicit unknown top-level and unrelated metadata after an intentional move', async () => {
        const { result } = hook();
        await call(() => result.current.setFriendGroup('a','group-b'));
        expect(read()).toEqual({ ...seed(), friendMeta: { ...seed().friendMeta, a: { ...seed().friendMeta.a, groupId: 'group-b' } } });
    });
});
