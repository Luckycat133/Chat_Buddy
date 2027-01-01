import React, { useLayoutEffect, useMemo } from 'react';
import { useTimelineViewport } from '../../hooks/useTimelineViewport';
import { cn } from '../../../../utils/cn';
import { useLanguage } from '../../../../context/LanguageContext';
import MessageTimeSeparator from '../MessageTimeSeparator';
import { shouldShowTimeSeparator } from '../../../../utils/formatTime';
import { PortableAttachmentSchema } from '../../../../../shared/contracts/portable-backup';
import TTSButton from '../TTSButton';

function CloudMessageBubble({ message, isMe, senderName, onRetry, reply, anchor }) {
  const { t, language } = useLanguage();
  const failed = ['failed', 'conflicted', 'rejected'].includes(message.status);

  if (failed) {
    return (
      <div
        role="alert"
        data-testid="cloud-message-error"
        data-cloud-message-anchor={anchor}
        className="mx-auto my-3 flex max-w-xl items-center justify-between gap-3 rounded-2xl border border-[var(--color-danger)]/30 bg-[var(--color-bg-white)] px-4 py-3 text-sm text-[var(--color-text-main)] shadow-sm"
      >
        <div className="flex-1 min-w-0">
          <p>{t(message.status === 'conflicted' ? 'cloud_message_send_conflicted' : message.status === 'rejected' ? 'cloud_message_send_rejected' : 'cloud_message_send_failed')}</p>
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
            {message.replyToMessageId && <blockquote className="mb-1 border-l pl-2 text-xs break-words">
              {language === 'zh' ? '回复：' : 'Reply to: '}
              {reply ? reply.content.slice(0, 160) : message.replyToMessageId}
            </blockquote>}
            {!assets.some(asset => message.kind === 'image' && inlineImage(asset) === message.content) &&
              <p className="whitespace-pre-wrap break-words text-[16px] leading-relaxed">{message.content}</p>}
            {assets.map((asset, index) => {
              const source = inlineImage(asset);
              return source ? <img key={index} className="max-w-full rounded" loading="lazy" alt={asset.name} src={source} />
                : <p key={index}>{asset.name || asset.id}</p>;
            })}
          </div>
          {!isMe && message.kind === 'text' && (
            <div className="mt-1 flex justify-start">
              <TTSButton text={message.content} personaId={message.senderActorId} />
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

function CloudMessageTimelineSession({ messages, actorMap, currentActorId, onRetry, navigation, onFollowChange, emptyHint }) {
  const { language, t } = useLanguage();
  const { viewportRef, contentRef, onScroll, moveToEdge } = useTimelineViewport(false, {
    anchorAttribute: 'data-cloud-message-anchor', onFollowChange,
  });
  useLayoutEffect(() => {
    if (navigation) moveToEdge(navigation.edge);
  }, [navigation, moveToEdge]);

  const items = useMemo(() => {
    const visible = messages.filter(message => !message.deletedAt);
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
      return {
        key: msg.clientIdempotencyKey ? JSON.stringify([msg.conversationId, msg.senderActorId, msg.clientIdempotencyKey]) : msg.id,
        showTimeSeparator,
        time: msg.createdAt,
        message: msg,
        reply: byId.get(msg.replyToMessageId),
        isMe,
        senderName: sender?.publicName || t('unknown_chat'),
      };
    });
  }, [messages, actorMap, currentActorId, t]);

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
          />
        </React.Fragment>
      ))}
      </div>
    </div>
  );
}
