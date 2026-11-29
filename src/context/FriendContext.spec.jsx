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
