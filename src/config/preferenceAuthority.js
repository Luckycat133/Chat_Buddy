/** The existing three portable presentation keys remain the only durable
 * authority. Notifications include no content, profile or account values. */
export const UI_LANGUAGE_KEY = 'chat-buddy-lang';
export const AI_LANGUAGE_KEY = 'chat-buddy-ai-lang';
export const THEME_KEY = 'chat-buddy-theme';
export const PREFERENCE_KEYS = [UI_LANGUAGE_KEY,AI_LANGUAGE_KEY,THEME_KEY];
export const PREFERENCE_EVENT = 'chat-buddy:presentation-preferences-changed';
export const PREFERENCE_CHANNEL = 'chat-buddy-presentation-preferences';
const source = globalThis.crypto?.randomUUID?.() ?? String(Math.random());
let epoch=0;
export const preferenceEpoch=()=>epoch;
export function receivePreferenceChange(detail) {
    if(detail?.source===source)return false;
    if(detail?.invalidated===true)epoch++;
    return true;
}
export function notifyPreferencesChanged(invalidated=false) {
    if(invalidated)epoch++;
    const detail={source,invalidated};
    try {globalThis.dispatchEvent(new CustomEvent(PREFERENCE_EVENT,{detail}));}catch{/* non-browser */}
    if(typeof BroadcastChannel!=='function')return;
    try {
        const channel=new BroadcastChannel(PREFERENCE_CHANNEL);
        channel.postMessage(detail);channel.close();
    }catch{/* native storage and focus refresh remain available */}
}
