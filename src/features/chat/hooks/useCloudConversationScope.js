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
function accountIdentity() {
    const backend = configuredCloudBaseUrl();
    const { accountId, actorId, accessToken, refreshToken } = loadTokensForBase(backend);
    return accountId && actorId && (accessToken || refreshToken) ? [backend, accountId, actorId] : null;
}

export function readCloudAccountScope() {
    const identity = accountIdentity();
    return identity ? 'cloud-account:v1:' + JSON.stringify(identity) : null;
}

export function readCloudConversationScope(conversationId) {
    const identity = accountIdentity();
    // Preserve the existing conversation/draft key format exactly.
    return identity && conversationId ? 'cloud:v1:' + JSON.stringify([...identity, conversationId]) : null;
}

function subscribe(listener) {
    globalThis.addEventListener(cloudAccountChangedEvent, listener);
    return () => globalThis.removeEventListener(cloudAccountChangedEvent, listener);
}

export function useCloudConversationScope(conversationId) {
    const getSnapshot = useCallback(() => readCloudConversationScope(conversationId), [conversationId]);
    return useSyncExternalStore(subscribe, getSnapshot, () => null);
}


export function useCloudAccountScope() {
    return useSyncExternalStore(subscribe, readCloudAccountScope, () => null);
}
