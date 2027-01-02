import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const endpoint = 'https://synthetic-tts.example.test/v1/t2a_v2';
let speech;
beforeAll(async () => {
    vi.stubEnv('VITE_MINIMAX_BASE_URL', 'https://synthetic-tts.example.test');
    vi.stubEnv('VITE_MINIMAX_API_KEY', 'synthetic-fixture-not-a-provider-secret');
    speech = await import('./minimaxService');
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllEnvs());

// Explicit fetch fixture: this covers the actual legacy request builder,
// minimaxPost JSON/abort contract and decoder, not simulated network latency.
const respond = data => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(data), {
    status: 200, headers: { 'content-type': 'application/json' },
}));

describe('legacy provider request and audio bytes', () => {
    it('uses exactly the existing role voice settings and requested override in both the body and receipt', async () => {
        const request = speech.buildSpeechRequest('fixture text', 'ai-1', { pitch: 2 });
        const fetchMock = respond({ base_resp: { status_code: 0 }, data: { audio: '414243' }, extra_info: { audio_length: 1200 } });
        const result = await speech.requestSpeech(request);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe(endpoint);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(request);
        expect(request).toMatchObject({ model: 'speech-2.8-hd', text: 'fixture text', stream: false,
            voice_setting: { voice_id: 'Chinese (Mandarin)_Warm_Girl', pitch: 2, speed: 1, emotion: 'happy' } });
        expect(result).toMatchObject({ voiceId: 'Chinese (Mandarin)_Warm_Girl', durationMs: 1200 });
        expect(result.audioBlob).toBeInstanceOf(Blob);
        expect(result.audioBlob.type).toBe('audio/mpeg');
        expect(result.audioBlob.size).toBe(3);
        expect(result).not.toHaveProperty('audioUrl');
    });
    it.each(['', 'not-hex', '0', 'GG'])('rejects malformed audio bytes %j rather than manufacturing a playable URL', async hex => {
        const fetchMock = respond({ base_resp: { status_code: 0 }, data: { audio: hex } });
        await expect(speech.requestSpeech(speech.buildSpeechRequest('fixture', 'ai-1'))).rejects.toThrow('tts_invalid_audio');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    it('forwards a caller cancellation without relabeling it a provider timeout', async () => {
        const controller = new AbortController();
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
        controller.abort();
        await expect(speech.requestSpeech(speech.buildSpeechRequest('fixture', 'ai-1'), { signal: controller.signal }))
            .rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('aborts an in-flight provider fetch with the caller signal and does not retry it', async () => {
        const controller = new AbortController();
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
            new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })));
        const work = speech.requestSpeech(speech.buildSpeechRequest('fixture', 'ai-1'), { signal: controller.signal });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        controller.abort();
        await expect(work).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
