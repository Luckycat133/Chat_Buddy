import { withLocalDataMutation } from '../../../config/localBackupStore.js';

export const BOOKMARKS_KEY = 'chat-buddy:message-bookmarks';
export const LEGACY_BOOKMARKS_KEY = 'message-bookmarks';
export const BOOKMARK_CHANGE_EVENT = 'chat-buddy:bookmarks-changed';
const BOOKMARK_LOCK = 'chat-buddy:bookmark-collection';
let localQueue = Promise.resolve();

/** Browser mutations reserve the shared maintenance permit and serialize
 * read/modify/write against other cooperating tabs. Older browsers retain
 * the same-tab queue; they do not have cross-tab compare-and-swap. */
export function withBookmarkMutation(work) {
    return withLocalDataMutation(() => {
        const locks = globalThis.navigator?.locks;
        if (typeof locks?.request === 'function') return locks.request(BOOKMARK_LOCK, work);
        const pending = localQueue.catch(() => {}).then(work);
        localQueue = pending.catch(() => {});
        return pending;
    });
}

export function notifyBookmarksChanged() {
    try { globalThis.dispatchEvent(new Event(BOOKMARK_CHANGE_EVENT)); } catch { /* non-browser */ }
}
