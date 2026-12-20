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
    return (
        prevMsg.id === nextMsg.id &&
        prevMsg.type === nextMsg.type &&
        prevMsg.status === nextMsg.status &&
        prevMsg.content === nextMsg.content &&
        prevMsg.timestamp === nextMsg.timestamp &&
        prevMsg.editedAt === nextMsg.editedAt &&
        prevMsg.recalled === nextMsg.recalled &&
        prevMsg.quotedMessageId === nextMsg.quotedMessageId &&
        areStringArraysEqual(prevMsg.readBy, nextMsg.readBy) &&
        prevMsg.generatedFiles === nextMsg.generatedFiles &&
        prevMsg.attachments === nextMsg.attachments &&
        areReactionsEqual(prevMsg.reactions, nextMsg.reactions)
    );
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
        prev.chat?.polls === next.chat?.polls &&
        prev.currentUser === next.currentUser &&
        prev.personas === next.personas &&
        prev.onContextMenu === next.onContextMenu &&
        prev.onVotePoll === next.onVotePoll &&
        prev.onMentionClick === next.onMentionClick &&
        prev.highlightedMessageId === next.highlightedMessageId &&
        prev.language === next.language
    );
}
