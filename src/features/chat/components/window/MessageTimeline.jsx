import React, { useRef, useEffect, useCallback, useState, useMemo } from 'react';
import { cn } from '../../../../utils/cn';
import { useLanguage } from '../../../../context/LanguageContext';
import { useTheme } from '../../../../context/ThemeContext';
import { useTimelineViewport } from '../../hooks/useTimelineViewport';
import TypingBubble from './TypingBubble';
import { ImageLightbox } from '../ImageMessage';
import ToolResultCard from '../ToolResultCard';
import MessageTimelineItem from './MessageTimelineItem';
import {
    buildMentionParticipants, buildStreamingAIIds, buildMessagesById, buildPinnedMessageIds,
} from './MessageTimelineHelpers';

export default function MessageTimeline(props) {
    return <MessageTimelineSession key={props.chat?.id ?? ''} {...props} />;
}

function MessageTimelineSession({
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
    const { viewportRef, contentRef, onScroll, pauseFollow } = useTimelineViewport(Boolean(focusMessageId));
    const messageRefs = useRef(new Map());

    const [lightboxImage, setLightboxImage] = useState(null);
    const [highlight, setHighlight] = useState(null);
    const highlightedMessageId = highlight?.id ?? null;
    const handledFocusRef = useRef(null);
    
    const chatParticipants = chat?.participants;
    const mentionParticipants = useMemo(
        () => buildMentionParticipants(chatParticipants, currentUser, personas),
        [chatParticipants, currentUser, personas]
    );

    const setMessageRef = useCallback((messageId, node) => {
        if (!messageId) return;
        if (node) {
            messageRefs.current.set(messageId, node);
            return;
        }
        messageRefs.current.delete(messageId);
    }, []);

    // Highlight lifetime belongs to the selected target, not to the router
    // request prop which is cleared as soon as the focus is acknowledged.
    useEffect(() => {
        if (!highlight) return undefined;
        const timer = window.setTimeout(() => setHighlight(null), 2200);
        return () => window.clearTimeout(timer);
    }, [highlight]);

    useEffect(() => {
        if (!focusMessageId) {
            handledFocusRef.current = null;
            return undefined;
        }
        if (handledFocusRef.current === focusMessageId) return undefined;
        let rafId = null;
        const focusTargetMessage = () => {
            const targetNode = messageRefs.current.get(focusMessageId);
            if (!targetNode) return false;
            handledFocusRef.current = focusMessageId;
            pauseFollow();
            targetNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
            setHighlight({ id: focusMessageId });
            onFocusHandled?.(focusMessageId);
            return true;
        };
        if (!focusTargetMessage()) rafId = window.requestAnimationFrame(focusTargetMessage);
        return () => {
            if (rafId !== null) window.cancelAnimationFrame(rafId);
        };
    }, [focusMessageId, onFocusHandled, chat.messages, pauseFollow]);

    const streamingAIIds = useMemo(() => buildStreamingAIIds(chat.messages), [chat.messages]);
    const messagesById = useMemo(() => buildMessagesById(chat.messages), [chat.messages]);
    const pinnedMessages = chat?.pinnedMessages;
    const pinnedMessageIds = useMemo(() => buildPinnedMessageIds(pinnedMessages), [pinnedMessages]);

    return (
        <div ref={viewportRef} onScroll={onScroll} className="flex-1 overflow-y-auto p-3 pb-20 md:pb-4" data-bubble-style={bubbleStyle}>
            <div ref={contentRef}>
            {chat.messages.map((msg, index) => {
                if (msg.type === 'ai_error') {
                    return (
                        <div
                            key={`error-${msg.id}`}
                            role="alert"
                            ref={node => setMessageRef(msg.id, node)}
                            data-message-id={msg.id}
                            className={cn("mx-auto my-3 flex max-w-xl items-center justify-between gap-3 rounded-2xl border border-[var(--color-danger)]/30 bg-[var(--color-bg-white)] px-4 py-3 text-sm text-[var(--color-text-main)] shadow-sm",
                                highlightedMessageId === msg.id && "ring-2 ring-[var(--color-primary)]/70")}
                        >
                            <span>{msg.content}</span>
                            {onRetryAI && <button
                                type="button"
                                className="min-h-11 shrink-0 rounded-full bg-[var(--color-primary)] px-4 font-semibold text-white transition-opacity hover:opacity-90"
                                onClick={() => onRetryAI?.(chat.id, msg.id)}
                                aria-label={t('retry')}
                            >
                                {t('retry')}
                            </button>}
                        </div>
                    );
                }
                if (msg.type === 'tool_event') {
                    return (
                        <div key={`tool-${msg.id}`} data-message-id={msg.id}
                            ref={node => setMessageRef(msg.id, node)}
                            className={cn(highlightedMessageId === msg.id && "ring-2 ring-[var(--color-primary)]/70 rounded-2xl")}>
                            <ToolResultCard msg={msg} language={language} />
                        </div>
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

            </div>

            <ImageLightbox
                url={lightboxImage}
                isOpen={!!lightboxImage}
                onClose={() => setLightboxImage(null)}
            />
        </div>
    );
}
