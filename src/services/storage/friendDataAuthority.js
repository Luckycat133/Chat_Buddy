/** One browser-local friend-data record. Change notices never include remarks,
 * group names, histories or other stored data. */
export const FRIEND_DATA_KEY = 'chat-buddy-friend-data';
export const FRIEND_DATA_CHANGE = 'chat-buddy:local-friend-data-changed';
export const FRIEND_DATA_CHANNEL = 'chat-buddy-local-friend-data';
const source = globalThis.crypto?.randomUUID?.() ?? String(Math.random());
let epoch = 0;
export const friendDataEpoch = () => epoch;

export function receiveFriendDataChange(detail) {
    if (detail?.source === source) return false;
    if (detail?.invalidated === true) epoch++;
    return true;
}

export function notifyFriendDataChanged(invalidated = false) {
    if (invalidated) epoch++;
    const detail = { source, invalidated };
    try { globalThis.dispatchEvent(new CustomEvent(FRIEND_DATA_CHANGE, { detail })); } catch { /* non-browser */ }
    if (typeof BroadcastChannel !== 'function') return;
    try {
        const channel = new BroadcastChannel(FRIEND_DATA_CHANNEL);
        channel.postMessage(detail);
        channel.close();
    } catch { /* storage and focus refresh remain available */ }
}
