import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { X, Star, MessageCircle, Edit2, Users, ChevronRight, Clock } from 'lucide-react';
import { useFriend } from '../context/FriendContext';
import { useFriendDataMutation } from '../hooks/useFriendDataMutation';
import { useChat } from '../features/chat/context/ChatContext';
import { useLanguage } from '../context/LanguageContext';
import { useSocial } from '../context/SocialContext';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { cn } from '../utils/cn';
import StatusBadge, { StatusDot } from './StatusSelector';
import { STATUS_CONFIG } from '../core/presence/PresenceService';

export default function FriendDetail({ friend, onClose }) {
    const navigate = useNavigate();
    const { groups, getFriendMeta, setStarred, setRemark, setFriendGroup, getDisplayName, getSignature, getRecentActivity,
        friendSnapshot, friendDataReadFailed, retryFriendDataRead } = useFriend();
    const { pending, error, run, cancel } = useFriendDataMutation();
    const { chats, createChat, presenceMap,localChatActionsAvailable=true,chatsHydrated=true,localChatPersistenceStatus } = useChat();
    const { t, language } = useLanguage();
    const { getIntimacy, getIntimacyLevel } = useSocial();

    const close = () => { cancel(); onClose(); };
    const trapRef = useFocusTrap(true, close);
    const meta = getFriendMeta(friend.id);
    const [remarkDraft, setRemarkDraft] = useState(null);
    const [groupPicker, setGroupPicker] = useState(null);
    const remarkInput = remarkDraft?.value ?? meta.remark;
    const dataError = friendDataReadFailed ? 'friend_data_read_failed' : error;

    const displayName = getDisplayName(friend, language);
    const originalName = language === 'zh' ? (friend.name_zh || friend.name) : friend.name;
    const currentGroup = groups.find(g => g.id === meta.groupId);
    const signature = getSignature(friend.id, language);
    const recentActivity = getRecentActivity(friend.id, language);
    const currentStatus = presenceMap?.[friend.id] || 'online';
    const statusConfig = STATUS_CONFIG[currentStatus] || STATUS_CONFIG.online;

    const existingChat = chats.find(c =>
        c.participants.length === 2 &&
        c.participants.includes(friend.id) &&
        c.participants.includes('user-me')
    );

    const handleRemarkChange = value => {
        const original = remarkDraft?.original ?? meta.remark;
        setRemarkDraft(value === original ? null : { original, value, opened: remarkDraft?.opened ?? friendSnapshot });
    };
    const handleSaveRemark = () => {
        if (!remarkDraft || pending) return;
        run(signal => setRemark(friend.id, remarkDraft.value, remarkDraft.opened, signal), () => setRemarkDraft(null));
    };
    const reload = () => {
        cancel();
        setRemarkDraft(null);
        setGroupPicker(null);
        retryFriendDataRead();
    };

    const handleStartChat = () => {
        if (existingChat) {
            navigate(`/chat/${existingChat.id}`);
        } else {
            if(!localChatActionsAvailable||!chatsHydrated)return;
            const chatId = createChat(displayName, [friend.id]);
            if(!chatId)return;
            navigate(`/chat/${chatId}`);
        }
        close();
    };

    const handleGroupSelect = (groupId) => {
        if (!groupPicker || pending) return;
        run(signal => setFriendGroup(friend.id, groupId, groupPicker.opened, signal), () => setGroupPicker(null));
    };

    return (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50" role="presentation" onClick={close}>
            <div
                ref={trapRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby="friend-detail-title"
                className="bg-[var(--color-bg-white)] rounded-t-2xl w-full max-w-lg max-h-[85vh] overflow-hidden animate-slide-up flex flex-col"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                    <button onClick={close} className="text-[var(--color-text-muted)]" aria-label="Close">
                        <X size={24} />
                    </button>
                    <h3 id="friend-detail-title" className="font-medium text-[17px]">{t('friend_detail') || 'Friend Detail'}</h3>
                    <div className="w-6" />
                </div>

                {/* Both the profile and editor belong to the scroll area.
                    Keeping the chat action outside it prevents a sticky
                    footer from covering the group picker on short screens. */}
                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
                    <div className="p-6 flex flex-col items-center border-b border-[var(--color-border)]">
                        <div className="relative">
                            <div className="w-20 h-20 rounded-2xl overflow-hidden shadow-lg">
                                <img src={friend.avatar} alt={displayName} className="w-full h-full object-cover" />
                            </div>
                            <div
                                className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full border-2 border-white dark:border-slate-800 shadow-sm flex items-center justify-center"
                                style={{ backgroundColor: statusConfig.color }}
                            >
                                <span className="text-white text-[8px] font-bold">{statusConfig.icon}</span>
                            </div>
                        </div>
                        <h2 className="text-xl font-bold text-[var(--color-text-main)] mt-3">{displayName}</h2>
                        {meta.remark && (
                            <p className="text-[var(--color-text-muted)] text-sm mt-1">({originalName})</p>
                        )}
                        <div className="mt-2">
                            <StatusBadge status={currentStatus} language={language} />
                        </div>
                        <p className="text-[var(--color-text-secondary)] text-sm mt-3 text-center italic max-w-xs">
                            "{signature}"
                        </p>
                        {recentActivity && (
                            <div className="flex items-center gap-1.5 mt-2 text-xs text-[var(--color-text-muted)]">
                                <Clock size={12} />
                                <span>{recentActivity.timeAgo}</span>
                                <span className="text-[var(--color-text-light)]">{recentActivity.text}</span>
                            </div>
                        )}
                        <p className="text-[var(--color-text-muted)] text-sm mt-3">
                            {language === 'zh' ? friend.personality_zh : friend.personality}
                        </p>

                        <button
                            onClick={() => run(signal => setStarred(friend.id, !meta.starred, friendSnapshot, signal))}
                            disabled={pending || friendDataReadFailed} aria-pressed={meta.starred}
                            className={cn(
                                "mt-4 px-4 py-2 rounded-full flex items-center gap-2 font-medium transition-all",
                                meta.starred
                                    ? "bg-yellow-100 text-yellow-700"
                                    : "bg-[var(--color-bg-app)] text-[var(--color-text-muted)]"
                            )}
                        >
                            <Star size={18} className={meta.starred ? "fill-yellow-500" : ""} />
                            {meta.starred ? (t('unstar_friend') || 'Unstar') : (t('star_friend') || 'Star')}
                        </button>

                        {/* T06: Affinity Meter */}
                        {(() => {
                            const intimacy = getIntimacy(friend.id);
                            const level = getIntimacyLevel(friend.id);
                            return (
                                <div className="mt-4 w-full max-w-xs">
                                    <div className="flex items-center justify-between mb-1.5">
                                        <span className="text-xs font-medium text-[var(--color-text-muted)]">
                                            {t('affinity') || (language === 'zh' ? '\u4EB2\u5BC6\u5EA6' : 'Affinity')}
                                        </span>
                                        <span
                                            className="px-2 py-0.5 text-[10px] rounded-full font-semibold text-white"
                                            style={{ backgroundColor: level.color }}
                                        >
                                            {language === 'zh' ? level.name : level.name_en}
                                        </span>
                                    </div>
                                    <div className="w-full h-2 rounded-full bg-[var(--color-bg-app)] overflow-hidden">
                                        <div
                                            className="h-full rounded-full transition-all duration-500"
                                            style={{
                                                width: `${intimacy}%`,
                                                backgroundColor: level.color
                                            }}
                                        />
                                    </div>
                                    <p className="text-[10px] text-[var(--color-text-light)] mt-1 text-right">
                                        {intimacy}/100
                                    </p>
                                </div>
                            );
                        })()}
                    </div>

                    <div className="p-4 space-y-3" aria-busy={pending}>
                        <p className="text-sm text-[var(--color-text-muted)]">{t('friend_data_local_only')}</p>
                        {dataError && <div role="alert" className="rounded-lg p-3 bg-[var(--color-bg-app)]">
                            <p>{t(dataError)}</p>
                            <button type="button" onClick={reload} disabled={pending} className="mt-2 text-[var(--color-primary)]">{t('friend_data_reload')}</button>
                        </div>}
                        <div className="bg-[var(--color-bg-app)] rounded-lg p-3">
                            <label htmlFor="friend-remark" className="text-[var(--color-text-muted)] text-sm mb-2 block">
                                {t('remark') || 'Remark'}
                            </label>
                            <div className="flex items-center gap-2">
                                <input
                                    id="friend-remark"
                                    type="text"
                                    value={remarkInput}
                                    onChange={(e) => handleRemarkChange(e.target.value)}
                                    disabled={pending || friendDataReadFailed}
                                    placeholder={t('remark_placeholder') || 'Set a remark name'}
                                    maxLength={20}
                                    className="flex-1 bg-[var(--color-bg-white)] px-3 py-2 rounded-lg text-[15px] outline-none border border-[var(--color-border)]"
                                />
                                <span className="text-[var(--color-text-light)] text-sm">{remarkInput.length}/20</span>
                            </div>
                            <button type="button" onClick={handleSaveRemark} disabled={!remarkDraft || pending || friendDataReadFailed}
                                className="mt-2 text-[var(--color-primary)] disabled:opacity-50">
                                {pending ? t('friend_data_saving') : t('friend_data_save_remark')}
                            </button>
                        </div>

                        <div className="bg-[var(--color-bg-app)] rounded-lg p-3">
                            <label className="text-[var(--color-text-muted)] text-sm mb-2 block">
                                {t('move_to_group') || 'Move to Group'}
                            </label>
                            <button
                                onClick={() => setGroupPicker(groupPicker ? null : { opened: friendSnapshot })}
                                disabled={pending || friendDataReadFailed}
                                aria-expanded={!!groupPicker} aria-label={t('move_to_group')}
                                className="w-full bg-[var(--color-bg-white)] px-3 py-2 rounded-lg flex items-center justify-between border border-[var(--color-border)]"
                            >
                                <span className="flex items-center gap-2">
                                    {currentGroup ? (
                                        <>
                                            <span>{currentGroup.icon}</span>
                                            <span>{language === 'zh' ? currentGroup.name : currentGroup.name_en}</span>
                                        </>
                                    ) : (
                                        <span className="text-[var(--color-text-muted)]">{t('ungrouped') || 'Ungrouped'}</span>
                                    )}
                                </span>
                                <ChevronRight size={18} className="text-[var(--color-text-muted)]" />
                            </button>

                            {groupPicker && (
                                <div className="mt-2 bg-[var(--color-bg-white)] rounded-lg border border-[var(--color-border)] overflow-hidden">
                                    <button
                                        onClick={() => handleGroupSelect(null)} disabled={pending || friendDataReadFailed}
                                        className={cn(
                                            "w-full px-3 py-2 text-left flex items-center gap-2 border-b border-[var(--color-border-light)]",
                                            !meta.groupId && "bg-[var(--color-primary-light)]"
                                        )}
                                    >
                                        <Users size={16} />
                                        <span>{t('ungrouped') || 'Ungrouped'}</span>
                                    </button>
                                    {groups.map(group => (
                                        <button
                                            key={group.id}
                                            onClick={() => handleGroupSelect(group.id)} disabled={pending || friendDataReadFailed}
                                            className={cn(
                                                "w-full px-3 py-2 text-left flex items-center gap-2 border-b border-[var(--color-border-light)] last:border-b-0",
                                                meta.groupId === group.id && "bg-[var(--color-primary-light)]"
                                            )}
                                        >
                                            <span>{group.icon}</span>
                                            <span>{language === 'zh' ? group.name : group.name_en}</span>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>

                    </div>
                </div>
                <div className="shrink-0 border-t border-[var(--color-border)] bg-[var(--color-bg-white)] px-4 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))]">
                    <button
                        onClick={handleStartChat}
                        disabled={!existingChat&&(!localChatActionsAvailable||!chatsHydrated)}
                        className="w-full py-3 bg-[var(--color-primary)] text-[var(--color-on-primary)] rounded-lg font-medium flex items-center justify-center gap-2 hover:bg-[var(--color-primary-hover)] transition-all"
                    >
                        <MessageCircle size={20} />
                        {existingChat ? (t('view_chat') || 'View Chat') : (t('start_chat') || 'Start Chat')}
                    </button>
                    {!existingChat&&(!localChatActionsAvailable||!chatsHydrated)&&<p className="pt-2 text-sm text-[var(--color-text-muted)]">
                        {localChatPersistenceStatus==='loading'||!localChatPersistenceStatus&&!chatsHydrated?(language==='zh'?'聊天记录正在加载。':'Local chat history is loading.'):(language==='zh'?'本地聊天归档不可写；请前往聊天页重试保存或刷新。':'Local chat history is not writable. Open Chats to retry saving or reload.')}
                    </p>}
                </div>
            </div>
        </div>
    );
}
