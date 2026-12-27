/**
 * Bookmark Service - Manages message bookmarks
 * T07: Message Feature Enhancement
 */
const LEGACY_KEY = 'message-bookmarks';
const BOOKMARKS_KEY = 'chat-buddy:message-bookmarks';

// Replacing a whole shelf requires distinguishing absence from a failed read.
// Keep this stricter contract local: the general storage helper is best-effort.
export function readBookmarkCollection() {
    try {
        const raw = localStorage.getItem(BOOKMARKS_KEY) ?? localStorage.getItem(LEGACY_KEY);
        if (raw === null) return [];
        const rows = JSON.parse(raw);
        if (!Array.isArray(rows) || rows.some(row => !row?.messageId || typeof row.content !== 'string')) {
            return null;
        }
        return rows;
    } catch {
        return null;
    }
}

function writeBookmarks(rows) {
    try {
        localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(rows));
        return true;
    } catch {
        return null;
    }
}

/**
 * Get all bookmarked messages
 * @returns {Array} Array of bookmarked messages
 */
export function getBookmarks() {
    return readBookmarkCollection() ?? [];
}

/**
 * Add a message to bookmarks
 * @param {Object} bookmarkData - Bookmark data
 * @param {string} bookmarkData.messageId - Message ID
 * @param {string} bookmarkData.chatId - Chat ID
 * @param {string} bookmarkData.content - Message content
 * @param {string} bookmarkData.senderId - Sender ID
 * @param {string} bookmarkData.senderName - Sender name
 * @param {string} bookmarkData.chatName - Chat name
 * @returns {boolean|null} True if added, false if duplicate, null on storage failure.
 */
export function addBookmark(bookmarkData) {
    const bookmarks = readBookmarkCollection();
    if (bookmarks === null) return null;

    // Check if already bookmarked
    if (bookmarks.some(b => b.messageId === bookmarkData.messageId)) {
        return false;
    }

    const newBookmark = {
        ...bookmarkData,
        bookmarkedAt: new Date().toISOString()
    };

    return writeBookmarks([newBookmark, ...bookmarks]);
}

/**
 * Remove a message from bookmarks
 * @param {string} messageId - Message ID to remove
 * @returns {boolean|null} True if removed, false if absent, null on storage failure.
 */
export function removeBookmark(messageId) {
    const bookmarks = readBookmarkCollection();
    if (bookmarks === null) return null;
    const filtered = bookmarks.filter(b => b.messageId !== messageId);

    if (filtered.length === bookmarks.length) {
        return false; // Not found
    }

    return writeBookmarks(filtered);
}

/**
 * Check if a message is bookmarked
 * @param {string} messageId - Message ID to check
 * @returns {boolean} Is bookmarked
 */
export function isBookmarked(messageId) {
    const bookmarks = getBookmarks();
    return bookmarks.some(b => b.messageId === messageId);
}

/**
 * Toggle bookmark status for a message
 * @param {Object} bookmarkData - Bookmark data
 * @returns {boolean|null} New bookmark status, or null on storage failure.
 */
export function toggleBookmark(bookmarkData) {
    const bookmarks = readBookmarkCollection();
    if (bookmarks === null) return null;
    if (bookmarks.some(b => b.messageId === bookmarkData.messageId)) {
        return removeBookmark(bookmarkData.messageId) === null ? null : false;
    }
    return addBookmark(bookmarkData);
}

/**
 * Clear all bookmarks
 */
export function clearAllBookmarks() {
    writeBookmarks([]);
}
