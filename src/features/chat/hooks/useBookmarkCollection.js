import { useCallback, useEffect, useState } from 'react';
import { readBookmarkCollection } from '../services/BookmarkService';
import { BOOKMARKS_KEY, LEGACY_BOOKMARKS_KEY, BOOKMARK_CHANGE_EVENT } from '../services/bookmarkAuthority';

export default function useBookmarkCollection() {
    const [bookmarks, setBookmarks] = useState(readBookmarkCollection);
    const refresh = useCallback(() => setBookmarks(readBookmarkCollection()), []);
    useEffect(() => {
        const storage = event => {
            if (event.key == null || event.key === BOOKMARKS_KEY || event.key === LEGACY_BOOKMARKS_KEY) refresh();
        };
        const visible = () => { if (document.visibilityState !== 'hidden') refresh(); };
        window.addEventListener(BOOKMARK_CHANGE_EVENT, refresh);
        window.addEventListener('storage', storage);
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', visible);
        // Recheck after installing listeners to close the render/subscription
        // gap, while avoiding a synchronous setState inside the effect.
        let active = true;
        queueMicrotask(() => { if (active) refresh(); });
        return () => {
            active = false;
            window.removeEventListener(BOOKMARK_CHANGE_EVENT, refresh);
            window.removeEventListener('storage', storage);
            window.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', visible);
        };
    }, [refresh]);
    return [bookmarks, refresh];
}
