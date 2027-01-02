/**
 * Chat History Export Service
 * T07: Chat History Export feature
 *
 * Supports TXT, JSON, and HTML export formats
 */

import { describeHistoryMessage, historyChatName, historySenderName, transcriptMessages } from '../../../core/chat/MessageHistory';

const exportLabels = language => language === 'zh' ? {
    chat: '聊天记录', date: '导出日期', participants: '参与者', total: '消息数量', end: '导出结束', footer: '来自 Chat Buddy',
} : {
    chat: 'Chat Export', date: 'Export Date', participants: 'Participants', total: 'Total Messages', end: 'End of Export', footer: 'Exported from Chat Buddy',
};

const dateLabel = (value, language) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString(language === 'zh' ? 'zh-CN' : 'en-US') : '';
};

/**
 * Export chat history as TXT format
 * @param {Object} chat - Chat object with messages
 * @param {Array} personas - List of personas for name resolution
 * @param {string} currentUserName - Current user's name
 * @returns {string} TXT content
 */
export function exportAsTXT(chat, personas, currentUserName = 'You', language = 'en') {
    const getSenderName = senderId => historySenderName(senderId, personas, currentUserName, language);
    const messages = transcriptMessages(chat);
    const participants = Array.isArray(chat.participants) ? chat.participants : [];
    const name = historyChatName(chat, personas, language);
    const labels = exportLabels(language);

    let content = `========================================\n`;
    content += `${labels.chat}: ${name}\n`;
    content += `${labels.date}: ${dateLabel(Date.now(), language)}\n`;
    content += `${labels.participants}: ${participants.map(getSenderName).join(', ')}\n`;
    content += `${labels.total}: ${messages.length}\n`;
    content += `========================================\n\n`;

    messages.forEach(msg => {
        const sender = getSenderName(msg.senderId);
        const time = dateLabel(msg.timestamp, language);
        content += `[${time}] ${sender}:\n${describeHistoryMessage(msg, language, chat).text}\n\n`;
    });

    content += `========================================\n`;
    content += `${labels.end}\n`;
    content += `========================================\n`;

    return content;
}

/**
 * Export chat history as JSON format
 * @param {Object} chat - Chat object with messages
 * @param {Array} personas - List of personas for name resolution
 * @returns {string} JSON content
 */
export function exportAsJSON(chat, personas, currentUserName = 'You', language = 'en') {
    const getSenderName = senderId => historySenderName(senderId, personas, currentUserName, language);
    const messages = transcriptMessages(chat);
    const participants = Array.isArray(chat.participants) ? chat.participants : [];
    const name = historyChatName(chat, personas, language);

    const exportData = {
        exportInfo: {
            chatName: name,
            exportDate: new Date().toISOString(),
            totalMessages: messages.length,
            participants: participants.map(p => ({
                id: p,
                name: getSenderName(p)
            }))
        },
        chat: {
            id: chat.id,
            name,
            createdAt: chat.createdAt,
            participants,
            messages: messages.map(msg => ({
                ...msg,
                senderName: getSenderName(msg.senderId)
            }))
        }
    };

    return JSON.stringify(exportData, null, 2);
}

/**
 * Export chat history as HTML format
 * @param {Object} chat - Chat object with messages
 * @param {Array} personas - List of personas for name resolution
 * @param {string} currentUserName - Current user's name
 * @returns {string} HTML content
 */
export function exportAsHTML(chat, personas, currentUserName = 'You', language = 'en') {
    const getSenderName = senderId => historySenderName(senderId, personas, currentUserName, language);
    const messages = transcriptMessages(chat);
    const participants = Array.isArray(chat.participants) ? chat.participants : [];
    const name = historyChatName(chat, personas, language);
    const labels = exportLabels(language);
    const getAvatar = (senderId) => {
        if (senderId === 'user-me') return '';
        const persona = personas.find(p => p.id === senderId);
        return persona?.avatar || '';
    };

    const escapeHTML = (str) => {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    };

    const sanitizeAvatarUrl = (url) => {
        const value = String(url || '').trim();
        if (!value) return '';
        if (/^https?:\/\//i.test(value)) return escapeHTML(value);
        if (/^data:image\//i.test(value)) return escapeHTML(value);
        return '';
    };

    const messagesHTML = messages.map(msg => {
        const isMe = msg.senderId === 'user-me';
        const sender = getSenderName(msg.senderId);
        const avatar = getAvatar(msg.senderId);
        const safeSender = escapeHTML(sender);
        const safeAvatar = sanitizeAvatarUrl(avatar);
        const avatarPlaceholder = escapeHTML(sender?.charAt(0) || '?');
        const time = dateLabel(msg.timestamp, language);
        const content = escapeHTML(describeHistoryMessage(msg, language, chat).text).replace(/\n/g, '<br>');

        return `
        <div class="message ${isMe ? 'message-me' : 'message-other'}">
            <div class="message-avatar">
                ${safeAvatar ? `<img src="${safeAvatar}" alt="${safeSender}">` : `<div class="avatar-placeholder">${avatarPlaceholder}</div>`}
            </div>
            <div class="message-content">
                <div class="message-header">
                    <span class="sender">${safeSender}</span>
                    <span class="time">${time}</span>
                </div>
                <div class="message-body">${content}</div>
            </div>
        </div>`;
    }).join('');

    return `<!DOCTYPE html>
<html lang="${language === 'zh' ? 'zh' : 'en'}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${labels.chat} - ${escapeHTML(name)}</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            padding: 20px;
        }
        .container {
            max-width: 800px;
            margin: 0 auto;
            background: white;
            border-radius: 16px;
            box-shadow: 0 20px 60px rgba(0,0,0,0.3);
            overflow: hidden;
        }
        .header {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
            padding: 30px;
            text-align: center;
        }
        .header h1 { font-size: 24px; margin-bottom: 8px; }
        .header p { opacity: 0.9; font-size: 14px; }
        .chat-info {
            padding: 20px 30px;
            background: #f8f9fa;
            border-bottom: 1px solid #e9ecef;
        }
        .chat-info p { margin: 4px 0; color: #6c757d; font-size: 14px; }
        .messages {
            padding: 20px;
            display: flex;
            flex-direction: column;
            gap: 16px;
        }
        .message {
            display: flex;
            gap: 12px;
            max-width: 80%;
        }
        .message-me {
            flex-direction: row-reverse;
            margin-left: auto;
        }
        .message-avatar {
            width: 40px;
            height: 40px;
            border-radius: 50%;
            overflow: hidden;
            flex-shrink: 0;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
        }
        .message-avatar img { width: 100%; height: 100%; object-fit: cover; }
        .avatar-placeholder {
            width: 100%;
            height: 100%;
            display: flex;
            align-items: center;
            justify-content: center;
            color: white;
            font-weight: bold;
            font-size: 16px;
        }
        .message-content {
            background: #f1f3f4;
            padding: 12px 16px;
            border-radius: 18px;
            border-top-left-radius: 4px;
        }
        .message-me .message-content {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
            border-top-left-radius: 18px;
            border-top-right-radius: 4px;
        }
        .message-header {
            display: flex;
            align-items: center;
            gap: 8px;
            margin-bottom: 4px;
        }
        .message-me .message-header { flex-direction: row-reverse; }
        .sender {
            font-weight: 600;
            font-size: 13px;
            color: #667eea;
        }
        .message-me .sender { color: rgba(255,255,255,0.9); }
        .time {
            font-size: 11px;
            color: #9aa0a6;
        }
        .message-me .time { color: rgba(255,255,255,0.7); }
        .message-body {
            font-size: 14px;
            line-height: 1.5;
            word-wrap: break-word;
        }
        .footer {
            text-align: center;
            padding: 20px;
            color: #9aa0a6;
            font-size: 12px;
            border-top: 1px solid #e9ecef;
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>${escapeHTML(name)}</h1>
            <p>${language === 'zh' ? labels.date : 'Exported on'} ${dateLabel(Date.now(), language)}</p>
        </div>
        <div class="chat-info">
            <p><strong>${labels.participants}:</strong> ${participants.map((pid) => escapeHTML(getSenderName(pid))).join(', ')}</p>
            <p><strong>${labels.total}:</strong> ${messages.length}</p>
        </div>
        <div class="messages">
            ${messagesHTML}
        </div>
        <div class="footer">
            ${labels.footer}
        </div>
    </div>
</body>
</html>`;
}

/**
 * Download content as a file
 * @param {string} content - File content
 * @param {string} filename - Filename
 * @param {string} mimeType - MIME type
 */
export function downloadFile(content, filename, mimeType = 'text/plain') {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    let link, attached = false;
    try {
        link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        attached = true;
        link.click();
    } finally {
        try { if (attached) document.body.removeChild(link); }
        finally { URL.revokeObjectURL(url); }
    }
}

/**
 * Main export function
 * @param {Object} chat - Chat object
 * @param {Array} personas - List of personas
 * @param {string} format - Export format (txt, json, html)
 * @param {string} currentUserName - Current user's name
 */
export function exportChat(chat, personas, format = 'txt', currentUserName = 'You', language = 'en') {
    const timestamp = new Date().toISOString().slice(0, 10);
    const safeChatName = historyChatName(chat, personas, language).replace(/[^a-z0-9\u4e00-\u9fa5]/gi, '_');

    switch (format.toLowerCase()) {
        case 'txt':
            downloadFile(
                exportAsTXT(chat, personas, currentUserName, language),
                `${safeChatName}_${timestamp}.txt`,
                'text/plain;charset=utf-8'
            );
            break;
        case 'json':
            downloadFile(
                exportAsJSON(chat, personas, currentUserName, language),
                `${safeChatName}_${timestamp}.json`,
                'application/json;charset=utf-8'
            );
            break;
        case 'html':
            downloadFile(
                exportAsHTML(chat, personas, currentUserName, language),
                `${safeChatName}_${timestamp}.html`,
                'text/html;charset=utf-8'
            );
            break;
        default:
            throw new Error(`Unsupported export format: ${format}`);
    }
}
