import {findUniquePoll} from './ChatPollManager';
/** A local conversation transcript is not the internal runtime journal.
 * The full Web backup deliberately keeps its original records. These read
 * projections must not mutate the source or change any archive schema. */
const runtimeTypes = new Set(['ai_stream', 'ai_error', 'tool_event']);

export const isTranscriptMessage = message => Boolean(message && typeof message === 'object' &&
    typeof message.content === 'string' && !runtimeTypes.has(message.type));
export const isHistoryMessage = message => isTranscriptMessage(message) && !message.recalled &&
    typeof message.id === 'string' && Boolean(message.id);

export function transcriptMessages(chat) {
    return (Array.isArray(chat?.messages) ? chat.messages : []).filter(isTranscriptMessage).map(message => {
        if (!message.recalled) return message;
        // Recall leaves a tombstone, not a copy of the withdrawn body or
        // attachments. Never spread old payload/attachment fields into it.
        const { id, senderId, timestamp } = message;
        return { id, senderId, timestamp, content: '', recalled: true };
    });
}

export function historyMessageKey(chatId, messageId) {
    return JSON.stringify([chatId ?? null, messageId]);
}

/** Imported histories may reuse an ID across chats (or, in damaged archives,
 * within one chat). Do not guess which source a bookmark/result meant. */
export function resolveHistoryMessage(chats, chatId, messageId) {
    if (typeof chatId !== 'string' || !chatId || typeof messageId !== 'string' || !messageId) return null;
    const matches = (chats || []).filter(chat => chat?.id === chatId);
    if (matches.length !== 1) return null;
    const chat = matches[0];
    const messages = (Array.isArray(chat.messages) ? chat.messages : []).filter(message => message?.id === messageId);
    if (messages.length !== 1 || !isHistoryMessage(messages[0])) return null;
    return { chat, message: messages[0] };
}

/** Build exactly the requested source pairs in one pass over each
 * referenced conversation. A large shelf must not rescan an entire
 * imported history for every saved bookmark. Ambiguous/recalled rows
 * are absent just as in resolveHistoryMessage. */
export function indexHistorySources(chats, references) {
    const wanted = new Map(), chatById = new Map(), result = new Map();
    for (const ref of references || []) {
        if (typeof ref?.chatId !== 'string' || !ref.chatId ||
            typeof ref?.messageId !== 'string' || !ref.messageId) continue;
        if (!wanted.has(ref.chatId)) wanted.set(ref.chatId, new Set());
        wanted.get(ref.chatId).add(ref.messageId);
    }
    for (const chat of chats || []) {
        if (wanted.has(chat?.id)) chatById.set(chat.id, chatById.has(chat.id) ? null : chat);
    }
    for (const [chatId, ids] of wanted) {
        const chat = chatById.get(chatId);
        if (!Array.isArray(chat?.messages)) continue;
        const seen = new Set();
        for (const message of chat.messages) {
            if (!ids.has(message?.id)) continue;
            const key = historyMessageKey(chatId, message.id);
            if (seen.has(message.id)) result.delete(key);
            else if (isHistoryMessage(message)) result.set(key, { chat, message });
            seen.add(message.id);
        }
    }
    return result;
}

const labels = {
    en: { image: 'Image', audio: 'Voice message', file: 'File', sticker: 'Sticker', gift: 'Gift', red_packet: 'Red packet',
        game: 'Game', poll: 'Poll', recalled: 'Message recalled', unknown: 'Unknown', chat: 'Chat' },
    zh: { image: '图片', audio: '语音消息', file: '文件', sticker: '表情贴纸', gift: '礼物', red_packet: '红包',
        game: '游戏', poll: '投票', recalled: '消息已撤回', unknown: '未知', chat: '聊天' },
};
const locale = language => labels[language === 'zh' ? 'zh' : 'en'];

export function historySenderName(senderId, personas = [], currentUserName = 'You', language = 'en') {
    if (senderId === 'user-me') return typeof currentUserName === 'string' && currentUserName ? currentUserName : (language === 'zh' ? '你' : 'You');
    const sender = personas.find(p => p?.id === senderId);
    const names = language === 'zh' ? [sender?.name_zh, sender?.name] : [sender?.name];
    return names.find(name => typeof name === 'string' && name) || locale(language).unknown;
}

export function historyChatName(chat, personas = [], language = 'en') {
    if (typeof chat?.name === 'string' && chat.name) return chat.name;
    const participants = Array.isArray(chat?.participants) ? chat.participants : [];
    if (participants.length === 2 && participants.includes('user-me')) {
        return historySenderName(participants.find(p => p !== 'user-me'), personas, undefined, language);
    }
    return locale(language).chat;
}

/** Match the leading legacy marker (as the timeline does) instead of
 * interpreting ordinary text that merely mentions a marker as media.
 * Recognize generated file names, not their bytes. Inline image/sticker
 * payloads never enter a search result or the human-readable transcript. */
export function describeHistoryMessage(message, language = 'en', chat) {
    const l = locale(language);
    if (message?.recalled) return { text: l.recalled, kinds: [], fileNames: [] };
    const raw = typeof message?.content === 'string' ? message.content : '';
    let kind = 'text', text = raw;
    if (raw.startsWith('[IMG:')) { kind = 'image'; text = l.image; }
    else if (raw.startsWith('[VOICE:')) {
        kind = 'audio';
        const duration = /^\[VOICE:([^\]\r\n]{1,30})\]/.exec(raw)?.[1];
        text = duration ? `${l.audio} (${duration})` : l.audio;
    } else if (raw.startsWith('[FILE]')) { kind = 'file'; text = raw.slice(6).trim() || l.file; }
    else if (raw.startsWith('[STICKER:')) { kind = 'sticker'; text = l.sticker; }
    else if (raw.startsWith('[GIFT:')) {
        kind = 'gift';
        const parts = /^\[GIFT:([^:\]]{1,20}):([^:\]]{1,120}):([^\]]{1,120})\]/.exec(raw);
        text = parts ? `${l.gift}: ${language === 'zh' ? parts[2] : parts[3]}` : l.gift;
    } else if (raw.startsWith('[RED_PACKET:')) {
        kind = 'red_packet';
        const parts = /^\[RED_PACKET:([^:\]]+):([^\]]*)\]/.exec(raw);
        text = parts ? `${l.red_packet}: ${parts[1]} ${parts[2]}`.trim() : l.red_packet;
    } else if (raw.startsWith('[GAME:')) {
        kind = 'game'; text = `${l.game}: ${raw.slice(6, raw.endsWith(']') ? -1 : undefined)}`;
    } else if (raw.startsWith('[POLL:')) {
        kind = 'poll';
        const id = /^\[POLL:([^\]]+)\]/.exec(raw)?.[1];
        const candidate=findUniquePoll(chat?.polls,id);
        const poll=candidate&&(candidate.chatId==null||candidate.chatId===chat?.id)?candidate:null;
        text = typeof poll?.question === 'string' && poll.question ? `${l.poll}: ${poll.question}` : l.poll;
    }
    const fileNames = (Array.isArray(message?.generatedFiles) ? message.generatedFiles : [])
        .map(file => typeof file?.filename === 'string' ? file.filename : '').filter(Boolean);
    if (fileNames.length) text += `${text ? '\n' : ''}${l.file}: ${fileNames.join(', ')}`;
    const kinds = fileNames.length && kind !== 'file' ? [kind, 'file'] : [kind];
    return { text, kinds, fileNames };
}

export const normalizeHistoryQuery = value => String(value ?? '').trim().toLowerCase();
export const canBrowseHistory = (query, kind) => query.length >= 2 ||
    (!query && ['image', 'file', 'audio'].includes(kind));

export function historyExcerpt(text, query = '', limit = 180) {
    if (text.length <= limit) return text;
    const at = query ? text.toLowerCase().indexOf(query) : -1;
    // Include a match far beyond the first 180 characters, but keep the
    // preview bounded even for a very large restored message.
    const start = at > limit / 3 ? Math.max(0, at - Math.floor(limit / 3)) : 0;
    const end = Math.min(text.length, start + limit);
    return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

function countsById(records) {
    const counts = new Map();
    for (const row of records) if (row?.id) counts.set(row.id, (counts.get(row.id) || 0) + 1);
    return counts;
}

/** Search spans only the supplied hydrated browser-local conversations, not
 * a cloud inbox. Results carry pair identity and a bounded visible preview. */
export function searchMessageHistory(chats = [], personas = [], { query = '', kind = 'all',
    currentChatId, scope = 'all', language = 'en', currentUserName = 'You', limit = 50 } = {}) {
    query = normalizeHistoryQuery(query);
    if (!canBrowseHistory(query, kind) || (scope === 'current' && !currentChatId)) return [];
    const chatCounts = countsById(chats);
    const results = [];
    for (const chat of chats) {
        if (typeof chat?.id !== 'string' || chatCounts.get(chat.id) !== 1 ||
            (scope === 'current' && chat.id !== currentChatId) || !Array.isArray(chat.messages)) continue;
        const messageCounts = countsById(chat.messages);
        for (const message of chat.messages) {
            if (!isHistoryMessage(message) || messageCounts.get(message.id) !== 1) continue;
            const description = describeHistoryMessage(message, language, chat);
            if (kind !== 'all' && !description.kinds.includes(kind)) continue;
            const matchText = description.text.toLowerCase();
            if (query && !matchText.includes(query)) continue;
            const preview = !query && kind === 'file' && description.fileNames.length
                ? description.fileNames.join(', ') : description.text;
            results.push({
                chatId: chat.id, chatName: historyChatName(chat, personas, language), messageId: message.id,
                content: historyExcerpt(preview, query),
                senderName: historySenderName(message.senderId, personas, currentUserName, language),
                timestamp: message.timestamp,
            });
        }
    }
    const time = result => Date.parse(result.timestamp) || 0;
    return results.sort((a, b) => time(b) - time(a)).slice(0, limit);
}
