import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TTSButton from './TTSButton';
import { useTTS } from '../../../hooks/useTTS';
import { LanguageProvider } from '../../../context/LanguageContext';
import { saveTokens, cloudAccountChangedEvent, cloudTokensChangedEvent } from '../../../api/cloud-session';
import { invalidateLocalSpeech } from '../../../services/speechAuthority';
import VoicePlayer from './VoicePlayer';

const mocks = vi.hoisted(() => ({
    enabled: vi.fn(() => true),
    getCloud: vi.fn(),
    configured: vi.fn(() => true),
    synthesizeSpeech: vi.fn(),
    buildSpeechRequest: vi.fn((text, persona, override) => ({ text, persona, voice_setting: override })),
    requestSpeech: vi.fn(),
    playAudio: vi.fn(),
    stopAudio: vi.fn(),
}));
vi.mock('../../../api/cloud-adapter', () => ({ cloudEnabled: mocks.enabled, getCloud: mocks.getCloud }));
vi.mock('../../../services/minimaxService', () => ({
    synthesizeSpeech: mocks.synthesizeSpeech, buildSpeechRequest: mocks.buildSpeechRequest, requestSpeech: mocks.requestSpeech,
    playAudio: mocks.playAudio, stopAudio: mocks.stopAudio, isMiniMaxConfigured: mocks.configured,
}));

const base = 'http://localhost:8080';
const result = (audioBase64 = 'QUJD') => ({ audioBase64, format: 'mp3', model: 'fixture' });
const tokens = (accountId = 'account-a') => ({
    accountId, actorId: 'same-actor', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh',
    accessExpiresAt: '2099-01-01T00:00:00Z', refreshExpiresAt: '2099-01-01T00:00:00Z',
});
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const settle = async (entry, value = result()) => { await act(async () => { entry.resolve(value); await entry.promise; }); };
let cloud, clips, created, revoked, playFailure, playGate, oldCurrent;

class FakeAudio {
    constructor(url) {
        this.src = url;
        this.onended = null; this.onerror = null; this.onpause = null; this.onplaying = null;
        this.paused = true;
        this.play = vi.fn(() => {
            if (playFailure) return Promise.reject(playFailure);
            this.paused = false;
            return playGate?.promise || Promise.resolve();
        });
        this.pause = vi.fn(() => { this.paused = true; });
        this.removeAttribute = key => { if (key === 'src') this.src = ''; };
        this.load = vi.fn();
        clips.push(this);
    }
}
const mount = child => render(child, { wrapper: LanguageProvider });
const control = name => screen.getByRole('button', { name, exact: true });
const on = (tag, name) => within(screen.getByTestId(tag)).getByRole('button', { name, exact: true });
const two = (a, b) => <><div data-testid="first"><TTSButton text={a} personaId="same" /></div><div data-testid="second"><TTSButton text={b} personaId="same" /></div></>;
const click = button => fireEvent.click(button);
const started = async (count) => waitFor(() => expect(clips.filter(clip => clip.play.mock.calls.length)).toHaveLength(count));

beforeEach(() => {
    localStorage.setItem('chat-buddy-lang', JSON.stringify('zh'));
    sessionStorage.clear();
    clips = []; created = []; revoked = []; playFailure = null; playGate = null; oldCurrent = null;
    mocks.enabled.mockReturnValue(true); mocks.configured.mockReturnValue(true);
    cloud = vi.fn().mockResolvedValue(result());
    mocks.getCloud.mockReturnValue({ baseUrl: base, synthesizeSpeech: cloud });
    mocks.requestSpeech.mockReset().mockImplementation(async () => ({ audioBlob: new Blob(['legacy'], { type: 'audio/mpeg' }), voiceId: 'legacy' }));
    mocks.synthesizeSpeech.mockReset().mockImplementation(async () => ({ audioUrl: URL.createObjectURL(new Blob(['legacy'])), voiceId: 'legacy' }));
    mocks.playAudio.mockImplementation(url => {
        if (oldCurrent) oldCurrent.pause();
        oldCurrent = new FakeAudio(url); void oldCurrent.play().catch(() => {}); return oldCurrent;
    });
    mocks.stopAudio.mockImplementation(() => oldCurrent?.pause());
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('URL', {
        ...URL, createObjectURL: vi.fn(blob => { const url = 'blob:fixture:' + created.length; created.push({ url, blob }); return url; }),
        revokeObjectURL: vi.fn(url => revoked.push(url)),
    });
    saveTokens(tokens(), base);
});
afterEach(() => {
    // Clear the session cache and cancel any active synthetic clip before
    // restoring browser primitives. This is not a production fixture hook.
    cleanup();
    act(() => {
        window.dispatchEvent(new Event(cloudAccountChangedEvent));
        window.dispatchEvent(new Event('pagehide'));
    });
    vi.unstubAllGlobals();
});

describe('manual read aloud, one accountable session at a time', () => {
    it('distinguishes messages sharing their first 120 characters', async () => {
        const prefix = 'x'.repeat(120);
        mount(two(prefix + ' first conclusion', prefix + ' second conclusion'));
        click(on('first', '朗读')); await started(1);
        click(on('second', '朗读')); await started(2);
        expect(cloud.mock.calls.map(([input]) => input.text)).toEqual([prefix + ' first conclusion', prefix + ' second conclusion']);
    });
    it('plays the exact cached response again only after another explicit click', async () => {
        mount(<TTSButton text="R30 exact replay" personaId="same" />);
        expect(cloud).not.toHaveBeenCalled();
        click(control('朗读')); await started(1);
        await waitFor(() => expect(control('停止')).toBeEnabled());
        act(() => clips[0].onended?.());
        click(control('朗读')); await started(2);
        expect(cloud).toHaveBeenCalledTimes(1);
    });
    it('does not start a synthesis that resolves after a newer explicit click', async () => {
        const a = deferred(), b = deferred();
        cloud.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
        mount(two('R30 late A', 'R30 winning B'));
        click(on('first', '朗读')); click(on('second', '朗读'));
        await settle(b); await started(1); await settle(a);
        expect(clips).toHaveLength(1);
        expect(on('first', '朗读')).toBeEnabled();
        expect(on('second', '停止')).toBeEnabled();
    });
    it('allows cancelling a pending request and ignores its late result', async () => {
        const a = deferred(); cloud.mockReturnValueOnce(a.promise);
        mount(<TTSButton text="R30 cancelled" personaId="same" />);
        click(control('朗读'));
        click(control('合成中…'));
        await settle(a);
        expect(clips).toHaveLength(0);
        expect(control('朗读')).toBeEnabled();
        expect(cloud).toHaveBeenCalledTimes(1);
        expect(cloud.mock.calls[0][1].signal.aborted).toBe(true);
    });
    it('unmount before settlement never creates an audio element', async () => {
        const a = deferred(); cloud.mockReturnValueOnce(a.promise);
        const view = mount(<TTSButton text="R30 leave conversation" personaId="same" />);
        click(control('朗读')); view.unmount(); await settle(a);
        expect(clips).toHaveLength(0);
    });
    it('a changed message body cancels its former pending playback', async () => {
        const a = deferred(); cloud.mockReturnValueOnce(a.promise);
        const view = mount(<TTSButton text="R30 edit before settlement" personaId="same" />);
        click(control('朗读'));
        view.rerender(<TTSButton text="R30 now different" personaId="same" />);
        await settle(a);
        expect(clips).toHaveLength(0);
        expect(control('朗读')).toBeEnabled();
    });
    it('unmount releases active audio and its object URL', async () => {
        const view = mount(<TTSButton text="R30 detach playing row" personaId="same" />);
        click(control('朗读')); await started(1);
        const url = clips[0].src;
        view.unmount();
        expect(clips[0].pause).toHaveBeenCalled();
        expect(revoked).toContain(url);
    });
    it('preempted controls become idle and delayed old audio events cannot stop the winner', async () => {
        mount(two('R30 old player', 'R30 new player'));
        click(on('first', '朗读')); await started(1);
        await waitFor(() => expect(on('first', '停止')).toBeEnabled());
        const oldEnd = clips[0].onended;
        click(on('second', '朗读')); await started(2);
        await waitFor(() => expect(on('second', '停止')).toBeEnabled());
        expect(on('first', '朗读')).toBeEnabled();
        act(() => oldEnd?.());
        expect(on('first', '朗读')).toBeEnabled();
        expect(clips[1].pause).not.toHaveBeenCalled();
        expect(on('second', '停止')).toBeEnabled();
    });
    it('reports a browser play rejection and returns to a retryable control', async () => {
        playFailure = new DOMException('gesture required', 'NotAllowedError');
        mount(<TTSButton text="R30 denied play" personaId="same" />);
        click(control('朗读')); await started(1);
        expect(await screen.findByRole('alert')).toBeVisible();
        expect(revoked).toHaveLength(1);
        expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
    });
    it('a replacement account cannot replay the previous account cached audio', async () => {
        const view = mount(<TTSButton text="R30 account boundary" personaId="same" />);
        click(control('朗读')); await started(1);
        act(() => clips[0].onended?.());
        view.unmount();
        act(() => saveTokens(tokens('account-b'), base));
        mount(<TTSButton text="R30 account boundary" personaId="same" />);
        click(control('朗读')); await started(2);
        expect(cloud).toHaveBeenCalledTimes(2);
    });
    it('explicit re-sign-in to the same identity stops a pending old lifetime', async () => {
        const a = deferred(); cloud.mockReturnValueOnce(a.promise);
        mount(<TTSButton text="R30 prior lifetime" personaId="same" />);
        click(control('朗读')); act(() => saveTokens(tokens(), base)); await settle(a);
        expect(clips).toHaveLength(0);
        expect(control('朗读')).toBeEnabled();
    });
    it('local history explicitly selects its legacy provider and never calls the cloud TTS API', async () => {
        mount(<TTSButton mode="local" text="R30 local private history" personaId="same" />);
        click(control('朗读')); await started(1);
        expect(cloud).not.toHaveBeenCalled();
    });
    it('an unconfigured legacy provider cannot fall through to the cloud to read local history', () => {
        mocks.configured.mockReturnValue(false);
        const view = mount(<TTSButton mode="local" text="R30 no legacy provider" personaId="same" />);
        expect(view.container).toBeEmptyDOMElement();
    });
    it('does not dereference an unknown signed-in cloud identity on click', async () => {
        sessionStorage.clear();
        mount(<TTSButton text="R30 no account" personaId="same" />);
        click(control('朗读'));
        await act(async () => {});
        expect(cloud).not.toHaveBeenCalled();
        expect(screen.getByRole('alert')).toBeVisible();
    });
    it('each playback releases its own URL while retaining a reusable cached Blob', async () => {
        mount(<TTSButton text="R30 URL lifecycle" personaId="same" />);
        click(control('朗读')); await started(1);
        const first = clips[0].src;
        act(() => clips[0].onended?.());
        expect(revoked).toContain(first);
        click(control('朗读')); await started(2);
        expect(clips[1].src).not.toBe(first);
        expect(cloud).toHaveBeenCalledTimes(1);
    });
    it('rejects unsupported synthesized audio formats instead of labeling them MP3', async () => {
        cloud.mockResolvedValueOnce({ ...result(), format: 'other' });
        mount(<TTSButton text="R30 unsupported result" personaId="same" />);
        click(control('朗读'));
        expect(await screen.findByRole('alert')).toBeVisible();
        expect(clips).toHaveLength(0);
    });
    it('the older hook distinguishes voice overrides for the same text', async () => {
        mocks.enabled.mockReturnValue(false);
        const hook = renderHook(() => useTTS('same'));
        await act(() => hook.result.current.speak('R30 alternate voice', false, { voice_id: 'voice-a' }));
        await act(() => hook.result.current.stop());
        await act(() => hook.result.current.speak('R30 alternate voice', false, { voice_id: 'voice-b' }));
        expect(mocks.requestSpeech.mock.calls.length + mocks.synthesizeSpeech.mock.calls.length).toBe(2);
    });
    it('does not report playing before a browser play promise has settled, and a late promise cannot resurrect a cancelled owner', async () => {
        playGate = deferred();
        mount(<TTSButton text="R30 pending media start" personaId="same" />);
        click(control('朗读')); await started(1);
        expect(control('合成中…')).toBeEnabled();
        click(control('合成中…'));
        await settle(playGate, undefined);
        expect(control('朗读')).toBeEnabled();
        expect(clips[0].pause).toHaveBeenCalled();
        expect(revoked).toHaveLength(1);
        expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
    });
    it('a real decoder failure evicts that exact result and requires an explicit retry', async () => {
        mount(<TTSButton text="R30 corrupt cached bytes" personaId="same" />);
        click(control('朗读')); await started(1);
        await waitFor(() => expect(control('停止')).toBeEnabled());
        act(() => clips[0].onerror?.());
        expect(screen.getByRole('alert')).toBeVisible();
        expect(cloud).toHaveBeenCalledTimes(1);
        click(control('朗读')); await started(2);
        expect(cloud).toHaveBeenCalledTimes(2);
    });
    it('ordinary token rotation retains the exact current cached response', async () => {
        mount(<TTSButton text="R30 token renewal" personaId="same" />);
        click(control('朗读')); await started(1);
        await waitFor(() => expect(control('停止')).toBeEnabled());
        act(() => window.dispatchEvent(new Event(cloudTokensChangedEvent)));
        expect(control('停止')).toBeEnabled();
        act(() => clips[0].onended?.());
        click(control('朗读')); await started(2);
        expect(cloud).toHaveBeenCalledTimes(1);
    });
    it('local data replacement invalidates pending responses and cached local bytes without affecting cloud playback', async () => {
        const hook = renderHook(() => useTTS('same'));
        await act(() => hook.result.current.speak('R30 local replacement', true));
        expect(mocks.requestSpeech).toHaveBeenCalledTimes(1);
        act(invalidateLocalSpeech);
        await act(() => hook.result.current.speak('R30 local replacement', true));
        expect(mocks.requestSpeech).toHaveBeenCalledTimes(2);
        const a = deferred();
        mocks.requestSpeech.mockReturnValueOnce(a.promise);
        let pending;
        act(() => { pending = hook.result.current.speak('R30 local pending'); });
        expect(hook.result.current.isLoading).toBe(true);
        act(invalidateLocalSpeech);
        await act(async () => { a.resolve({ audioBlob: new Blob(['late']) }); await pending; });
        expect(hook.result.current.isLoading).toBe(false);
        expect(clips).toHaveLength(0);
        mount(<TTSButton text="R30 cloud independent" personaId="same" />);
        click(control('朗读')); await started(1);
        await waitFor(() => expect(control('停止')).toBeEnabled());
        act(invalidateLocalSpeech);
        expect(control('停止')).toBeEnabled();
    });
    it('uses a bounded shared least-recently-used cache instead of accumulating object URLs', async () => {
        const hook = renderHook(() => useTTS('same', { maxCacheSize: 2 }));
        const speak = text => act(() => hook.result.current.speak(text, true));
        await speak('cache a'); await speak('cache b'); await speak('cache a'); await speak('cache c');
        expect(mocks.requestSpeech).toHaveBeenCalledTimes(3);
        await speak('cache a'); expect(mocks.requestSpeech).toHaveBeenCalledTimes(3);
        await speak('cache b'); expect(mocks.requestSpeech).toHaveBeenCalledTimes(4);
        expect(created).toHaveLength(0);
    });
    it('explicit real voice audio and synthesized speech cannot claim playback concurrently', async () => {
        const { container } = mount(<><VoicePlayer duration="3s" url="blob:caller-owned" /><TTSButton text="R30 voice replacement" personaId="same" /></>);
        const audio = container.querySelector('audio');
        let paused = false;
        Object.defineProperty(audio, 'paused', { configurable: true, get: () => paused });
        const pause = vi.spyOn(audio, 'pause').mockImplementation(() => { paused = true; });
        fireEvent.play(audio);
        click(control('朗读')); await started(1);
        expect(pause).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(control('停止')).toBeEnabled());
        paused = false;
        fireEvent.play(audio);
        expect(clips[0].pause).toHaveBeenCalledTimes(1);
        expect(control('朗读')).toBeEnabled();
        expect(revoked).not.toContain('blob:caller-owned');
    });
    it('does not silently truncate into an invalid surrogate or read a fenced code block verbatim', async () => {
        mount(<TTSButton text={('x'.repeat(399) + '😀 trailing')} personaId="same" />);
        click(control('朗读')); await started(1);
        expect(cloud.mock.calls[0][0].text).toBe('x'.repeat(399));
        act(() => clips[0].onended?.());
        mount(<TTSButton text={'before ```js\nprivate code\n``` after'} personaId="same" />);
        click(screen.getAllByRole('button', { name: '朗读' }).at(-1)); await started(2);
        expect(cloud.mock.calls[1][0].text).toBe('before （代码块） after');
    });

});
