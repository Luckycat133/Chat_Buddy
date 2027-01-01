/** Local assistant registry notification. No name, prompt, avatar, or
 * conversation content leaves the tab; the identifier only invalidates an
 * already-owned local projection in cooperating same-origin tabs. */
export const AGENT_CHANGE_EVENT = 'chat-buddy:local-agents-changed';
export const AGENT_CHANGE_CHANNEL = 'chat-buddy-local-agents';
export const AGENT_CHANGE_SOURCE = globalThis.crypto?.randomUUID?.() ?? String(Math.random());
export const LOCAL_CUSTOM_PERSONAS_KEY = 'chat-buddy-custom-personas';

export function notifyAgentsChanged(id = null) {
    const detail = { id: typeof id === 'string' ? id : null, source: AGENT_CHANGE_SOURCE };
    try { globalThis.dispatchEvent(new CustomEvent(AGENT_CHANGE_EVENT, { detail })); } catch { /* non-browser */ }
    if (typeof BroadcastChannel !== 'function') return;
    try {
        const channel = new BroadcastChannel(AGENT_CHANGE_CHANNEL);
        channel.postMessage(detail);
        channel.close();
    } catch { /* focus/read refresh remains available */ }
}
