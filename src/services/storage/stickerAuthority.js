/** The original browser-local sticker preference key is the sole durable
 * record. Notifications contain neither sticker data nor chat/account ids. */
export const STICKER_KEY = 'chat-buddy-stickers';
export const STICKER_EVENT = 'chat-buddy:local-stickers-changed';
export const STICKER_CHANNEL = 'chat-buddy-local-stickers';
const source = globalThis.crypto?.randomUUID?.() ?? String(Math.random());
let epoch = 0;
export const stickerEpoch = () => epoch;
export function receiveStickerChange(detail) {
    if (detail?.source === source) return false;
    if (detail?.invalidated === true) epoch++;
    return true;
}
export function notifyStickerChanged(invalidated = false) {
    if (invalidated) epoch++;
    const detail = { source, invalidated };
    try { globalThis.dispatchEvent(new CustomEvent(STICKER_EVENT,{detail})); } catch { /* non-browser */ }
    if (typeof BroadcastChannel !== 'function') return;
    try {
        const channel = new BroadcastChannel(STICKER_CHANNEL);
        channel.postMessage(detail);
        channel.close();
    } catch { /* storage and focus refresh remain available */ }
}
