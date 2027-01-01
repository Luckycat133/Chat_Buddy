import React, { useRef, useLayoutEffect, useState } from 'react';
import { Send, X } from 'lucide-react';
import { useLanguage } from '../../../../context/LanguageContext';
import { useDraftSession, useDraftState } from '../../hooks/useDraft';
import { useCloudConversationScope } from '../../hooks/useCloudConversationScope';
import { normalizeQuoteId, quotePreviewText } from '../../hooks/cloudQuoteProjection';

export default function CloudChatComposer(props) {
  const scope = useCloudConversationScope(props.conversationId);
  return <CloudComposerSession key={scope ?? props.conversationId ?? ''} {...props} draftKey={scope} />;
}

function CloudComposerSession(props) {
  const draftSession = useDraftSession(props.draftKey);
  return <CloudComposerEditor {...props} draftSession={draftSession} />;
}

// The route shares this exact draft session with timeline quote selection;
// standalone editors still use the same scoped owner wrapper above.
export function CloudComposerEditor({ draftKey, draftSession, selectedQuote, onSend, sendStatus, focusRequest }) {
  const { t } = useLanguage();
  const {
    draftContent: inputValue, draftQuotedMessageId, setQuotedMessageId,
    updateDraftContent, beginSubmission, pendingCount,
  } = useDraftState(draftSession);
  const quoteId = normalizeQuoteId(draftQuotedMessageId);
  const invalidQuote = Boolean(draftQuotedMessageId && !quoteId);
  const preview = selectedQuote?.id === quoteId ? selectedQuote : null;
  const inputRef = useRef(null);
  const [unexpectedFailure, setUnexpectedFailure] = useState(false);

  useLayoutEffect(() => {
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
      inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 200)}px`;
    }
  }, [inputValue]);

  useLayoutEffect(() => {
    if (focusRequest) inputRef.current?.focus();
  }, [focusRequest]);

  const handleChange = (e) => {
    setUnexpectedFailure(false);
    updateDraftContent(e.target.value);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (invalidQuote) return;
    let submission;
    setUnexpectedFailure(false);
    try {
      submission = beginSubmission();
      if (!submission) return;
      const result = await onSend(submission.content.trim(), submission);
      submission.finish(result?.success === true);
      if (result?.success !== true && result?.success !== false) setUnexpectedFailure(true);
    } catch {
      submission?.finish(false);
      setUnexpectedFailure(true);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  const sending = pendingCount > 0 || sendStatus === 'sending';

  return (
    <div className="composer-wrap">
      {unexpectedFailure && <p role="alert" className="text-sm text-[var(--color-text-muted)]">{t('message_send_unconfirmed')}</p>}
      <div className="composer-box glass-crystal">
        {draftQuotedMessageId && (
          <div data-testid="cloud-draft-quote" className="mb-2 flex items-center gap-2 border-l-2 border-[var(--color-primary)] px-2 text-xs text-[var(--color-text-main)]">
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{t('cloud_quote_draft')}</p>
              <p className="whitespace-pre-wrap break-words">{quotePreviewText(preview, t)}</p>
            </div>
            <button type="button" aria-label={t('cloud_quote_remove')} onClick={() => setQuotedMessageId(null)}
              className="min-h-9 min-w-9 flex items-center justify-center rounded-full hover:bg-[var(--color-bg-hover)]">
              <X size={18} />
            </button>
          </div>
        )}
        <form onSubmit={handleSubmit} className="flex items-end gap-2">
          <div className="composer-input-wrap flex-1">
            <textarea
              ref={inputRef}
              value={inputValue}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              aria-label={t('type_message')}
              placeholder={t('type_message')}
              className="composer-input resize-none overflow-y-auto"
              rows={1}
              disabled={!draftKey}
              // Composer never disabled: the cloud contract allows burst
              // input, and failures are surfaced as retryable alerts instead
              // of locking the input.
            />
          </div>
          <button
            type="submit"
            className="composer-send-btn"
            aria-label={t('send')}
            disabled={!draftKey || invalidQuote || !inputValue.trim()}
          >
            {sending ? (
              <span className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
            ) : (
              <Send size={22} className="ml-0.5" />
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
