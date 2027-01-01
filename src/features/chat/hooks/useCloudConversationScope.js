import { useCallback, useSyncExternalStore } from 'react';
import {
    cloudAccountChangedEvent, configuredCloudBaseUrl, loadTokensForBase,
} from '../../../api/cloud-session';

/**
 * Cloud conversation IDs can be shared between humans and even between
 * backend fixtures. Only a known account/actor on its own configured backend
 * may restore a cloud draft. Legacy unscoped draft keys have no trustworthy
 * owner and are deliberately not adopted or deleted here.
 */
export function readCloudConversationScope(conversationId) {
    if (!conversationId) return null;
    const backend = configuredCloudBaseUrl();
    const { accountId, actorId, accessToken, refreshToken } = loadTokensForBase(backend);
    if (!accountId || !actorId || (!accessToken && !refreshToken)) return null;
    return 'cloud:v1:' + JSON.stringify([backend, accountId, actorId, conversationId]);
}

function subscribe(listener) {
    globalThis.addEventListener(cloudAccountChangedEvent, listener);
    return () => globalThis.removeEventListener(cloudAccountChangedEvent, listener);
}

export function useCloudConversationScope(conversationId) {
    const getSnapshot = useCallback(() => readCloudConversationScope(conversationId), [conversationId]);
    return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
