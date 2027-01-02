import React from 'react';
import { Volume2, VolumeX, Loader2 } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { useLanguage } from '../../../context/LanguageContext';
import { useTTS } from '../../../hooks/useTTS';
import { readAloudText } from '../../../services/speechPlayback';
import { cloudEnabled } from '../../../api/cloud-adapter';

/** Manual only. Timeline callers pass the authority explicitly; the default
 * preserves the historical direct use of this component. */
export default function TTSButton({ text, personaId, className, mode = cloudEnabled() ? 'cloud' : 'local', sourceKey = null }) {
    const { t, language } = useLanguage();
    const spokenText = readAloudText(text, language);
    const { speak, stop, isPlaying, isLoading, configured, error } = useTTS(personaId, {
        mode, sourceKey, sourceText: text, maxCacheSize: 50,
    });
    if (!configured || !spokenText) return null;

    const label = t(isPlaying ? 'tts_stop' : isLoading ? 'tts_loading' : 'tts_read');
    const description = error ? t(error) : null;
    const title = error ? description : isLoading ? t('tts_cancel_loading') :
        isPlaying ? label : t(mode === 'cloud' ? 'tts_cloud_hint' : 'tts_local_hint');
    return (
        <span className="inline-flex items-center gap-1">
            <button
                type="button"
                onClick={() => { if (!stop()) void speak(spokenText); }}
                title={title}
                aria-label={label}
                aria-description={title}
                aria-busy={isLoading || undefined}
                aria-pressed={isPlaying || undefined}
                className={cn(
                    'flex items-center justify-center min-w-8 min-h-8 rounded-full transition-all duration-200',
                    'text-[var(--color-text-muted)] hover:text-[var(--color-primary)]',
                    'hover:bg-[var(--color-bg-active)] active:scale-95',
                    isPlaying && 'text-[var(--color-primary)] bg-[var(--color-bg-active)]',
                    isLoading && 'opacity-70',
                    error && 'text-[var(--color-danger)]',
                    className
                )}
            >
                {isPlaying ? <VolumeX size={14} /> : isLoading ? <Loader2 size={14} className="animate-spin" /> : <Volume2 size={14} />}
            </button>
            {description && (
                <span role="alert" className="max-w-48 break-words text-[11px] text-[var(--color-danger)]">
                    {description}
                </span>
            )}
        </span>
    );
}
