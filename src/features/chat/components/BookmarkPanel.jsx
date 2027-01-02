import React from 'react';
import { X, Bookmark, MessageSquare, ArrowRight } from 'lucide-react';
import { useLanguage } from '../../../context/LanguageContext';
import { removeBookmark } from '../services/BookmarkService';
import { formatTimeSeparator } from '../../../utils/formatTime';
import { useFocusTrap } from '../../../hooks/useFocusTrap';
import { useUser } from '../../../context/UserContext';
import { withBookmarkMutation } from '../services/bookmarkAuthority';
import { describeHistoryMessage, historyChatName, historyExcerpt, historyMessageKey, historySenderName, indexHistorySources, resolveHistoryMessage } from '../../../core/chat/MessageHistory';

export default function BookmarkPanel({ isOpen, onClose, onNavigateToMessage, personas = [], chats = [], chatsHydrated, bookmarks }) {
    const { t, language } = useLanguage();
    const { getDisplayName } = useUser();
    const [removeFailed, setRemoveFailed] = React.useState(false);
    const [pendingKey, setPendingKey] = React.useState(null);
    const pending = React.useRef(false);
    const active = React.useRef(false);
    const trapRef = useFocusTrap(isOpen, onClose);
    const sources = React.useMemo(() => chatsHydrated ? indexHistorySources(chats, bookmarks) : new Map(), [chats, bookmarks, chatsHydrated]);
    React.useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

    const handleRemove = async (bookmark) => {
        if (pending.current) return;
        pending.current = true;
        const { messageId, chatId } = bookmark;
        setPendingKey(historyMessageKey(chatId, messageId));
        setRemoveFailed(false);
        try {
            const result = await withBookmarkMutation(() => removeBookmark(messageId, chatId ?? null));
            if (active.current && result === null) setRemoveFailed(true);
        } catch { if (active.current) setRemoveFailed(true); }
        finally { pending.current = false; if (active.current) setPendingKey(null); }
    };

    const handleNavigate = (bookmark) => {
        if (!chatsHydrated || !resolveHistoryMessage(chats, bookmark.chatId, bookmark.messageId)) return;
        if (onNavigateToMessage?.(bookmark.chatId, bookmark.messageId) !== false) onClose?.();
    };

    if (!isOpen) return null;

    return (
        <div className="fixed inset-0 z-50 flex justify-end">
            {/* Backdrop */}
            <button
                type="button"
                className="absolute inset-0 bg-black/30 backdrop-blur-sm transition-opacity"
                onClick={onClose}
                aria-label={t('close') || 'Close'}
            />

            {/* Panel */}
            <div
                ref={trapRef}
                tabIndex={-1}
                role="dialog"
                aria-modal="true"
                aria-labelledby="bookmarks-title"
                className="relative w-full max-w-md h-full bg-[var(--color-bg-white)] shadow-2xl animate-slide-in-right flex flex-col"
            >
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-4 border-b border-[var(--color-border)]">
                    <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl bg-[var(--color-primary)]/10 flex items-center justify-center">
                            <Bookmark className="text-[var(--color-primary)]" size={20} />
                        </div>
                        <div>
                            <h2 id="bookmarks-title" className="font-semibold text-[var(--color-text-main)]">
                                {t('bookmarks_title') || 'Bookmarks'}
                            </h2>
                            {bookmarks !== null && (
                                <p className="text-xs text-[var(--color-text-muted)]">
                                    {bookmarks.length} {bookmarks.length === 1 ? (t('bookmark_count') || 'bookmark') : (t('bookmarks_count') || 'bookmarks')}
                                </p>
                            )}
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('close') || 'Close'}
                        className="min-h-11 min-w-11 flex items-center justify-center hover:bg-[var(--color-bg-hover)] rounded-full transition-colors"
                    >
                        <X size={20} className="text-[var(--color-text-muted)]" />
                    </button>
                </div>

                {/* Content */}
                <div className="flex-1 overflow-y-auto p-4">
                    {removeFailed && (
                        <p role="alert" className="mb-3 text-sm text-[var(--color-danger)]">{t('bookmark_update_failed')}</p>
                    )}
                    {bookmarks === null ? (
                        <p role="alert" className="text-sm text-[var(--color-danger)]">{t('bookmark_read_failed')}</p>
                    ) : bookmarks.length === 0 ? (
                        <div className="flex flex-col items-center justify-center h-full text-center py-12">
                            <div className="w-20 h-20 rounded-full bg-[var(--color-bg-active)] flex items-center justify-center mb-4">
                                <Bookmark size={32} className="text-[var(--color-text-muted)]" />
                            </div>
                            <p className="text-[var(--color-text-muted)] font-medium mb-1">
                                {t('no_bookmarks') || 'No bookmarks yet'}
                            </p>
                            <p className="text-sm text-[var(--color-text-muted)]/70">
                                {t('bookmarks_hint') || 'Long press a message to bookmark it'}
                            </p>
                        </div>
                    ) : (
                        <div className="space-y-3">
                            {bookmarks.map((bookmark, index) => {
                                const key = historyMessageKey(bookmark.chatId, bookmark.messageId);
                                const source = sources.get(key);
                                return (
                                <article
                                    key={`${key}:${index}`}
                                    className="group p-4 bg-[var(--color-bg-app)] rounded-xl border border-[var(--color-border)] hover:border-[var(--color-primary)]/30 hover:shadow-md transition-all"
                                >
                                    {/* Chat name and time */}
                                    <div className="flex items-center justify-between mb-2">
                                        <span className="text-xs font-medium text-[var(--color-primary)] flex items-center gap-1">
                                            <MessageSquare size={12} />
                                            {source ? historyChatName(source.chat, personas, language) : (bookmark.chatName || t('history_original_unavailable'))}
                                        </span>
                                        <span className="text-xs text-[var(--color-text-muted)]">
                                            {formatTimeSeparator(bookmark.bookmarkedAt, language)}
                                        </span>
                                    </div>

                                    {/* Sender */}
                                    <p className="text-xs text-[var(--color-text-muted)] mb-1">
                                        {source ? historySenderName(source.message.senderId, personas, getDisplayName(language), language) : ''}
                                    </p>

                                    {/* Content preview */}
                                    <p className="text-sm text-[var(--color-text-main)] line-clamp-2">
                                        {source ? historyExcerpt(describeHistoryMessage(source.message, language, source.chat).text, '', 120) : t(chatsHydrated ? 'history_original_unavailable' : 'history_unavailable')}
                                    </p>

                                    {/* Actions */}
                                    <div className="flex items-center justify-between mt-3 pt-3 border-t border-[var(--color-border-light)]">
                                        {source && <button
                                            type="button"
                                            onClick={() => handleNavigate(bookmark)}
                                            className="min-h-11 px-2 text-xs text-[var(--color-primary)] flex items-center gap-1 group-hover:translate-x-1 transition-transform"
                                        >
                                            {t('view_message') || 'View Message'}
                                            <ArrowRight size={12} />
                                        </button>}
                                        <button
                                            type="button"
                                            disabled={pendingKey !== null}
                                            onClick={() => void handleRemove(bookmark)}
                                            className="min-h-11 px-3 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-danger)] transition-colors rounded hover:bg-red-50"
                                        >
                                            {t('remove') || 'Remove'}
                                        </button>
                                    </div>
                                </article>
                            ); })}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
