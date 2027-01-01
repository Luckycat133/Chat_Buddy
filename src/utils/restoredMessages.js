export const MAX_MESSAGE_SEQUENCE = 2147483647;

export function readRestoredCursor(search) {
    const values = search.getAll('restoredFrom');
    if (!values.length) return { kind: 'live' };
    if (values.length !== 1 || !/^\d+$/.test(values[0])) return { kind: 'invalid' };
    const cursor = Number(values[0]);
    return Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= MAX_MESSAGE_SEQUENCE
        ? { kind: 'restored', cursor } : { kind: 'invalid' };
}

/** Reopened private conversations expose their entire retained history.
 * Read from zero without changing the older positive-only merge receipt.
 * A live append, in contrast, starts at the first actually inserted row. */
export function restoredConversationPath(receipt, conversationId) {
    if (!receipt?.affectedConversationIds?.includes(conversationId)) return null;
    const cursor = receipt.restoredConversationIds?.includes(conversationId)
        ? 0 : receipt.affectedConversationStarts?.[conversationId];
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > MAX_MESSAGE_SEQUENCE) return null;
    return `/chats/${encodeURIComponent(conversationId)}?restoredFrom=${cursor}`;
}
