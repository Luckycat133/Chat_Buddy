import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TTSButton from './TTSButton';
import { LanguageProvider } from '../../../context/LanguageContext';
import { saveTokens } from '../../../api/cloud-session';

const mocks = vi.hoisted(() => ({
  cloudEnabled: vi.fn(() => true),
  getCloud: vi.fn(),
  requestSpeech: vi.fn(),
  buildSpeechRequest: vi.fn(),
  audio: vi.fn(),
  isMiniMaxConfigured: vi.fn(() => false),
}));

vi.mock('../../../api/cloud-adapter', () => ({
  cloudEnabled: mocks.cloudEnabled,
  getCloud: mocks.getCloud,
}));

vi.mock('../../../services/minimaxService', () => ({
  buildSpeechRequest: mocks.buildSpeechRequest,
  requestSpeech: mocks.requestSpeech,
  isMiniMaxConfigured: mocks.isMiniMaxConfigured,
}));

const base = 'http://localhost:8080';
function audioElement() {
  return {
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    load: vi.fn(),
    paused: false,
    removeAttribute: vi.fn(),
    onended: null,
    onerror: null,
  };
}
const mount = child => render(child, { wrapper: LanguageProvider });

beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset?.());
  mocks.cloudEnabled.mockReturnValue(true);
  mocks.isMiniMaxConfigured.mockReturnValue(false);
  mocks.audio.mockImplementation(function () { return audioElement(); });
  vi.stubGlobal('Audio', mocks.audio);
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:cloud-tts'),
    revokeObjectURL: vi.fn(),
  });
  localStorage.setItem('chat-buddy-lang', JSON.stringify('zh'));
  sessionStorage.clear();
  saveTokens({
    accountId: 'account', actorId: 'actor', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh',
    accessExpiresAt: '2099-01-01T00:00:00Z', refreshExpiresAt: '2099-01-01T00:00:00Z',
  }, base);
});
afterEach(() => {
  cleanup();
  window.dispatchEvent(new Event('pagehide'));
  vi.unstubAllGlobals();
});

describe('TTSButton cloud capability', () => {
  it('synthesizes through the cloud client even when no Vite provider key exists', async () => {
    mocks.getCloud.mockReturnValue({
      baseUrl: base,
      synthesizeSpeech: vi.fn().mockResolvedValue({
        audioBase64: 'QUJD',
        format: 'mp3',
        model: 'speech-2.8-hd',
        durationMs: 1200,
      }),
    });

    mount(<TTSButton text="你好" personaId="actor-1" />);
    fireEvent.click(screen.getByRole('button', { name: '朗读' }));

    await waitFor(() => expect(mocks.audio).toHaveBeenCalledWith('blob:cloud-tts'));
    expect(mocks.getCloud().synthesizeSpeech).toHaveBeenCalledWith({ text: '你好' }, { signal: expect.any(AbortSignal) });
    expect(mocks.requestSpeech).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: '停止' })).toBeEnabled();
  });

  it('surfaces a server capability error instead of fabricating playback', async () => {
    mocks.getCloud.mockReturnValue({
      baseUrl: base,
      synthesizeSpeech: vi.fn().mockRejectedValue(new Error('media tts is not configured')),
    });

    mount(<TTSButton text="未配置时的消息" personaId="actor-2" />);
    fireEvent.click(screen.getByRole('button', { name: '朗读' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('media tts is not configured');
    expect(mocks.audio).not.toHaveBeenCalled();
  });

  it('keeps the legacy provider hidden when cloud mode is off and no key exists', () => {
    mocks.cloudEnabled.mockReturnValue(false);
    const { container } = mount(<TTSButton text="你好" personaId="ai-1" />);
    expect(container).toBeEmptyDOMElement();
  });
});
