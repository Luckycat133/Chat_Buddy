import React, { useState, useEffect, useLayoutEffect, useRef, lazy, Suspense, useMemo, useCallback } from 'react';
import { useParams, useLocation, useNavigate } from 'react-router-dom';
import { useChat } from './context/ChatContext';
import { useLanguage } from '../../context/LanguageContext';
import { useDocuments } from '../../context/DocumentContext';
import { useSocial } from '../../context/SocialContext';
import { deliverGiftNotice } from '../../services/storage/socialAuthority.js';
import { formatFileSize } from '../../utils/fileUtils';
import useBookmarkCollection from './hooks/useBookmarkCollection';
import { resolveHistoryMessage } from '../../core/chat/MessageHistory';
import { getDirectPeerId, isTaskParticipant } from '../../core/chat/ChatNormalizer';

// Sub-components (always loaded)
import ChatHeader from './components/window/ChatHeader';
import MessageTimeline from './components/window/MessageTimeline';
import ChatComposer from './components/window/ChatComposer';
import { getCharacterThemeStyle } from './components/CharacterTheme';
import { checkWindowOpenGreeting } from '../../core/presence/GreetingService';

// Lazy-loaded modals/panels (loaded on demand)
const ForwardModal = lazy(() => import('./components/ForwardModal'));
const GiftPanel = lazy(() => import('./components/GiftPanel'));
const RedPacketPanel = lazy(() => import('./components/RedPacketPanel'));
const RockPaperScissors = lazy(() => import('./components/RockPaperScissors'));
const NumberGuessGame = lazy(() => import('./components/NumberGuessGame'));
const GameSelectorPanel = lazy(() => import('./components/GameSelectorPanel'));
const TriviaQuiz = lazy(() => import('./components/TriviaQuiz'));
const IdiomChainGame = lazy(() => import('./components/IdiomChainGame'));
const ExportModal = lazy(() => import('./components/ExportModal'));
const MessageMenu = lazy(() => import('./components/MessageMenu'));
const BookmarkPanel = lazy(() => import('./components/BookmarkPanel'));
const GroupPoll = lazy(() => import('./components/GroupPoll'));
const MessageSearchPanel = lazy(() => import('./components/MessageSearchPanel'));

const BackgroundLayer = lazy(() => import('../background/BackgroundLayer'));
const BackgroundSettingsModal = lazy(() => import('../background/BackgroundSettingsModal'));

// Loading fallback
const ModalLoadingFallback = () => (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
        <div className="w-8 h-8 border-2 border-[var(--color-primary)] border-t-transparent rounded-full animate-spin" />
    </div>
);

export default function ChatWindow({ chatId: propChatId, assistantUnavailable = false }) {
    const { id: paramChatId } = useParams();
    const id = propChatId || paramChatId;
    // Same-conversation route changes (e.g. search) retain the editor;
    // different conversations never inherit menus, quotes or modal state.
    return <ChatWindowSession key={id ?? ''} id={id} assistantUnavailable={assistantUnavailable} />;
}

function ChatWindowSession({ id, assistantUnavailable }) {
    const location = useLocation();
    const navigate = useNavigate();
    const { chats, personas, currentUser, sendMessage, queueLocalMessage, retryAIResponse, captureLocalChatReceipt,applyLocalChatCommand,localChatActionsAvailable=true,typingIndicators, editingIndicators, deleteMessage, pinMessage, presenceMap, triggerGreeting, bookmarkMessage, unbookmarkMessage, markMessagesAsRead, chatsHydrated = true } = useChat();
    const { t, language } = useLanguage();
    const { addDocument, confirmDocument } = useDocuments();
    const { updateTaskProgress } = useSocial();

    // Feature modals state
    const [showForwardModal, setShowForwardModal] = useState(false);
    const [showGiftPanel, setShowGiftPanel] = useState(false);
    const giftFormSequence=useRef(0),giftNotices=useRef(new Set()),giftTarget=useRef(null);
    const [showRedPacketPanel, setShowRedPacketPanel] = useState(false);
    const [showGameSelector, setShowGameSelector] = useState(false);
    const [activeGame, setActiveGame] = useState(null); // 'rps' | 'number_guess'
    const [showPoll,setShowPoll]=useState(null);
    const pollOwner=useRef(null);
    useLayoutEffect(()=>{const controller=new AbortController();pollOwner.current=controller;return ()=>controller.abort();},[id]);
    const [messageToForward, setMessageToForward] = useState(null);
    const [showBackgroundSettings, setShowBackgroundSettings] = useState(false);

    // Interaction states
    const [selectedMessage, setSelectedMessage] = useState(null);
    const [menuPosition, setMenuPosition] = useState({ x: 0, y: 0 });
    const [canRecallMessage, setCanRecallMessage] = useState(false);
    const [quotedMessage, setQuotedMessage] = useState(null);
    const [toast, setToast] = useState(null);
    const [manuallyFocusedMessageId, setManuallyFocusedMessageId] = useState(null);

    // T07: Bookmark states
    const [showBookmarkPanel, setShowBookmarkPanel] = useState(false);
    const [bookmarks, refreshBookmarks] = useBookmarkCollection();

    // T07: Export modal state
    const [showExportModal, setShowExportModal] = useState(false);
    const greetedChatIdRef = useRef(null);
    const toastTimerRef = useRef(null);
    const fileSessionActive = useRef(false);
    useLayoutEffect(() => {
        fileSessionActive.current = true;
        const notices=giftNotices.current;
        return () => {
            fileSessionActive.current=false;
            for(const entry of notices){entry.controller.abort();clearTimeout(entry.timer);}
            notices.clear();
        };
    }, []);

    const chat = useMemo(() => chats.find(c => c.id === id), [chats, id]);
    useLayoutEffect(()=>{giftTarget.current=chat?{id:chat.id,recipient:chat.participants.find(p=>p!=='user-me')}:null;},[chat]);
    const isSearchRoute = location.pathname === `/chat/${id}/search`;
    const showSearchPanel = isSearchRoute;

    // --- Handlers (defined before early return to maintain hook order) ---

    const showToast = useCallback((msg, duration = 2000) => {
        if (toastTimerRef.current) {
            clearTimeout(toastTimerRef.current);
        }
        setToast(msg);
        toastTimerRef.current = setTimeout(() => {
            setToast(null);
            toastTimerRef.current = null;
        }, duration);
    }, []);

    const handleMessageContextMenu = useCallback((e, msg) => {
        e.preventDefault();
        setSelectedMessage(msg);
        setMenuPosition({ x: e.clientX, y: e.clientY });
        const elapsed = msg?.timestamp ? Date.now() - new Date(msg.timestamp).getTime() : Infinity;
        setCanRecallMessage(elapsed < 2 * 60 * 1000);
    }, []);

    const handleVotePoll=useCallback((pollId,optionId,action,definition,sourceMessageId)=>{
        const receipt=chat&&captureLocalChatReceipt?.(id,chat);
        if(!receipt||!applyLocalChatCommand||!chatsHydrated||!localChatActionsAvailable)return {success:false,error:'chat_details_unavailable'};
        return applyLocalChatCommand(receipt,{kind:'vote',pollId,optionId,action,definition,sourceMessageId},pollOwner.current?.signal);
    },[id,chat,captureLocalChatReceipt,applyLocalChatCommand,chatsHydrated,localChatActionsAvailable]);

    const fileChatId = chat?.id;
    const handleFileSelect = useCallback(async (fileData, options = {}) => {
        const current = () => fileSessionActive.current && (!options.isCurrent || options.isCurrent());
        if (!current()) return { marker: 'cancelled' };
        let saved;
        if (options.documentId) {
            try { saved = await confirmDocument(options.documentId); }
            catch { return { documentId: options.documentId, marker: 'saved_only' }; }
            if (!saved || saved.name !== fileData.name || saved.size !== fileData.size || saved.content !== fileData.content) {
                return { documentId: options.documentId, marker: 'document_missing' };
            }
        } else {
            try {
                saved = await addDocument(fileData);
                if (!saved?.id) throw new Error('Missing document receipt');
            } catch (cause) {
                throw new Error('kb_save_failed', { cause });
            }
        }
        // The local document commit may finish after the uploader closes or
        // the conversation switches. Never send a late note from that view.
        if (!current() || !fileChatId) return { documentId: saved.id, marker: 'saved_only' };
        const content = `[FILE] ${saved.name} (${formatFileSize(saved.size)})`;
        let marker = 'unknown';
        try { marker = queueLocalMessage(fileChatId, content); } catch { /* do not blindly resend */ }
        if (!['queued', 'busy', 'unknown'].includes(marker)) marker = 'unknown';
        if (marker === 'queued' && current()) {
            try { showToast(t('file_note_queued')); } catch { /* the queue receipt still stands */ }
        }
        return { documentId: saved.id, marker };
    }, [fileChatId, queueLocalMessage, showToast, t, addDocument, confirmDocument]);

    // Once a gift is recorded, its optional notice belongs to this chat
    // session, not to the currently visible (possibly reopened) modal. The
    // existing 800ms delay is retained; never replay after a session/restore.
    const scheduleGiftNotice=useCallback((accepted,form,chatId)=>{
        if(!fileSessionActive.current||!accepted.receipt)return;
        const entry={controller:new AbortController(),timer:null};giftNotices.current.add(entry);
        const {gift,receipt}=accepted;
        const sameTarget=()=>fileSessionActive.current&&!entry.controller.signal.aborted&&giftTarget.current?.id===chatId&&giftTarget.current?.recipient===receipt.row.recipientId;
        const closeOwnForm=()=>setShowGiftPanel(current=>current===form?false:current);
        entry.timer=setTimeout(async()=>{
            if(!sameTarget()){giftNotices.current.delete(entry);return;}
            let attempted=false;
            const delivered=await deliverGiftNotice(receipt,()=>{
                if(!sameTarget())return;
                attempted=true;let notice='gift_notice_unknown';
                try{
                    const result=sendMessage(chatId,`[GIFT:${gift.emoji}:${gift.name}:${gift.name_en}]`);
                    if(result?.success===true)notice='gift_sent';
                    else if(result?.success===false&&result.error==='ai_busy')notice='gift_notice_busy';
                }catch{/* The gift was already charged; never blindly retry. */}
                closeOwnForm();showToast(t(notice),4500);
            },entry.controller.signal);
            if((!delivered||!attempted)&&sameTarget()){closeOwnForm();showToast(t('gift_notice_retired'),4500);}
            giftNotices.current.delete(entry);
        },800);
    },[sendMessage,showToast,t]);

    const handleRedPacketSent = useCallback(({ amount, message }) => {
        if (!chat?.id) return;
        sendMessage(chat.id, `[RED_PACKET:${amount}:${message}]`);
        setShowRedPacketPanel(false);
        showToast(t('red_packet_sent'));
    }, [chat, sendMessage, showToast, t]);

    const handleGameResult = useCallback(({ result, score, attempts, rounds, rewardSaved }) => {
        if (!chat?.id) return;
        if (activeGame === 'rps') {
            const resultText = result === 'win' ? 'Win' : result === 'lose' ? 'Lose' : 'Draw';
            sendMessage(chat.id, `[GAME:RPS:${resultText}:${score.player}-${score.ai}]`);
        } else if (activeGame === 'number_guess') {
            const resultText = result === 'win' ? `Win in ${attempts} tries` : 'Lose';
            sendMessage(chat.id, `[GAME:NUM:${resultText}]`);
        } else if (activeGame === 'idiom_chain') {
            const completedRounds = rounds || 0;
            sendMessage(chat.id, `[GAME:IDIOM:${result}:${completedRounds}]`);
        }
        setActiveGame(null);
        if(rewardSaved===false) showToast(t('social_reward_failed'),4500);
    }, [activeGame, chat, sendMessage,showToast,t]);

    const handleCreatePoll=useCallback(poll=>{
        if(!showPoll||!applyLocalChatCommand)return {success:false,error:'chat_details_unavailable'};
        return applyLocalChatCommand(showPoll,{kind:'poll',poll},pollOwner.current?.signal);
    },[showPoll,applyLocalChatCommand]);
    const openPoll=()=>{
        const receipt=chat&&captureLocalChatReceipt?.(id,chat);
        if(!receipt||!chatsHydrated||!localChatActionsAvailable){showToast(language==='zh'?'会话已变化，请重新打开。':'Conversation changed. Reopen or reload it.');return;}
        setShowPoll(receipt);
    };

    const handleBookmark = useCallback(async (messageId, shouldBookmark) => {
        if (!chat?.id || !chatsHydrated) { showToast(t('history_unavailable')); return; }
        try {
            const result = await (shouldBookmark ? bookmarkMessage(chat.id, messageId) : unbookmarkMessage(messageId, chat.id));
            if (!fileSessionActive.current) return;
            if (!result || result.error) showToast(t('bookmark_update_failed'));
            else if (shouldBookmark) showToast(result.success ? t('message_bookmarked') : t('already_bookmarked'));
            else if (result.success) showToast(t('bookmark_removed'));
        } catch { if (fileSessionActive.current) showToast(t('bookmark_update_failed')); }
    }, [chat, chatsHydrated, bookmarkMessage, unbookmarkMessage, showToast, t]);

    const navigateToMessage = useCallback((chatId, messageId) => {
        if (!chatsHydrated || !resolveHistoryMessage(chats, chatId, messageId)) return false;
        if (chatId !== chat?.id) {
            navigate(`/chat/${chatId}`, {
                state: { targetMessageId: messageId }
            });
            return true;
        }
        setManuallyFocusedMessageId(messageId);
        return true;
    }, [chat?.id, chats, chatsHydrated, navigate]);

    const handleFocusHandled = useCallback(() => {
        setManuallyFocusedMessageId(null);
        if (!location.state?.targetMessageId) return;

        const nextState = location.state ? { ...location.state } : {};
        delete nextState.targetMessageId;
        const hasState = Object.keys(nextState).length > 0;
        navigate(location.pathname, { replace: true, state: hasState ? nextState : null });
    }, [location.state, location.pathname, navigate]);

    // T05: Window-open greeting check
    useEffect(() => {
        if (!chatsHydrated||!localChatActionsAvailable||!chat?.id || chat.participants.length !== 2) return;
        if (greetedChatIdRef.current === chat.id) return;
        greetedChatIdRef.current = chat.id;

        const otherId = chat.participants.find(p => p !== 'user-me');
        const otherPersona = personas.find(p => p.id === otherId);
        if (!otherPersona) return;

        const greeting = checkWindowOpenGreeting(chat, otherPersona, language);
        if (!greeting) return;

        const timer = setTimeout(() => {
            triggerGreeting(chat.id, greeting.message, greeting.personaId);
        }, 1000);

        return () => clearTimeout(timer);
    }, [chat,personas,language,triggerGreeting,chatsHydrated,localChatActionsAvailable]);

    useEffect(() => () => {
        if (toastTimerRef.current) {
            clearTimeout(toastTimerRef.current);
        }
    }, []);

    // Opening a stale local preview must not write it over the primary history.
    useEffect(() => {
        if (chatsHydrated&&localChatActionsAvailable&&chat?.id) {
            markMessagesAsRead(chat.id, 'user-me');
        }
    }, [chatsHydrated,localChatActionsAvailable,chat?.id,chat?.messages?.length,markMessagesAsRead]);

    // Keep bookmarked IDs in sync with bookmark storage for current chat.
    // Derived state: recompute when chat changes (avoids setState-in-effect pattern).
    const derivedBookmarkedIds = (() => {
        if (!chat?.id) return new Set();
        const ids = (bookmarks || [])
            .filter((bookmark) => bookmark.chatId === chat.id)
            .map((bookmark) => bookmark.messageId);
        return new Set(ids);
    })();

    const targetMessageIdFromRoute = location.state?.targetMessageId;
    const focusedMessageId = manuallyFocusedMessageId || targetMessageIdFromRoute || null;

    // Determine character for theming (DM only) - derived from chat state
    const isDM = chat?.participants?.length === 2;
    const otherParticipantId = isDM ? chat.participants.find(p => p !== 'user-me') : null;
    const characterStyle = otherParticipantId ? getCharacterThemeStyle(otherParticipantId) : {};
    const directPeer = getDirectPeerId(chat, currentUser?.id || 'user-me');
    const missingTaskAssistant = Boolean(directPeer && !personas.some(persona => persona.id === directPeer) &&
        (assistantUnavailable || isTaskParticipant(directPeer, personas)));

    // No chat selected - render loading/error state instead of full chat UI
    if (!chat) {
        return (
            <div className="flex items-center justify-center h-full bg-[var(--color-bg-app)] text-[var(--color-text-muted)]">
                {t('select_chat')}
            </div>
        );
    }

    return (
        <div className="flex flex-col h-full bg-[var(--color-bg-chat)] relative flex-1" style={characterStyle}>
            <Suspense fallback={null}>
                <BackgroundLayer chatId={chat.id} />
            </Suspense>
            <ChatHeader
                chat={chat}
                personas={personas}
                typingIndicators={typingIndicators}
                presenceMap={presenceMap}
                onOpenBackground={() => setShowBackgroundSettings(true)}
                onOpenExport={() => {
                    if (chatsHydrated) setShowExportModal(true);
                    else showToast(t('history_unavailable'));
                }}
                onOpenBookmarks={() => { refreshBookmarks(); setShowBookmarkPanel(true); }}
            />

            <MessageTimeline
                chat={chat}
                currentUser={currentUser}
                personas={personas}
                typingIndicators={typingIndicators}
                editingIndicators={editingIndicators}
                presenceMap={presenceMap} // For potentially showing status in bubble?
                onContextMenu={handleMessageContextMenu}
                onVotePoll={handleVotePoll}
                focusMessageId={focusedMessageId}
                onFocusHandled={handleFocusHandled}
                onRetryAI={missingTaskAssistant||!chatsHydrated||!localChatActionsAvailable?undefined:retryAIResponse}
            />

            {missingTaskAssistant ? <p role="status" className="px-4 py-3 text-sm text-[var(--color-text-muted)] bg-[var(--color-bg-white)] border-t border-[var(--color-border)]">{t('agent_history_retained')}</p> : <ChatComposer
                chatId={chat.id}
                chat={chat}
                personas={personas}
                headerInfo={{ id: chat.participants[1], name: chat.name }} // Approx for sticker picker
                quotedMessage={quotedMessage}
                isWaitingForReply={Boolean(
                    typingIndicators?.[chat.id]?.length || editingIndicators?.[chat.id]?.length
                )}
                archiveBlocked={!chatsHydrated||!localChatActionsAvailable}
                onSendMessage={(content, qId) => {
                    const result = sendMessage(chat.id, content, qId);
                    if (result?.success !== true) return result;
                    if (content.startsWith('[STICKER:')) {
                        updateTaskProgress('task_sticker', 1);
                    } else if (!content.startsWith('[')) {
                        updateTaskProgress('task_messages', 1);
                    }
                    return result;
                }}
                onSendSticker={emoji => {
                    // Reuse the local append/save-queue receipt. A failing
                    // post-append observer cannot turn an accepted sticker into
                    // a second, retryable message.
                    const result = queueLocalMessage(chat.id, `[STICKER:${emoji}]`);
                    if (result !== 'queued') return { success: false, error: result === 'busy' ? 'ai_busy' : 'unconfirmed' };
                    try { updateTaskProgress('task_sticker', 1); } catch { /* optional local progress is not the send receipt */ }
                    return { success: true };
                }}
                onCancelQuote={() => setQuotedMessage(null)}
                // Menu Actions
                onOpenGift={() => setShowGiftPanel(++giftFormSequence.current)}
                onOpenRedPacket={() => setShowRedPacketPanel(true)}
                onOpenGame={() => setShowGameSelector(true)}
                onOpenPoll={openPoll}
                onSendFile={handleFileSelect}
                onError={showToast}
            />}

            {/* Overlays */}
            {selectedMessage && (
                <Suspense fallback={null}>
                    <MessageMenu
                        message={selectedMessage}
                        isOwnMessage={selectedMessage.senderId === 'user-me'}
                        isPinned={chat?.pinnedMessages?.includes(selectedMessage.id)}
                        isBookmarked={derivedBookmarkedIds.has(selectedMessage.id)}
                        position={menuPosition}
                        canRecall={canRecallMessage}
                        onClose={() => setSelectedMessage(null)}
                        onCopy={() => showToast(t('message_copied'))}
                        onQuote={setQuotedMessage}
                        onDelete={(id) => { deleteMessage(chat.id, id); showToast(t('message_deleted')); }}
                        onForward={(msg) => { setToast(null); setMessageToForward(msg); setShowForwardModal(true); }}
                        onPin={(msgId, pin) => {
                            pinMessage(chat.id, msgId, pin);
                            showToast(pin ? t('message_pinned') : t('message_unpinned'));
                        }}
                        onBookmark={handleBookmark}
                    />
                </Suspense>
            )}

            {showForwardModal && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <ForwardModal
                        message={messageToForward}
                        onClose={() => { setMessageToForward(null); setShowForwardModal(false); }}
                        onQueued={() => showToast(t('forward_queued'))}
                    />
                </Suspense>
            )}

            {showGiftPanel && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <GiftPanel key={showGiftPanel}
                        recipientId={chat.participants.find(p => p !== 'user-me')}
                        recipientName={chat.name}
                        onClose={() => setShowGiftPanel(current=>current===showGiftPanel?false:current)}
                        onGiftCommitted={accepted=>scheduleGiftNotice(accepted,showGiftPanel,chat.id)}
                    />
                </Suspense>
            )}

            {showRedPacketPanel && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <RedPacketPanel
                        recipientName={chat.name}
                        onClose={() => setShowRedPacketPanel(false)}
                        onSend={handleRedPacketSent}
                    />
                </Suspense>
            )}

            {showGameSelector && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <GameSelectorPanel
                        aiName={chat.name}
                        onClose={() => setShowGameSelector(false)}
                        onSelectGame={(gameId) => {
                            setShowGameSelector(false);
                            setActiveGame(gameId);
                        }}
                    />
                </Suspense>
            )}

            {activeGame === 'rps' && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <RockPaperScissors
                        aiName={chat.name}
                        onClose={() => setActiveGame(null)}
                        onResult={handleGameResult}
                    />
                </Suspense>
            )}

            {activeGame === 'number_guess' && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <NumberGuessGame
                        aiName={chat.name}
                        onClose={() => setActiveGame(null)}
                        onResult={handleGameResult}
                    />
                </Suspense>
            )}

            {activeGame === 'trivia' && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <TriviaQuiz
                        aiName={chat.name}
                        chatId={chat.id}
                        personaId={chat.participants.find(p => p !== 'user-me')}
                        onClose={() => setActiveGame(null)}
                    />
                </Suspense>
            )}

            {activeGame === 'idiom_chain' && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <IdiomChainGame
                        aiName={chat.name}
                        onResult={handleGameResult}
                        onClose={() => setActiveGame(null)}
                    />
                </Suspense>
            )}

            {showPoll && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
                    <div className="bg-[var(--color-bg-white)] border border-[var(--color-border)] rounded-lg w-full max-w-md mx-4 overflow-hidden shadow-2xl animate-scale-in">
                        <Suspense fallback={<ModalLoadingFallback />}>
                            <GroupPoll chatId={id} onClose={()=>setShowPoll(null)} onCreatePoll={handleCreatePoll}/>
                        </Suspense>
                    </div>
                </div>
            )}

            {/* Search Panel */}
            {showSearchPanel && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <MessageSearchPanel
                        currentChatId={chat.id}
                        onClose={() => {
                            navigate(`/chat/${chat.id}`, { replace: true });
                        }}
                        onSelectMessage={(targetChatId, messageId) => {
                            if (isSearchRoute) {
                                navigate(`/chat/${targetChatId}`, {
                                    replace: true,
                                    state: { targetMessageId: messageId }
                                });
                                return;
                            }
                            navigateToMessage(targetChatId, messageId);
                        }}
                    />
                </Suspense>
            )}

            {showBackgroundSettings && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <BackgroundSettingsModal
                        isOpen={true}
                        chatId={chat.id}
                        onClose={() => setShowBackgroundSettings(false)}
                    />
                </Suspense>
            )}

            {/* T07: Bookmark Panel */}
            {showBookmarkPanel && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <BookmarkPanel
                        isOpen={showBookmarkPanel}
                        onClose={() => setShowBookmarkPanel(false)}
                        onNavigateToMessage={navigateToMessage}
                        bookmarks={bookmarks}
                        chats={chats}
                        chatsHydrated={chatsHydrated}
                        personas={personas}
                    />
                </Suspense>
            )}

            {/* T07: Export Modal */}
            {showExportModal && (
                <Suspense fallback={<ModalLoadingFallback />}>
                    <ExportModal
                        chat={chatsHydrated ? chat : null}
                        personas={personas}
                        onClose={() => setShowExportModal(false)}
                    />
                </Suspense>
            )}

            {toast && (
                <div role="status" className="toast">
                    {toast}
                </div>
            )}
        </div>
    );
}
