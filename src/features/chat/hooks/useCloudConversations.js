/** The actual /chats landing catalog uses this scoped session, rather than
 * a second unscoped list hook. No legacy/local chat state is touched. */
import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { cloudEnabled } from '../../../api/cloud-adapter';
import { useCloudAccountScope } from './useCloudConversationScope';
import { CATALOG_POLL_MS, createConversationCatalog } from './cloudConversationCatalog';

export function useCloudConversations() {
    const enabled = cloudEnabled();
    const scope = useCloudAccountScope();
    const store = useMemo(() => createConversationCatalog(scope, enabled), [scope, enabled]);
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

    useLayoutEffect(() => {
        store.connect();
        return () => store.disconnect();
    }, [store]);

    useEffect(() => {
        if (!enabled) return undefined;
        let cancelled = false;
        queueMicrotask(() => { if (!cancelled) void store.start(); });
        const timer = setInterval(() => store.poll(), CATALOG_POLL_MS);
        const visibility = () => store.poll(true);
        const focus = () => store.poll();
        document.addEventListener('visibilitychange', visibility);
        globalThis.addEventListener('focus', focus);
        return () => {
            cancelled = true;
            clearInterval(timer);
            document.removeEventListener('visibilitychange', visibility);
            globalThis.removeEventListener('focus', focus);
        };
    }, [enabled, store]);

    return {
        ...state,
        refetch: store.refresh, initialize: store.initialize,
        next: store.next, previous: store.previous, latest: store.latest,
    };
}
