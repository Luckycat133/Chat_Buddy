import { Link, useNavigate } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { useLanguage } from '../../context/LanguageContext';
import { useCloudConversations } from './hooks/useCloudConversations';

function ChatPreview({ chat, t }) {
  const preview = chat.legacyPreview ?? chat.latest?.preview;
  if (preview) return <span className="block truncate text-sm text-[var(--color-text-muted)]">{preview}</span>;
  if (chat.latest?.kind === 'image') return <span className="text-sm text-[var(--color-text-muted)]">{t('cloud_catalog_image')}</span>;
  if (chat.latest) return <span className="text-sm text-[var(--color-text-muted)]">{t('cloud_catalog_message')}</span>;
  return null;
}

export default function CloudFirstContact() {
  const { t } = useLanguage();
  const navigate = useNavigate();
  const {
    status, items, firstContact, onboarding, error, legacy, refreshing, initializing,
    initializationIssue, pageIndex, nextCursor, refetch, initialize, next, previous, latest,
  } = useCloudConversations();

  return (
    <section data-testid="chat-list" className="relative h-full overflow-auto p-5">
      <header className="mb-4 flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">{t('nav_chats')}</h1>
        {status === 'ready' && (
          <button type="button" onClick={refetch} disabled={refreshing}
            aria-label={t('cloud_catalog_refresh')}
            className="rounded-full p-2 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] disabled:opacity-50">
            <RefreshCw size={20} className={refreshing ? 'animate-spin' : ''} />
          </button>
        )}
      </header>
      {status === 'error' ? (
        <>
          <p role="alert">{t('cloud_conversations_error', { message: error })}</p>
          <button type="button" className="min-h-11 text-[var(--color-primary)]" onClick={refetch}>{t('first_contact_retry')}</button>
        </>
      ) : status !== 'ready' ? <p role="status">{t('first_contact_loading')}</p> : (
        <>
          {legacy && <p role="status" className="mb-3 text-xs text-[var(--color-text-muted)]">{t('cloud_catalog_legacy')}</p>}
          {firstContact && (
            <button type="button" data-testid="first-contact-mira"
              onClick={() => navigate('/chats/' + encodeURIComponent(firstContact.id))}
              className="mb-3 flex w-full flex-col items-start gap-1 overflow-hidden rounded-xl border border-[var(--color-border)] p-4 text-left">
              <strong>{t('first_contact_mira')}</strong>
              <ChatPreview chat={firstContact} t={t} />
              {firstContact.welcomeUnread && <span data-testid="first-contact-unread">{t('first_contact_unread')}</span>}
            </button>
          )}
          {initializing ? <p role="status" className="mb-2 text-sm text-[var(--color-text-muted)]">{t('cloud_catalog_initializing')}</p> :
            onboarding === 'missing' && !firstContact && (
              <div className="mb-3 rounded-xl border border-[var(--color-border)] p-3">
                {initializationIssue && <p role="status" className="text-sm text-[var(--color-text-muted)]">
                  {t(initializationIssue === 'refused' ? 'cloud_catalog_first_unavailable' : 'cloud_catalog_first_failed')}
                </p>}
                <button type="button" className="min-h-9 text-sm font-semibold text-[var(--color-primary)]" onClick={initialize}>
                  {t(initializationIssue ? 'cloud_catalog_first_retry' : 'cloud_catalog_first_start')}
                </button>
              </div>
            )}
          {items.length === 0 && !firstContact && !initializing && <p>{t('cloud_catalog_empty')}</p>}
          <div className="divide-y divide-[var(--color-border)]">
            {items.map(chat => {
              const title = chat.publicName || t('first_contact_other_chat');
              return (
                <Link key={chat.id} aria-label={title} className="block min-w-0 overflow-hidden p-4" to={'/chats/' + encodeURIComponent(chat.id)}>
                  <strong className="block truncate font-medium">{title}</strong>
                  <ChatPreview chat={chat} t={t} />
                </Link>
              );
            })}
          </div>
          {(nextCursor || pageIndex > 0) && (
            <nav aria-label={t('cloud_catalog_navigation')} className="flex flex-wrap items-center justify-center gap-4 py-3 text-sm">
              {pageIndex > 0 && <button type="button" className="min-h-9 text-[var(--color-primary)]" onClick={previous}>{t('cloud_catalog_previous')}</button>}
              {pageIndex > 0 && <button type="button" className="min-h-9 font-semibold text-[var(--color-primary)]" onClick={latest}>{t('cloud_catalog_latest')}</button>}
              {nextCursor && <button type="button" className="min-h-9 text-[var(--color-primary)]" onClick={next}>{t('cloud_catalog_next')}</button>}
            </nav>
          )}
        </>
      )}
    </section>
  );
}
