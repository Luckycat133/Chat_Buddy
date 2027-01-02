import React, { useState, useRef, useLayoutEffect } from 'react';
import {
    Smile, Paperclip, Mic, Send, X,
    Image as ImageIcon, Gift, Heart,
    Gamepad2, BarChart3, Coins, Plus
} from 'lucide-react';
import { useChat } from '../../context/ChatContext';
import { useLanguage } from '../../../../context/LanguageContext';
import { useDraft } from '../../hooks/useDraft';
import { cn } from '../../../../utils/cn';
import EmojiPicker from '../../../../components/EmojiPicker';
import StickerPicker from '../../../../components/StickerPicker';
import FileUploader from '../../../../components/FileUploader';

// Menu Button Helper
const MenuButton = ({ icon: IconComponent, label, onClick, color = "text-[var(--color-text-secondary)]", bg = "bg-[var(--color-bg-hover)]" }) => (
    <button
        type="button"
        onClick={onClick}
        className="plus-menu-btn group"
        aria-label={label}
    >
        <div className={cn("plus-menu-btn-icon", bg)}>
            <IconComponent size={24} className={color} />
        </div>
        <span className="plus-menu-btn-label">{label}</span>
    </button>
);

export default function ChatComposer(props) {
    // Popups, recording controls and gesture state are conversation-owned.
    return <ChatComposerSession key={props.chat?.id ?? ''} {...props} />;
}

function ChatComposerSession({ chat, onSendMessage, onSendFile, onSendSticker, quotedMessage: externalQuotedMessage, onCancelQuote, onOpenGift, onOpenRedPacket, onOpenGame, onOpenPoll, onError,isWaitingForReply=false,archiveBlocked=false }) {
    const { t, language } = useLanguage();
    const { personas } = useChat();
    const archiveBlockedText=language==='zh'?'本地聊天归档不可写，草稿仍保留。':'The local chat archive is not writable. Your draft is still here.';

    const {
        draftContent: inputValue,
        draftQuotedMessageId,
        updateDraftContent,
        setQuotedMessageId,
        clearDraft,
        getDraftSnapshot,
    } = useDraft(chat?.id);

    const [showEmojiPicker, setShowEmojiPicker] = useState(false);
    const [showStickerPicker, setShowStickerPicker] = useState(false);
    const [showFileUploader, setShowFileUploader] = useState(false);
    const [showPlusMenu, setShowPlusMenu] = useState(false);
    const inputRef = useRef(null);
    const moreButtonRef = useRef(null);

    // Mention state
    const [showMentionDropdown, setShowMentionDropdown] = useState(false);
    const [mentionCandidates, setMentionCandidates] = useState([]);
    const [_mentionQuery, setMentionQuery] = useState('');

    // The draft owns the quote ID, not a second mutable preview object.
    // Resolve only against this conversation's current, non-recalled history.
    const selectedQuoteId = externalQuotedMessage?.id;
    const selectedQuote = selectedQuoteId && chat?.messages?.find(message =>
        message.id === selectedQuoteId && !message.recalled);
    const selectedValidId = selectedQuote?.id;
    useLayoutEffect(() => {
        if (selectedValidId) setQuotedMessageId(selectedValidId);
    }, [selectedValidId, setQuotedMessageId]);

    const quotedMessage = chat?.messages?.find(message =>
        message.id === draftQuotedMessageId && !message.recalled) || null;

    useLayoutEffect(() => {
        if (inputRef.current) {
            inputRef.current.style.height = 'auto';
            inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 120)}px`;
        }
    }, [inputValue]);

    const headerInfo = (() => {
        if (!chat) return {};
        const isDM = chat.participants.length === 2;
        if (isDM) {
            const otherId = chat.participants.find(p => p !== 'user-me');
            const other = personas.find(p => p.id === otherId);
            return other || {};
        }
        return { name: chat.name, id: chat.id };
    })();

    // Close all popups
    const closeAll = () => {
        setShowEmojiPicker(false);
        setShowStickerPicker(false);
        setShowPlusMenu(false);
        setShowFileUploader(false);
    };

    const handleInputChange = (e) => {
        const val = e.target.value;
        updateDraftContent(val);

        // Detect mention trigger '@'
        const lastChar = val.slice(-1);
        if (lastChar === '@') {
            setShowMentionDropdown(true);
            setMentionQuery('');
            setMentionCandidates(
                chat.participants
                    .filter(pid => pid !== 'user-me')
                    .map(pid => personas.find(p => p.id === pid))
                    .filter(Boolean)
            );
        } else if (showMentionDropdown) {
            // Simple logic: if space, close. If typing, filter (simplified)
            if (lastChar === ' ') {
                setShowMentionDropdown(false);
            }
        }
    };

    const handleMentionSelect = (persona) => {
        updateDraftContent(getDraftSnapshot().content + (persona.name || 'User') + ' ');
        setShowMentionDropdown(false);
        inputRef.current?.focus();
    };

    const handleSend = (e, submittedValue = inputValue) => {
        e.preventDefault();
        if (!submittedValue.trim()) return;
        if(archiveBlocked){onError?.(archiveBlockedText);return;}
        if (isWaitingForReply) {
            onError?.(t('wait_for_ai_reply'));
            return;
        }
        const submitted = getDraftSnapshot();
        let result;
        try {
            result = onSendMessage(submittedValue, quotedMessage?.id || null);
        } catch {
            onError?.(t('message_send_unconfirmed'));
            return;
        }
        if (result?.success !== true) {
            onError?.(result?.error==='chat_archive_unavailable'?archiveBlockedText:t(result?.error==='ai_busy'?'wait_for_ai_reply':'message_send_unconfirmed'));
            return;
        }
        if (clearDraft(submitted.revision)) onCancelQuote?.();
        closeAll();
    };

    const getSenderName = (senderId) => {
        if (senderId === 'user-me') return t('you');
        const p = personas.find(p => p.id === senderId);
        return p ? (p.name || 'AI') : 'Unknown';
    };

    const onFileSelect = async (file, options) => {
        const result = await onSendFile(file, options);
        if (result?.marker === 'queued' && (!options?.isCurrent || options.isCurrent())) closeAll();
        return result;
    };

    // T07: Image upload handler
    const imageInputRef = useRef(null);

    // Maximum image size (10MB)
    const MAX_IMAGE_SIZE = 10 * 1024 * 1024;

    const handleImageSelect = (e) => {
        const file = e.target.files?.[0];
        if (!file) return;

        // Check if file is an image
        if (!file.type.startsWith('image/')) {
            onError?.(t('invalid_image_file'));
            return;
        }

        // Check file size
        if (file.size > MAX_IMAGE_SIZE) {
            onError?.(t('image_too_large') || 'Image too large (max 10MB)');
            return;
        }

        // Convert to data URL
        const reader = new FileReader();
        reader.onload = (event) => {
            const dataUrl = event.target.result;
            // Send as [IMG:url] format
            onSendMessage(`[IMG:${dataUrl}]`);
            closeAll();
        };
        reader.onerror = () => {
            onError?.(t('image_read_error'));
        };
        reader.readAsDataURL(file);

        // Reset input so same file can be selected again
        e.target.value = '';
    };

    const onOpenImageUpload = () => {
        imageInputRef.current?.click();
    };

    const handleEmojiSelect = (emoji) => {
        updateDraftContent(getDraftSnapshot().content + emoji);
    };

    const handleStickerSelect = emoji => {
        if(archiveBlocked){onError?.(archiveBlockedText);return {success:false,error:'archive_unavailable'};}
        if (isWaitingForReply) return { success: false, error: 'ai_busy' };
        try { return onSendSticker?.(emoji); }
        catch { return { success: false, error: 'unconfirmed' }; }
    };

    // Feature handlers — delegate to ChatWindow
    const handleOpenGift = () => onOpenGift?.();
    const handleOpenRedPacket = () => onOpenRedPacket?.();
    const handleOpenGame = () => onOpenGame?.();
    const handleOpenPoll = () => {
        // The plus overlay sits above the message timeline. It must retire
        // when the ballot editor opens, and leave a persistent focus opener.
        moreButtonRef.current?.focus();
        closeAll();
        onOpenPoll?.();
    };

    return (
        <div className="composer-wrap">
            {/* Quoted Preview - Floating Pill */}
            {quotedMessage && (
                <div className="quote-preview glass-crystal animate-fade-slide-up">
                    <div className="flex items-center gap-3 flex-1 min-w-0">
                        <div className="quote-preview-bar animate-aurora" />
                        <div className="min-w-0">
                            <p className="text-xs font-bold text-[var(--color-primary)]">
                                {t('reply_to')} {getSenderName(quotedMessage.senderId)}
                            </p>
                            <p className="text-xs text-[var(--color-text-muted)] truncate mt-0.5 font-medium opacity-80">
                                {quotedMessage.content.slice(0, 50)}...
                            </p>
                        </div>
                    </div>
                    <button
                        onClick={() => {
                            setQuotedMessageId(null);
                            onCancelQuote?.();
                        }}
                        className="p-2 hover:bg-[var(--color-bg-hover)] rounded-full text-[var(--color-text-muted)]
                            hover:text-[var(--color-danger)] transition-colors"
                        aria-label={t('cancel')}
                    >
                        <X size={16} />
                    </button>
                </div>
            )}

            {/* Main Composer Area - Floating Crystal Pill box */}
            <div className="composer-box glass-crystal">
                <form onSubmit={handleSend} className="flex items-end gap-2">
                    {/* Voice capture has no persisted audio implementation in Web.
                        Keep the familiar entry but never send a fabricated marker. */}
                    <button
                        type="button"
                        className="composer-btn mb-0.5"
                        onClick={() => onError?.(t('voice_recording_unavailable'))}
                        aria-label={t('voice')}
                        title={t('voice_recording_unavailable')}
                    >
                        <Mic size={24} />
                    </button>

                    <div className="composer-input-wrap flex-1">
                        <textarea
                            ref={inputRef}
                            value={inputValue}
                            onChange={handleInputChange}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    handleSend(e, e.currentTarget.value);

                                }
                            }}
                            aria-label={t('type_message')}
                            placeholder={t('type_message')}
                            className="composer-input resize-none overflow-y-auto"
                            rows={1}
                        />
                        {showMentionDropdown && mentionCandidates.length > 0 && (
                            <div className="mention-dropdown glass-crystal animate-scale-spring">
                                {mentionCandidates.map(p => (
                                    <button
                                        type="button"
                                        key={p.id}
                                        onClick={() => handleMentionSelect(p)}
                                        className="mention-item"
                                    >
                                        <div className="w-8 h-8 rounded-full overflow-hidden shadow-sm">
                                            {p.avatar
                                                ? <img src={p.avatar} alt="" className="w-full h-full object-cover" />
                                                : <div className="w-full h-full flex items-center justify-center text-white text-xs font-bold"
                                                    style={{ background: 'var(--gradient-aurora)' }}>{p.name.charAt(0)}</div>
                                            }
                                        </div>
                                        <span className="font-bold text-[var(--color-text-main)]">
                                            @{language === 'zh' ? (p.name_zh || p.name) : p.name}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>

                    {/* Action Buttons */}
                    <div className="flex items-center gap-1 mb-0.5">
                        <button
                            type="button"
                            className={cn("composer-btn", showEmojiPicker && "active")}
                            onClick={() => { closeAll(); setShowEmojiPicker(!showEmojiPicker); }}
                            aria-label={t('emoji') || 'Emoji'}
                        >
                            <Smile size={24} />
                        </button>

                        {inputValue.trim() ? (
                            <button
                                type="submit"
                                className={cn("composer-send-btn", (isWaitingForReply||archiveBlocked)&&"opacity-50 cursor-not-allowed")}
                                aria-label={t('send') || 'Send'}
                                disabled={isWaitingForReply||archiveBlocked}
                            >
                                <Send size={22} className="ml-0.5" />
                            </button>
                        ) : (
                            <button
                                type="button"
                                className={cn("composer-btn", showPlusMenu && "rotate-45 shadow-md text-white")}
                                style={showPlusMenu ? { background: 'var(--character-gradient, var(--gradient-aurora))' } : {}}
                                onClick={() => { closeAll(); setShowPlusMenu(!showPlusMenu); }}
                                aria-label={t('more') || 'More'}
                                ref={moreButtonRef}
                                disabled={isWaitingForReply||archiveBlocked}
                            >
                                <Plus size={24} />
                            </button>
                        )}
                    </div>
                </form>
            </div>

            {/* Popups - Premium Glass Stylings */}
            {showEmojiPicker && (
                <div className="absolute bottom-full left-4 mb-3 z-30 animate-scale-spring max-h-[400px]">
                    <EmojiPicker onSelect={handleEmojiSelect} onClose={() => setShowEmojiPicker(false)} />
                </div>
            )}
            {showStickerPicker && (
                <div className="absolute bottom-full left-4 mb-3 z-30 animate-scale-spring">
                    <StickerPicker aiId={headerInfo.id} onSelect={handleStickerSelect} onClose={() => setShowStickerPicker(false)} onNotice={onError} sendDisabled={isWaitingForReply||archiveBlocked} />
                </div>
            )}
            {showPlusMenu && (
                <div className="plus-menu glass-crystal animate-scale-spring">
                    <MenuButton icon={ImageIcon} label={t('image')} onClick={onOpenImageUpload}
                        color="text-[var(--color-text-main)]" bg="bg-[var(--color-bg-active)]" />
                    <MenuButton icon={Paperclip} label={t('file')} onClick={() => setShowFileUploader(true)}
                        color="text-[var(--color-text-main)]" bg="bg-[var(--color-bg-active)]" />
                    <MenuButton icon={Heart} label={t('sticker')} onClick={() => { closeAll(); setShowStickerPicker(true); }}
                        color="text-[var(--color-text-main)]" bg="bg-[var(--color-bg-active)]" />
                    <MenuButton icon={Gift} label={t('gift')} onClick={handleOpenGift}
                        color="text-[var(--color-text-main)]" bg="bg-[var(--color-bg-active)]" />
                    <MenuButton icon={Coins} label={t('red_packet')} onClick={handleOpenRedPacket}
                        color="text-[var(--color-text-main)]" bg="bg-[var(--color-bg-active)]" />
                    <MenuButton icon={Gamepad2} label={t('game')} onClick={handleOpenGame}
                        color="text-[var(--color-text-main)]" bg="bg-[var(--color-bg-active)]" />
                    <MenuButton icon={BarChart3} label={t('poll')} onClick={handleOpenPoll}
                        color="text-[var(--color-text-main)]" bg="bg-[var(--color-bg-active)]" />
                </div>
            )}

            {showFileUploader && (
                <div className="absolute bottom-20 left-4 mb-2 z-40 animate-scale-spring">
                    <FileUploader
                        onFileSelect={onFileSelect}
                        onClose={() => setShowFileUploader(false)}
                    />
                </div>
            )}

            {/* T07: Hidden image file input */}
            <input
                ref={imageInputRef}
                type="file"
                accept="image/*"
                onChange={handleImageSelect}
                className="hidden"
                aria-hidden="true"
            />
        </div>
    );
}
