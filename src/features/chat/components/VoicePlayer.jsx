import React, { useLayoutEffect, useState } from 'react';
import { Volume2 } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { useLanguage } from '../../../context/LanguageContext';
import { claimVoiceAudio, stopSpeech } from '../../../services/speechPlayback';

function RealVoicePlayer({ url }) {
    const { t } = useLanguage();
    const [owner] = useState(() => ({}));
    const [failed, setFailed] = useState(false);
    useLayoutEffect(() => () => { stopSpeech(owner, false); }, [owner]);
    return <>
        <audio controls preload="none" src={url} aria-label={t('voice_message')}
            className="max-w-full"
            onPlay={event => { setFailed(false); claimVoiceAudio(owner, event.currentTarget); }}
            onPause={event => { if (event.currentTarget.paused) stopSpeech(owner); }}
            onEnded={() => stopSpeech(owner)}
            onError={() => { stopSpeech(owner); setFailed(true); }} />
        {failed && <span role="alert">{t('tts_playback_failed')}</span>}
    </>;
}

/** Existing local [VOICE:Ns] messages contain a duration marker only.
 * Preserve the historical information without simulating sound or inventing
 * an attachment. Explicit real sources retain native audio playback controls;
 * the current marker-only timeline does not infer a URL from its text. */
export default function VoicePlayer({ duration, url, isMe }) {
    const { t } = useLanguage();
    const match = typeof duration === 'string' ? /^(\d{1,9})s$/.exec(duration) : null;
    const seconds = match ? Number(match[1]) : typeof duration === 'number' ? duration : NaN;
    const valid = Number.isSafeInteger(seconds) && seconds >= 0;
    const source = typeof url === 'string' ? url.trim() : '';
    const hasAudio = Boolean(source && source !== '#');
    return (
        <div className={cn('flex flex-wrap items-center gap-2 px-3 py-2.5 rounded-2xl border text-sm',
            isMe ? 'bg-[var(--color-bg-active)] text-[var(--color-text-main)]' : 'bg-[var(--color-bg-white)] text-[var(--color-text-main)]')}>
            <Volume2 size={18} aria-hidden="true" />
            {valid && <span>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>}
            {hasAudio ? <RealVoicePlayer key={source} url={source} /> : <span>{t('voice_recording_missing')}</span>}
        </div>
    );
}

/** Presentation-only helper retained for callers that already own recording. */
export function VoiceRecorder({ isRecording, duration }) {
    const { t } = useLanguage();
    if (!isRecording) return null;
    return <div role="status" className="flex items-center gap-2 px-4 py-2 bg-red-50 text-red-500 rounded-full">
        <span className="w-2 h-2 bg-red-500 rounded-full animate-pulse" aria-hidden="true" />
        <span className="text-sm font-medium">{t('voice_message')} {duration}s</span>
    </div>;
}
