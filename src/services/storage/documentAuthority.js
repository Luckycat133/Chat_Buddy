// Internal browser-local authority receipt. It is deliberately outside the
// exported chat-buddy prefix and never contains user data.
export const DOCUMENT_MIGRATION_KEY = '__chat_buddy_document_migration_v1';
export const DOCUMENTS_KEY = 'chat-buddy-documents';
export const DOCUMENT_INDEX_KEY = 'chat-buddy-rag-index';
export const DOCUMENT_CHANGE_EVENT = 'chat-buddy:local-documents-changed';
export const DOCUMENT_CHANGE_CHANNEL = 'chat-buddy-local-documents';
export const DOCUMENT_CHANGE_SOURCE = globalThis.crypto?.randomUUID?.() ?? String(Math.random());

export function notifyDocumentsChanged(sameTab = true) {
    if (sameTab) {
        try { globalThis.dispatchEvent(new Event(DOCUMENT_CHANGE_EVENT)); } catch { /* non-browser */ }
    }
    if (typeof BroadcastChannel !== 'function') return;
    try {
        const channel = new BroadcastChannel(DOCUMENT_CHANGE_CHANNEL);
        channel.postMessage({ source: DOCUMENT_CHANGE_SOURCE }); // no document text or metadata
        channel.close();
    } catch { /* focus refresh remains available */ }
}
