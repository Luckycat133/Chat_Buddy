import React, { useRef, useEffect, useCallback, useState, lazy, Suspense, useMemo, memo } from 'react';
import { cn } from '../../../../utils/cn';
import MessageTimeSeparator from '../MessageTimeSeparator';
import { shouldShowTimeSeparator } from '../../../../utils/formatTime';
import { downloadFile } from '../../../../utils/fileUtils';
import { Paperclip, MoreHorizontal, Coins, Gamepad2 } from 'lucide-react';
import { useLanguage } from '../../../../context/LanguageContext';
import { useTheme } from '../../../../context/ThemeContext';
import TypingBubble from './TypingBubble';
import { ImageLightbox } from '../ImageMessage';
import QuotedMessage from '../QuotedMessage';
import PollMessage from '../PollMessage';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';

import { GeneratedFileMessage } from '../FileMessage';
import VoicePlayer from '../VoicePlayer';
import { getCharacterGlowClass, getCharacterThemeStyle } from '../CharacterTheme';
import ToolResultCard from '../ToolResultCard';
import TTSButton from '../TTSButton';
// Skill Recommendation Bubble removed per user request

const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_REHYPE_PLUGINS = [rehypeKatex];

import MessageTimelineItem from './MessageTimelineItem';
export default function MessageTimeline({
    chat,
    currentUser,
    personas,
    typingIndicators,
    editingIndicators,
    onContextMenu,
    onVotePoll,
    onMentionClick,
    focusMessageId,
    onFocusHandled,
    onRetryAI,
}) {
    const { language, t } = useLanguage();
    const { bubbleStyle } = useTheme();
    const messagesEndRef = useRef(null);
    const messageRefs = useRef(new Map());

    const [lightboxImage, setLightboxImage] = useState(null);
    const [highlightedMessageId, setHighlightedMessageId] = useState(null);
    
    const chatParticipants = chat?.participants;
    const mentionParticipants = useMemo(
        () => chatParticipants?.map((pid) => (
            pid === 'user-me' ? currentUser : personas?.find((persona) => persona.id === pid)
        )).filter(Boolean) || [],
        [chatParticipants, currentUser, personas]
    );

    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: "auto" });
    }, [chat?.messages]);

    const setMessageRef = useCallback((messageId, node) => {
        if (!messageId) return;
        if (node) {
            messageRefs.current.set(messageId, node);
            return;
        }
        messageRefs.current.delete(messageId);
    }, []);

    useEffect(() => {
        if (!focusMessageId) return;

        let rafId = null;
        let timeoutId = null;

        const focusTargetMessage = () => {
            const targetNode = messageRefs.current.get(focusMessageId);
            if (!targetNode) return false;

            targetNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
            setHighlightedMessageId(focusMessageId);
            onFocusHandled?.(focusMessageId);

            timeoutId = window.setTimeout(() => {
                setHighlightedMessageId((prev) => (prev === focusMessageId ? null : prev));
            }, 2200);
            return true;
        };

        if (!focusTargetMessage()) {
            rafId = window.requestAnimationFrame(focusTargetMessage);
        }

        return () => {
            if (rafId !== null) window.cancelAnimationFrame(rafId);
            if (timeoutId !== null) window.clearTimeout(timeoutId);
        };
    }, [focusMessageId, onFocusHandled]);

    const streamingAIIds = useMemo(
        () => new Set(
            chat.messages
                .filter(message => message.type === 'ai_stream')
                .map(message => message.senderId)
        ),
        [chat.messages]
    );

    const messagesById = useMemo(() => {
        const map = new Map();
        for (let i = 0; i < chat.messages.length; i += 1) {
            const m = chat.messages[i];
            if (m?.id) map.set(m.id, m);
        }
        return map;
    }, [chat.messages]);

    const pinnedMessages = chat?.pinnedMessages;
    const pinnedMessageIds = useMemo(
        () => new Set(pinnedMessages || []),
        [pinnedMessages]
    );

    return (
        <div className="flex-1 overflow-y-auto p-3 pb-20 md:pb-4" data-bubble-style={bubbleStyle}>
            {chat.messages.map((msg, index) => {
                if (msg.type === 'ai_error') {
                    return (
                        <div
                            key={`error-${msg.id}`}
                            role="alert"
                            className="mx-auto my-3 flex max-w-xl items-center justify-between gap-3 rounded-2xl border border-[var(--color-danger)]/30 bg-[var(--color-bg-white)] px-4 py-3 text-sm text-[var(--color-text-main)] shadow-sm"
                        >
                            <span>{msg.content}</span>
                            <button
                                type="button"
                                className="min-h-11 shrink-0 rounded-full bg-[var(--color-primary)] px-4 font-semibold text-white transition-opacity hover:opacity-90"
                                onClick={() => onRetryAI?.(chat.id, msg.id)}
                                aria-label={t('retry')}
                            >
                                {t('retry')}
                            </button>
                        </div>
                    );
                }
                if (msg.type === 'tool_event') {
                    return (
                        <ToolResultCard
                            key={`tool-${msg.id}`}
                            msg={msg}
                            language={language}
                        />
                    );
                }

                const prevTimestamp = index > 0 ? chat.messages[index - 1]?.timestamp : null;
                const quotedMsg = msg.quotedMessageId ? messagesById.get(msg.quotedMessageId) || null : null;
                const isPinned = Boolean(msg.pinned) || pinnedMessageIds.has(msg.id);

                return (
                    <MessageTimelineItem
                        key={`msg-${msg.id}`}
                        msg={msg}
                        prevTimestamp={prevTimestamp}
                        quotedMsg={quotedMsg}
                        isPinned={isPinned}
                        chat={chat}
                        currentUser={currentUser}
                        personas={personas}
                        onContextMenu={onContextMenu}
                        onVotePoll={onVotePoll}
                        onMentionClick={onMentionClick}
                        highlightedMessageId={highlightedMessageId}
                        setLightboxImage={setLightboxImage}
                        language={language}
                        setMessageRef={setMessageRef}
                        mentionParticipants={mentionParticipants}
                    />
                );
            })}

            {(editingIndicators?.[chat.id] || []).map(aiId => {
                const ai = personas.find(p => p.id === aiId);
                return ai ? <TypingBubble key={`edit-${aiId}`} persona={ai} isEditing={true} /> : null;
            })}

            {(typingIndicators?.[chat.id] || []).filter(aiId => !streamingAIIds.has(aiId)).map(aiId => {
                const ai = personas.find(p => p.id === aiId);
                return ai ? <TypingBubble key={`type-${aiId}`} persona={ai} /> : null;
            })}

            <div ref={messagesEndRef} />

            <ImageLightbox
                url={lightboxImage}
                isOpen={!!lightboxImage}
                onClose={() => setLightboxImage(null)}
            />
        </div>
    );
}
