import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SPEECH_IDLE, speechConfigured, startSpeech, stopSpeech } from '../services/speechPlayback';

/** Both Read Aloud controls and the legacy hook use the same tab playback
 * authority. Calling speak/autoSpeak is explicit; mounting never makes a
 * provider request. A change of source or owner invalidates its old lease. */
export function useTTS(personaId, options = {}) {
    const { mode = 'local', autoPlay = false, maxCacheSize = 30, sourceKey = null, sourceText = null } = options;
    const owner = useMemo(() => ({ mode, personaId, sourceKey, sourceText }), [mode, personaId, sourceKey, sourceText]);
    const mountedOwner = useRef(null);
    const [snapshot, setSnapshot] = useState(null);
    const current = snapshot?.owner === owner ? snapshot.value : SPEECH_IDLE;
    const configured = speechConfigured(mode);
    useLayoutEffect(() => {
        mountedOwner.current = owner;
        return () => {
            mountedOwner.current = null;
            stopSpeech(owner, false);
        };
    }, [owner]);

    const stop = useCallback(() => stopSpeech(owner), [owner]);
    const speak = useCallback((text, silent = false, override = {}) => {
        if (mountedOwner.current !== owner || !configured) return Promise.resolve();
        return startSpeech({
            owner, mode, personaId, sourceKey, text, override, silent, maxCacheSize,
            notify: value => { if (mountedOwner.current === owner) setSnapshot({ owner, value }); },
        });
    }, [owner, mode, personaId, sourceKey, maxCacheSize, configured]);
    const autoSpeak = useCallback(text => autoPlay ? speak(text) : Promise.resolve(), [autoPlay, speak]);

    return {
        speak, autoSpeak, stop, configured,
        isPlaying: current.state === 'playing',
        isLoading: current.state === 'loading',
        error: current.error,
        lastVoiceId: current.lastVoiceId,
    };
}

export default useTTS;
