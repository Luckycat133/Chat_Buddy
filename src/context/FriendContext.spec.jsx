import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { FriendProvider, useFriend } from './FriendContext';

it('persists batched metadata edits without losing legacy fields or other friends', () => {
    const key = 'chat-buddy-friend-data';
    const other = { pinned: true };
    localStorage.setItem(key, JSON.stringify({ friendMeta: { a: { legacy: 42 }, b: other } }));
    try {
        const { result } = renderHook(useFriend, { wrapper: FriendProvider });
        act(() => {
            result.current.toggleStar('a');
            result.current.togglePinned('a');
            result.current.toggleStar('a');
            result.current.setRemark('a', 'r'.repeat(30));
            result.current.setSignature('a', 's'.repeat(60));
            result.current.setFriendGroup('a', 'friends');
            result.current.toggleStar('c');
        });
        expect(JSON.parse(localStorage.getItem(key)).friendMeta).toEqual({
            a: {
                legacy: 42, starred: false, pinned: true, remark: 'r'.repeat(20),
                signature: 's'.repeat(50), groupId: 'friends',
            },
            b: other,
            c: { starred: true },
        });
    } finally {
        localStorage.removeItem(key);
    }
});

it('preserves displayed groups and unrelated assignments on legacy records without groups', () => {
    const key = 'chat-buddy-friend-data';
    const friendMeta = {
        a: { groupId: 'group-anime', legacy: 42 },
        b: { groupId: 'group-study', pinned: true },
    };
    const seed = JSON.stringify({ friendMeta });
    try {
        for (const op of ['add', 'rename', 'delete']) {
            localStorage.setItem(key, seed);
            const { result, unmount } = renderHook(useFriend, { wrapper: FriendProvider });
            const [first, second] = result.current.groups;
            act(() => {
                if (op === 'add') result.current.addGroup('新组', 'New');
                if (op === 'rename') result.current.updateGroup(first.id, { name: '新名' });
                if (op === 'delete') result.current.deleteGroup(first.id);
            });
            const { groups, friendMeta: saved } = JSON.parse(localStorage.getItem(key));
            if (op === 'add') {
                expect(groups.slice(0, 2)).toEqual([first, second]);
                expect(groups.map(g => g.name)).toEqual([first.name, second.name, '新组']);
            }
            if (op === 'rename') expect(groups).toEqual([{ ...first, name: '新名' }, second]);
            if (op === 'delete') expect(groups).toEqual([second]);
            expect(saved).toEqual(op === 'delete'
                ? { ...friendMeta, a: { ...friendMeta.a, groupId: null } }
                : friendMeta);
            expect(result.current.getFriendGroup('b')).toEqual(second);
            unmount();
        }
        localStorage.setItem(key, JSON.stringify({ groups: [] }));
        const { result } = renderHook(useFriend, { wrapper: FriendProvider });
        act(() => { result.current.addGroup('唯一组', 'Only'); });
        expect(JSON.parse(localStorage.getItem(key)).groups.map(g => g.name)).toEqual(['唯一组']);
    } finally {
        localStorage.removeItem(key);
    }
});
