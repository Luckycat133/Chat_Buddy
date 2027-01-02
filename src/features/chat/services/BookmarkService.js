/** Browser-local bookmark collection. Preserve the existing persisted
 * record shape and old key fallback; identity is the conversation+message
 * pair, not a globally unique message ID from an imported archive. */
import { BOOKMARKS_KEY, LEGACY_BOOKMARKS_KEY, notifyBookmarksChanged } from './bookmarkAuthority.js';
import { historyMessageKey } from '../../../core/chat/MessageHistory.js';

const validId = id => typeof id === 'string' && id.length > 0;
const validStoredRow = row => row && Boolean(row.messageId) && typeof row.content === 'string';
const identity = row => historyMessageKey(row.chatId, row.messageId);

export function readBookmarkCollection() {
    try {
        const raw = localStorage.getItem(BOOKMARKS_KEY) ?? localStorage.getItem(LEGACY_BOOKMARKS_KEY);
        if (raw === null) return [];
        const rows = JSON.parse(raw);
        // Old unlinked bookmarks remain readable/removable. Their missing
        // chat ID is not a wildcard that can claim a newly created message.
        if (!Array.isArray(rows) || rows.some(row => !validStoredRow(row))) return null;
        return rows;
    } catch { return null; }
}

function writeBookmarks(rows) {
    try { localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(rows)); }
    catch { return null; }
    notifyBookmarksChanged();
    return true;
}

export function getBookmarks() { return readBookmarkCollection() ?? []; }

export function addBookmark(data) {
    if (!validStoredRow(data) || !validId(data.messageId) || !validId(data.chatId)) return null;
    const rows = readBookmarkCollection();
    if (rows === null) return null;
    if (rows.some(row => identity(row) === identity(data))) return false;
    return writeBookmarks([{ ...data, bookmarkedAt: new Date().toISOString() }, ...rows]);
}

/** The optional legacy single-ID call is accepted only when it identifies
 * one pair. Explicit null identifies a truly unlinked historical record. */
function matchingRows(rows, messageId, chatId) {
    const candidates = rows.filter(row => row.messageId === messageId &&
        (chatId === undefined || identity(row) === historyMessageKey(chatId, messageId)));
    return chatId === undefined && new Set(candidates.map(identity)).size > 1 ? null : candidates;
}

export function removeBookmark(messageId, chatId) {
    const rows = readBookmarkCollection();
    if (rows === null) return null;
    const matches = matchingRows(rows, messageId, chatId);
    if (matches === null) return null;
    if (!matches.length) return false;
    const removed = new Set(matches);
    return writeBookmarks(rows.filter(row => !removed.has(row)));
}

export function isBookmarked(messageId, chatId) {
    return Boolean(matchingRows(getBookmarks(), messageId, chatId)?.length);
}

export function toggleBookmark(data) {
    if (!validStoredRow(data) || !validId(data.messageId) || !validId(data.chatId)) return null;
    const rows = readBookmarkCollection();
    if (rows === null) return null;
    if (rows.some(row => identity(row) === identity(data))) {
        return writeBookmarks(rows.filter(row => identity(row) !== identity(data))) === null ? null : false;
    }
    return writeBookmarks([{ ...data, bookmarkedAt: new Date().toISOString() }, ...rows]);
}

export function clearAllBookmarks() { return writeBookmarks([]); }
