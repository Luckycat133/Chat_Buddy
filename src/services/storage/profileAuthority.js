/** Browser-local profile change notices contain no name, avatar or profile
 * bytes. The existing profile key remains the sole persisted record. */
export const PROFILE_KEY = 'chat-buddy-user-profile';
export const PROFILE_CHANGE_EVENT = 'chat-buddy:local-profile-changed';
export const PROFILE_CHANGE_CHANNEL = 'chat-buddy-local-profile';
export const PROFILE_CHANGE_SOURCE = globalThis.crypto?.randomUUID?.() ?? String(Math.random());

let replacementEpoch = 0;
export const profileReplacementEpoch = () => replacementEpoch;

export function receiveProfileChange(detail) {
    if (detail?.source === PROFILE_CHANGE_SOURCE) return false;
    if (detail?.invalidated === true) replacementEpoch++;
    return true;
}

export function notifyProfileChanged(invalidated = false) {
    if (invalidated) replacementEpoch++;
    const detail = { source: PROFILE_CHANGE_SOURCE, invalidated };
    try { globalThis.dispatchEvent(new CustomEvent(PROFILE_CHANGE_EVENT, { detail })); } catch { /* non-browser */ }
    if (typeof BroadcastChannel !== 'function') return;
    try {
        const channel = new BroadcastChannel(PROFILE_CHANGE_CHANNEL);
        channel.postMessage(detail);
        channel.close();
    } catch { /* storage/focus refresh remain available */ }
}
