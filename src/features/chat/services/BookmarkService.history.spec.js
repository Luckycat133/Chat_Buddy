import { beforeEach, describe, expect, it } from 'vitest';
import { addBookmark, removeBookmark, isBookmarked, readBookmarkCollection } from './BookmarkService';

const key = 'chat-buddy:message-bookmarks';
const oldKey = 'message-bookmarks';
const item = (chatId, content = 'Saved message') => ({ messageId: 'old-id', chatId, content });

describe('bookmark conversation identity', () => {
    beforeEach(() => localStorage.clear());

    it('distinguishes equal restored IDs in two separate conversations', () => {
        expect(addBookmark(item('chat-a', 'A'))).toBe(true);
        expect(addBookmark(item('chat-b', 'B'))).toBe(true);
        expect(isBookmarked('old-id', 'chat-a')).toBe(true);
        expect(isBookmarked('old-id', 'chat-b')).toBe(true);
        expect(isBookmarked('old-id', 'missing')).toBe(false);
        expect(removeBookmark('old-id', 'chat-a')).toBe(true);
        expect(readBookmarkCollection()).toMatchObject([item('chat-b', 'B')]);
    });

    it('refuses an ambiguous legacy single-ID removal without changing either record', () => {
        const raw = JSON.stringify([item('chat-a', 'first'), item('chat-b', 'second')]);
        localStorage.setItem(key, raw);
        expect(removeBookmark('old-id')).toBeNull();
        expect(localStorage.getItem(key)).toBe(raw);
    });

    it('does not overwrite an orphaned legacy bookmark with a reused message ID', () => {
        localStorage.setItem(oldKey, JSON.stringify([{ messageId: 'old-id', content: 'Legacy unlinked note' }]));
        expect(addBookmark(item('chat-a'))).toBe(true);
        expect(removeBookmark('old-id', 'chat-a')).toBe(true);
        expect(readBookmarkCollection()).toEqual([{ messageId: 'old-id', content: 'Legacy unlinked note' }]);
    });

    it('rejects a malformed new record before poisoning a readable collection', () => {
        localStorage.setItem(key, JSON.stringify([item('chat-a')]));
        const before = localStorage.getItem(key);
        expect(addBookmark({ messageId: 'bad', chatId: 'chat-a', content: null })).toBeNull();
        expect(addBookmark({ messageId: 'bad', content: 'No chat identity' })).toBeNull();
        expect(localStorage.getItem(key)).toBe(before);
    });
});
