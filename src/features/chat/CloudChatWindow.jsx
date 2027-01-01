import React, { useEffect, useRef, useState } from 'react';
import { Link, useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, CloudSun, RefreshCw } from 'lucide-react';
import { MIRA_WELCOME_MESSAGE_KEY } from '../../../shared/contracts/message';
import { authedCloudFetch } from '../../api/cloud-adapter';
import { useLanguage } from '../../context/LanguageContext';
import { useCloudMessages } from './hooks/useCloudMessages';
import { useCloudConversationScope } from './hooks/useCloudConversationScope';
import CloudMessageTimeline from './components/cloud/CloudMessageTimeline';
import { CloudComposerEditor } from './components/cloud/CloudChatComposer';
import { useDraftSession, useDraftQuote } from './hooks/useDraft';
import WeatherCapabilitySheet from './components/cloud/WeatherCapabilitySheet';
import { readRestoredCursor } from '../../utils/restoredMessages';

export default function CloudChatWindowRoute() {
  const { conversationId } = useParams();
  const scope = useCloudConversationScope(conversationId);
  const [search] = useSearchParams();
  const route = readRestoredCursor(search);
  // A damaged read-only deep link must never fall through into the live
  // writable editor (including zero, a legal older retained sequence).
  if (route.kind === 'invalid') return <InvalidRestoredLink />;
  const firstSequence = route.cursor;
  // Remount for a different account/backend, conversation or read-only page.
  // Sharing a conversation ID is not sharing the editor or rendered state.
  const viewKey = JSON.stringify([scope, conversationId, firstSequence]);
  return <CloudChatWindow key={viewKey} conversationId={conversationId} firstSequence={firstSequence} scope={scope} />;
}

function InvalidRestoredLink() {
  const { t } = useLanguage();
  return <div role="alert" data-testid="cloud-restore-invalid"
    className="flex flex-col flex-1 items-center justify-center gap-3 px-6 text-center">
    <p>{t('cloud_restore_invalid')}</p>
    <Link to="/chats" className="text-[var(--color-primary)]">{t('back')}</Link>
  </div>;
}

function CloudChatWindow({ conversationId, firstSequence, scope }) {
  const navigate = useNavigate();
  const { t, language } = useLanguage();
  const restoredView = firstSequence !== undefined;
  const draftSession = useDraftSession(restoredView ? null : scope);
  const draftQuoteId = useDraftQuote(draftSession);
  const [quoteFocus, setQuoteFocus] = useState(0);
  const label = (zh, en) => language === 'zh' ? zh : en;
  const [weatherSheetOpen, setWeatherSheetOpen] = useState(false);
  const {
    status,
    refreshing,
    messages,
    error,
    sendStatus,
    sendError,
    sendMessage,
    retryMessage,
    refetch,
    page,
    restoredPage,
    legacy,
    navigation,
    replyPreviews,
    quoteTarget,
    quoteJumpUnavailable,
    selectedQuote,
    selectQuoteMessage,
    jumpToReply,
    older,
    newer,
    latest,
    setFollowing,
    actorMap,
    currentActorId,
  } = useCloudMessages(conversationId, firstSequence, draftQuoteId);

  const postedWelcome = useRef(null);
  const welcomeId = !restoredView && status === 'ready' ? messages.find((message) =>
    message.clientIdempotencyKey === MIRA_WELCOME_MESSAGE_KEY &&
    message.senderActorId !== currentActorId &&
    message.status === 'accepted' && !message.deletedAt)?.id : null;

  // A committed welcome bubble, not opening the chat, triggers the receipt.
  useEffect(() => {
    if (!welcomeId) return undefined;
    const record = () => {
      if (document.visibilityState === 'hidden' || postedWelcome.current === welcomeId) return;
      postedWelcome.current = welcomeId;
      const retry = () => {
        if (postedWelcome.current === welcomeId) postedWelcome.current = null;
      };
      authedCloudFetch('/v1/onboarding/read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId, messageId: welcomeId }),
      }).then(response => {
        if (!response.ok) retry();
      }).catch(retry);
    };
    // A page response finishing in a hidden tab is not a read receipt.
    record();
    document.addEventListener('visibilitychange', record);
    return () => document.removeEventListener('visibilitychange', record);
  }, [conversationId, welcomeId]);

  const handleSend = (content, submission) => sendMessage(content, submission);

  const handleQuote = (messageId) => {
    const id = selectQuoteMessage(messageId);
    if (id) {
      draftSession.setQuotedMessageId(id);
      setQuoteFocus(count => count + 1);
    }
  };

  const handleRetry = (message) => {
    if (message.localOperation && message.canRetry) {
      void retryMessage(message.clientIdempotencyKey);
    }
  };

  if (status === 'loading') {
    return (
      <div className="flex flex-col h-full bg-[var(--color-bg-chat)] flex-1 items-center justify-center text-[var(--color-text-muted)]">
        {t('loading')}
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div
        role="alert"
        data-testid="cloud-chat-error"
        className="flex flex-col h-full bg-[var(--color-bg-chat)] flex-1 items-center justify-center px-8 text-center"
      >
        <p className="text-[var(--color-text-main)] mb-4">{t('cloud_chat_load_error', { message: error })}</p>
        <button
          type="button"
          onClick={refetch}
          className="min-h-11 rounded-full bg-[var(--color-primary)] px-6 font-semibold text-white transition-opacity hover:opacity-90"
        >
          {t('retry')}
        </button>
      </div>
    );
  }

  if (restoredView) {
    const nextCursor = restoredPage?.nextCursor;
    return (
      <div className="flex flex-col h-full bg-[var(--color-bg-chat)] flex-1">
        <header className="flex items-center gap-3 px-4 py-3 border-b border-[var(--color-border)]">
          <h1>{label('已恢复消息（只读）', 'Restored messages (read-only)')}</h1>
          <Link to={`/chats/${conversationId}`}>{label('打开在线会话', 'Open live conversation')}</Link>
          {nextCursor != null && <Link to={`?restoredFrom=${nextCursor}`}>{label('下一页', 'Next page')}</Link>}
        </header>
        <CloudMessageTimeline conversationId={conversationId} messages={messages} actorMap={actorMap}
          currentActorId={currentActorId} replyPreviews={replyPreviews} restoredCursor={firstSequence}
          emptyHint={t('cloud_restore_empty')} />
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[var(--color-bg-chat)] flex-1">
      <header className="flex items-center gap-3 px-4 py-3 border-b border-[var(--color-border)]/50 bg-[var(--color-bg-white)]/40 backdrop-blur-sm">
        <button
          type="button"
          onClick={() => navigate('/chats')}
          className="p-2 rounded-full hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] transition-colors"
          aria-label={t('back')}
        >
          <ArrowLeft size={22} />
        </button>
        <h1 className="text-[17px] font-bold text-[var(--color-text-main)]">{t('cloud_chat_title')}</h1>
        <button
          type="button"
          disabled={refreshing}
          onClick={refetch}
          className="p-2 rounded-full hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] disabled:opacity-50"
          aria-label={t('cloud_messages_refresh')}
        >
          <RefreshCw size={20} className={refreshing ? 'animate-spin' : ''} />
        </button>
        <button
          type="button"
          data-testid="weather-capability-button"
          onClick={() => setWeatherSheetOpen(true)}
          className="ml-auto p-2 rounded-full hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] transition-colors"
          aria-label={t('weather_capability_title')}
        >
          <CloudSun size={20} />
        </button>
      </header>

      <WeatherCapabilitySheet
        open={weatherSheetOpen}
        onClose={() => setWeatherSheetOpen(false)}
      />

      {legacy && (
        <p role="status" className="px-4 py-2 text-xs text-[var(--color-text-muted)] border-b border-[var(--color-border)]">
          {t('cloud_history_legacy')}
        </p>
      )}
      {page && (page.hasOlder || page.hasNewer || page.window !== 'latest') && (
        <nav aria-label={t('cloud_history_navigation')} className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 px-3 py-2 text-xs border-b border-[var(--color-border)]">
          {page.hasOlder && (
            <button type="button" className="min-h-9 text-[var(--color-primary)] hover:underline" onClick={older}>
              {t('cloud_history_earlier')}
            </button>
          )}
          {page.window !== 'latest' && <span role="status" className="text-[var(--color-text-muted)]">{t('cloud_history_browsing')}</span>}
          {page.hasNewer && (
            <button type="button" className="min-h-9 text-[var(--color-primary)] hover:underline" onClick={newer}>
              {t('cloud_history_newer')}
            </button>
          )}
          {page.window !== 'latest' && (
            <button type="button" className="min-h-9 font-semibold text-[var(--color-primary)] hover:underline" onClick={latest}>
              {t('cloud_history_latest')}
            </button>
          )}
        </nav>
      )}
      {quoteJumpUnavailable && (
        <p role="status" className="px-4 py-2 text-xs text-[var(--color-text-muted)]">{t('cloud_quote_jump_unavailable')}</p>
      )}
      <CloudMessageTimeline
        conversationId={conversationId}
        messages={messages}
        actorMap={actorMap}
        currentActorId={currentActorId}
        onRetry={handleRetry}
        onQuote={handleQuote}
        onJumpReply={page ? jumpToReply : undefined}
        replyPreviews={replyPreviews}
        quoteTarget={quoteTarget}
        navigation={navigation}
        onFollowChange={setFollowing}
        emptyHint={page && page.window !== 'latest' ? t('cloud_history_empty') : undefined}
      />

      {sendError && (
        <div
          role="alert"
          data-testid="cloud-composer-error"
          className="mx-4 mb-2 rounded-2xl border border-[var(--color-danger)]/30 bg-[var(--color-bg-white)] px-4 py-2 text-sm text-[var(--color-text-main)] shadow-sm"
        >
          {sendError}
        </div>
      )}

      <CloudComposerEditor
        draftKey={scope}
        draftSession={draftSession}
        selectedQuote={selectedQuote}
        focusRequest={quoteFocus}
        onSend={handleSend}
        sendStatus={sendStatus}
      />
    </div>
  );
}
