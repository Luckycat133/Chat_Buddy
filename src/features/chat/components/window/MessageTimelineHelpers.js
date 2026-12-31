export function areStringArraysEqual(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

export function areReactionsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    if (Array.isArray(a) || Array.isArray(b)) return areStringArraysEqual(a, b);
    if (typeof a !== 'object' || typeof b !== 'object') return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i += 1) {
        const key = keysA[i];
        if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
        if (!areStringArraysEqual(a[key], b[key])) return false;
    }
    return true;
}

export function personaName(persona, language) {
    return language === 'zh' ? (persona?.name_zh || persona?.name) : persona?.name;
}

export function buildMentionParticipants(chatParticipants, currentUser, personas) {
    return chatParticipants?.map((pid) => (
        pid === 'user-me' ? currentUser : personas?.find((persona) => persona.id === pid)
    )).filter(Boolean) || [];
}

export function buildStreamingAIIds(messages) {
    return new Set(
        (messages || [])
            .filter((message) => message.type === 'ai_stream')
            .map((message) => message.senderId)
    );
}

export function buildMessagesById(messages) {
    const map = new Map();
    const list = messages || [];
    for (let i = 0; i < list.length; i += 1) {
        const m = list[i];
        if (m?.id) map.set(m.id, m);
    }
    return map;
}

export function buildPinnedMessageIds(pinnedMessages) {
    return new Set(pinnedMessages || []);
}

export function areMessageFieldsEqual(prevMsg, nextMsg) {
    if (prevMsg === nextMsg) return true;
    if (!prevMsg || !nextMsg) return false;
    // The context-menu callback receives the complete message record. Keep
    // unknown/new metadata observable as well as the fields rendered today.
    const keys = new Set([...Object.keys(prevMsg), ...Object.keys(nextMsg)]);
    for (const key of keys) {
        if (key === 'readBy') {
            if (!areStringArraysEqual(prevMsg[key], nextMsg[key])) return false;
        } else if (key === 'reactions') {
            if (!areReactionsEqual(prevMsg[key], nextMsg[key])) return false;
        } else if (prevMsg[key] !== nextMsg[key]) {
            return false;
        }
    }
    return true;
}

export function areMessageItemPropsEqual(prev, next) {
    const prevPinned = Boolean(prev.isPinned ?? prev.msg?.pinned);
    const nextPinned = Boolean(next.isPinned ?? next.msg?.pinned);

    const messageAndLayoutEqual =
        prev.prevTimestamp === next.prevTimestamp &&
        prev.quotedMsg === next.quotedMsg &&
        prevPinned === nextPinned &&
        areMessageFieldsEqual(prev.msg, next.msg);

    if (!messageAndLayoutEqual) return false;

    return (
        prev.chat?.id === next.chat?.id &&
        prev.chat?.polls === next.chat?.polls &&
        prev.mentionParticipants === next.mentionParticipants &&
        prev.currentUser === next.currentUser &&
        prev.personas === next.personas &&
        prev.onContextMenu === next.onContextMenu &&
        prev.onVotePoll === next.onVotePoll &&
        prev.onMentionClick === next.onMentionClick &&
        prev.setMessageRef === next.setMessageRef &&
        prev.setLightboxImage === next.setLightboxImage &&
        (prev.highlightedMessageId === prev.msg.id) === (next.highlightedMessageId === next.msg.id) &&
        prev.language === next.language
    );
}
