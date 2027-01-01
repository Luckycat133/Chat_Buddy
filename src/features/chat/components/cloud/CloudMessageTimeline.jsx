import React, { useLayoutEffect, useMemo, useRef } from 'react';
import { Reply } from 'lucide-react';
import { useTimelineViewport } from '../../hooks/useTimelineViewport';
import { cn } from '../../../../utils/cn';
import { useLanguage } from '../../../../context/LanguageContext';
import MessageTimeSeparator from '../MessageTimeSeparator';
import { shouldShowTimeSeparator } from '../../../../utils/formatTime';
import { PortableAttachmentSchema } from '../../../../../shared/contracts/portable-backup';
import TTSButton from '../TTSButton';
import { canQuoteMessage, quotePreviewText, resolveReplyPreview } from '../../hooks/cloudQuoteProjection';

function messageKey(message) {
  return message.clientIdempotencyKey ? JSON.stringify([message.conversationId, message.senderActorId, message.clientIdempotencyKey]) : message.id;
}

function CloudQuoteSnippet({ preview, onJump }) {
  const { t } = useLanguage();
  const description = <><span className="font-semibold">{t('reply_to')}: </span>{quotePreviewText(preview, t)}</>;
  return (
    <blockquote className="mb-1 border-l pl-2 text-xs whitespace-pre-wrap break-words">
      {onJump ? (
        <button type="button" onClick={onJump} aria-label={t('cloud_quote_open')}
          className="text-left hover:underline focus-visible:underline">{description}</button>
      ) : description}
    </blockquote>
  );
}

function CloudMessageBubble({ message, isMe, senderName, onRetry, onQuote, onJump, reply, anchor }) {
  const { t } = useLanguage();
  const failed = ['failed', 'conflicted', 'rejected'].includes(message.status);

  if (failed) {
    return (
      <div
        role="alert"
        data-testid="cloud-message-error"
        data-cloud-message-anchor={anchor}
        tabIndex={-1}
        className="mx-auto my-3 flex max-w-xl items-center justify-between gap-3 rounded-2xl border border-[var(--color-danger)]/30 bg-[var(--color-bg-white)] px-4 py-3 text-sm text-[var(--color-text-main)] shadow-sm"
      >
        <div className="flex-1 min-w-0">
          <p>{t(message.status === 'conflicted' ? 'cloud_message_send_conflicted' : message.status === 'rejected' ? 'cloud_message_send_rejected' : 'cloud_message_send_failed')}</p>
          {message.replyToMessageId && <CloudQuoteSnippet preview={reply} onJump={onJump} />}
          <p className="mt-1 whitespace-pre-wrap break-words">{message.content}</p>
        </div>
        {message.localOperation && message.canRetry && onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="min-h-11 shrink-0 rounded-full bg-[var(--color-primary)] px-4 font-semibold text-white transition-opacity hover:opacity-90"
            aria-label={t('retry')}
          >
            {t('retry')}
          </button>
        )}
      </div>
    );
  }

  const pending = ['pending', 'queued', 'sending'].includes(message.status);
  const refs = message.structuredPayload?.attachments;
  const assets = Array.isArray(refs) ? refs.flatMap(value => {
    const asset = PortableAttachmentSchema.safeParse(value);
    return asset.success ? [asset.data] : [];
  }) : [];
  const inlineImage = asset => asset.contentBase64 && ['image/png', 'image/jpeg'].includes(asset.mimeType) &&
    /^[A-Za-z0-9+/]+=*$/.test(asset.contentBase64) ? `data:${asset.mimeType};base64,${asset.contentBase64}` : null;


  return (
    <div
      data-testid="cloud-message-bubble"
      data-cloud-message-anchor={anchor}
      data-message-id={message.id}
      tabIndex={-1}
      className={cn(
        'flex mb-2 bubble-enter',
        isMe ? 'justify-end' : 'justify-start',
      )}
    >
      <div className={cn(
        'flex max-w-[92%] sm:max-w-[80%] gap-2.5 min-w-0',
        isMe ? 'flex-row-reverse' : 'flex-row',
      )}>
        {!isMe && (
          <div className="w-9 h-9 rounded-xl overflow-hidden flex-shrink-0 shadow-sm bg-[var(--color-primary)] flex items-center justify-center text-white text-xs font-bold">
            {senderName?.charAt(0)}
          </div>
        )}
        <div className="relative min-w-0 overflow-visible">
          {!isMe && (
            <p className="text-xs text-[var(--color-text-muted)] mb-1 ml-1">{senderName}</p>
          )}
          <div
            className={cn(
              'px-3.5 py-2.5 rounded-[var(--radius-bubble)] shadow-sm border',
              isMe
                ? 'bg-[var(--color-primary)] text-[var(--color-on-primary)] rounded-tr-sm border-transparent'
                : 'bg-[var(--color-bg-white)] text-[var(--color-text-main)] rounded-tl-sm border-[var(--color-border)]',
              pending && 'opacity-70',
            )}
          >
            {message.replyToMessageId && <CloudQuoteSnippet preview={reply} onJump={onJump} />}
            {!assets.some(asset => message.kind === 'image' && inlineImage(asset) === message.content) &&
              <p className="whitespace-pre-wrap break-words text-[16px] leading-relaxed">{message.content}</p>}
            {assets.map((asset, index) => {
              const source = inlineImage(asset);
              return source ? <img key={index} className="max-w-full rounded" loading="lazy" alt={asset.name} src={source} />
                : <p key={index}>{asset.name || asset.id}</p>;
            })}
          </div>
          {((!isMe && message.kind === 'text') || onQuote) && (
            <div className={cn('mt-1 flex items-center gap-2', isMe ? 'justify-end' : 'justify-start')}>
              {!isMe && message.kind === 'text' && <TTSButton text={message.content} personaId={message.senderActorId} />}
              {onQuote && (
                <button type="button" aria-label={t('cloud_quote_action')} title={t('cloud_quote_action')} onClick={onQuote}
                  className="min-h-9 min-w-9 flex items-center justify-center rounded-full text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)]">
                  <Reply size={16} />
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function CloudMessageTimeline(props) {
  return <CloudMessageTimelineSession key={props.conversationId ?? props.messages[0]?.conversationId ?? ''} {...props} />;
}

function CloudMessageTimelineSession({ conversationId, messages, actorMap, currentActorId, onRetry, onQuote, onJumpReply,
  replyPreviews, quoteTarget, navigation, onFollowChange, emptyHint }) {
  const { language, t } = useLanguage();
  const { viewportRef, contentRef, onScroll, moveToEdge, moveToAnchor } = useTimelineViewport(false, {
    anchorAttribute: 'data-cloud-message-anchor', onFollowChange,
  });
  const appliedNavigation = useRef(null);
  const items = useMemo(() => {
    const visible = messages.filter(message => !message.deletedAt && (!conversationId || message.conversationId === conversationId));
    const byId = new Map(visible.map(message => [message.id, message]));
    return visible.map((msg, index) => {
      const prev = index > 0 ? visible[index - 1] : null;
      const showTimeSeparator = shouldShowTimeSeparator(
        prev?.createdAt,
        msg.createdAt,
        5,
      );
      const isMe = msg.senderActorId === currentActorId;
      const sender = isMe
        ? { publicName: t('you') }
        : actorMap.get(msg.senderActorId);
      const reply = resolveReplyPreview(msg, byId, replyPreviews, quoteTarget);
      const replyRow = reply && byId.get(reply.id);
      return {
        key: messageKey(msg),
        showTimeSeparator,
        time: msg.createdAt,
        message: msg,
        reply,
        replyAnchor: replyRow && !replyRow.localOperation ? messageKey(replyRow) : null,
        quoteable: canQuoteMessage(msg),
        isMe,
        senderName: sender?.publicName || t('unknown_chat'),
      };
    });
  }, [conversationId, messages, actorMap, currentActorId, t, replyPreviews, quoteTarget]);

  useLayoutEffect(() => {
    if (!navigation || appliedNavigation.current === navigation.version) return;
    appliedNavigation.current = navigation.version;
    const focused = navigation.focusId && items.find(item => item.message.id === navigation.focusId && !item.message.localOperation);
    if (focused && moveToAnchor(focused.key)) return;
    moveToEdge(navigation.edge === 'focus' ? 'tail' : navigation.edge);
  }, [items, navigation, moveToEdge, moveToAnchor]);

  return (
    <div
      data-testid="cloud-message-timeline"
      ref={viewportRef}
      onScroll={onScroll}
      className="flex-1 min-h-0 overflow-y-auto p-4 pb-20 md:pb-4 custom-scrollbar"
    >
      <div ref={contentRef} className={items.length === 0 ? 'h-full' : undefined}>
      {items.length === 0 && (
        <div className="h-full min-h-[40vh] flex flex-col items-center justify-center text-center px-8">
          <p className="text-sm text-[var(--color-text-muted)] mt-1">
            {emptyHint ?? t('cloud_chat_empty_hint')}
          </p>
        </div>
      )}
      {items.map((item) => (
        <React.Fragment key={item.key}>
          {item.showTimeSeparator && (
            <MessageTimeSeparator timestamp={item.time} language={language} />
          )}
          <CloudMessageBubble
            message={item.message}
            anchor={item.key}
            reply={item.reply}
            isMe={item.isMe}
            senderName={item.senderName}
            onRetry={onRetry ? () => onRetry(item.message) : undefined}
            onQuote={onQuote && item.quoteable ? () => onQuote(item.message.id) : undefined}
            onJump={item.replyAnchor ? () => moveToAnchor(item.replyAnchor) :
              onJumpReply && item.reply && !item.message.localOperation ? () => onJumpReply(item.message.id) : undefined}
          />
        </React.Fragment>
      ))}
      </div>
    </div>
  );
}
