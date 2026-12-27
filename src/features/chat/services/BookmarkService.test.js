import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addBookmark, getBookmarks, removeBookmark, toggleBookmark } from './BookmarkService';

const oldKey = 'message-bookmarks';
const key = 'chat-buddy:message-bookmarks';
const item = id => ({ messageId: id, chatId: 'chat-' + id, content: 'Note ' + id });
const saved = [item('a'), { ...item('b'), extra: 'keep' }];
const original = JSON.stringify(saved, null, 2);

describe('local bookmark collection', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

  it('creates the missing collection and preserves duplicate / missing results', () => {
    expect(addBookmark(item('c'))).toBe(true);
    const first = localStorage.getItem(key);
    expect(addBookmark(item('c'))).toBe(false);
    expect(removeBookmark('b')).toBe(false);
    expect(localStorage.getItem(key)).toBe(first);
    expect(getBookmarks()[0]).toMatchObject(item('c'));
  });

  it('keeps legacy rows, but never revives them after the current shelf becomes empty', () => {
    localStorage.setItem(oldKey, original);
    expect(addBookmark(item('c'))).toBe(true);
    expect(getBookmarks().slice(1)).toEqual(saved);
    for (const id of ['c', 'b', 'a']) expect(removeBookmark(id)).toBe(true);
    expect(getBookmarks()).toEqual([]);
    expect(localStorage.getItem(key)).toBe('[]');
    expect(localStorage.getItem(oldKey)).toBe(original);
  });

  it.each([key, oldKey])('never replaces %s after a single failed read', source => {
    localStorage.setItem(source, original);
    const read = localStorage.getItem.bind(localStorage);
    const failure = vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
      if (name !== source) return read(name);
      failure.mockRestore();
      throw new Error('unavailable');
    });
    expect(addBookmark(item('c'))).toBeNull();
    expect(localStorage.getItem(source)).toBe(original);
    if (source === oldKey) expect(localStorage.getItem(key)).toBeNull();
    expect(addBookmark(item('c'))).toBe(true);
    expect(getBookmarks().slice(1)).toEqual(saved);
  });

  it.each(['[', 'null', '{}', '[null]'])('does not use a valid legacy copy to hide unreadable primary %s', broken => {
    localStorage.setItem(key, broken);
    localStorage.setItem(oldKey, original);
    expect(addBookmark(item('c'))).toBeNull();
    expect(removeBookmark('a')).toBeNull();
    expect(toggleBookmark(item('b'))).toBeNull();
    expect(localStorage.getItem(key)).toBe(broken);
    expect(localStorage.getItem(oldKey)).toBe(original);
  });

  it('does not shadow an unreadable legacy shelf when the current key is absent', () => {
    localStorage.setItem(oldKey, '[');
    expect(addBookmark(item('c'))).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    expect(localStorage.getItem(oldKey)).toBe('[');
  });

  it('reports write failures without a false success or altering previous bytes', () => {
    localStorage.setItem(key, original);
    const full = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(addBookmark(item('c'))).toBeNull();
    expect(removeBookmark('a')).toBeNull();
    expect(toggleBookmark(item('a'))).toBeNull();
    expect(toggleBookmark(item('c'))).toBeNull();
    expect(localStorage.getItem(key)).toBe(original);
    full.mockRestore();
    expect(toggleBookmark(item('a'))).toBe(false);
    expect(getBookmarks()).toEqual([saved[1]]);
    expect(toggleBookmark(item('c'))).toBe(true);
    expect(getBookmarks().map(row => row.messageId)).toEqual(['c', 'b']);
  });
});
