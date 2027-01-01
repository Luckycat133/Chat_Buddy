import React, { useRef, useLayoutEffect, useState } from 'react';
import { Send } from 'lucide-react';
import { useLanguage } from '../../../../context/LanguageContext';
import { useDraft } from '../../hooks/useDraft';
import { useCloudConversationScope } from '../../hooks/useCloudConversationScope';

export default function CloudChatComposer(props) {
  const scope = useCloudConversationScope(props.conversationId);
  return <CloudComposerSession key={scope ?? props.conversationId ?? ''} {...props} draftKey={scope} />;
}

function CloudComposerSession({ draftKey, onSend, sendStatus }) {
  const { t } = useLanguage();
  const {
    draftContent: inputValue, updateDraftContent, beginSubmission, pendingCount,
  } = useDraft(draftKey);
  const inputRef = useRef(null);
  const [unexpectedFailure, setUnexpectedFailure] = useState(false);

  useLayoutEffect(() => {
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
      inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 200)}px`;
    }
  }, [inputValue]);

  const handleChange = (e) => {
    setUnexpectedFailure(false);
    updateDraftContent(e.target.value, null);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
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
            disabled={!draftKey || !inputValue.trim()}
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
