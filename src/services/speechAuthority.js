/** Local backup/clear must invalidate ephemeral derived audio too. Synthesized
 * cache audio and playback state are not migration archive fields. */
export const LOCAL_SPEECH_INVALIDATED_EVENT = 'chat-buddy:local-speech-invalidated';

export function invalidateLocalSpeech() {
    globalThis.dispatchEvent?.(new Event(LOCAL_SPEECH_INVALIDATED_EVENT));
}
