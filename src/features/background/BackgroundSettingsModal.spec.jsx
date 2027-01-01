import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BackgroundProvider, useBackground } from './BackgroundContext';
import BackgroundSettingsModal from './BackgroundSettingsModal';
import imageStorage from '../../services/storage/ImageStorageService';
import { DEFAULT_BACKGROUND } from './themes';

vi.mock('../../context/LanguageContext', () => ({ useLanguage: () => ({ t: key => key, language: 'en' }) }));
vi.mock('../../services/storage/ImageStorageService', () => ({ default: { migrateFromLocalStorage: vi.fn(), getImage: vi.fn(), saveImage: vi.fn(), deleteImage: vi.fn() } }));
const globalKey = 'chat-buddy:background:global-theme';
const image = 'data:image/jpeg;base64,VEVTVA==';
let finishSave;
let realImage;
function Page({ open = true, chatId }) {
    const { globalTheme, getBackgroundForChat } = useBackground();
    return <><output data-testid="current">{(chatId ? getBackgroundForChat(chatId) : globalTheme).value ?? 'none'}</output>
        <BackgroundSettingsModal isOpen={open} onClose={() => {}} chatId={chatId} /></>;
}
beforeEach(() => {
    vi.resetAllMocks(); localStorage.clear();
    imageStorage.migrateFromLocalStorage.mockResolvedValue();
    imageStorage.getImage.mockResolvedValue(null);
    imageStorage.saveImage.mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
    realImage = window.Image;
    window.Image = class { width = 4; height = 3; naturalWidth = 4; naturalHeight = 3; set src(_v) { queueMicrotask(() => this.onload?.()); } };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() });
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(image);
});
afterEach(() => { window.Image = realImage; vi.restoreAllMocks(); localStorage.clear(); });
async function upload(container) {
    fireEvent.click(screen.getByRole('button', { name: 'background_tab_custom' }));
    const input = container.querySelector('input[type=file][accept="image/*"]');
    fireEvent.change(input, { target: { files: [new File(['image'], 'fixture.png', { type: 'image/png' })] } });
    await waitFor(() => expect(imageStorage.saveImage).toHaveBeenCalledOnce());
}
it('R26 a late upload cannot override a newer explicit preset selection', async () => {
    localStorage.setItem(globalKey, JSON.stringify(DEFAULT_BACKGROUND));
    const { container } = render(<BackgroundProvider><Page /></BackgroundProvider>);
    await upload(container);
    fireEvent.click(screen.getByRole('button', { name: 'background_tab_presets' }));
    fireEvent.click(screen.getByRole('button', { name: /Cyberpunk City/ }));
    await waitFor(() => expect(screen.getByTestId('current')).toHaveTextContent('/backgrounds/cyberpunk.png'));
    await act(async () => finishSave(imageStorage.saveImage.mock.calls[0][0]));
    expect(JSON.parse(localStorage.getItem(globalKey))).toMatchObject({ type: 'preset', value: '/backgrounds/cyberpunk.png' });
    expect(screen.getByTestId('current')).toHaveTextContent('/backgrounds/cyberpunk.png');
    expect(imageStorage.deleteImage).toHaveBeenCalledExactlyOnceWith(imageStorage.saveImage.mock.calls[0][0]);
});
it('R26 closing the settings while bytes are writing cannot apply the late result', async () => {
    localStorage.setItem(globalKey, JSON.stringify(DEFAULT_BACKGROUND));
    const { container, rerender } = render(<BackgroundProvider><Page /></BackgroundProvider>);
    await upload(container);
    rerender(<BackgroundProvider><Page open={false} /></BackgroundProvider>);
    await act(async () => finishSave(imageStorage.saveImage.mock.calls[0][0]));
    expect(JSON.parse(localStorage.getItem(globalKey))).toEqual(DEFAULT_BACKGROUND);
    expect(screen.getByTestId('current')).toHaveTextContent('none');
    expect(imageStorage.deleteImage).toHaveBeenCalledExactlyOnceWith(imageStorage.saveImage.mock.calls[0][0]);
});

it('R26 a maintenance refresh fences an old upload, cleans its new row and allows another file selection', async () => {
    const { container } = render(<BackgroundProvider><Page /></BackgroundProvider>);
    await upload(container);
    const oldId = imageStorage.saveImage.mock.calls[0][0];
    await act(async () => window.dispatchEvent(new Event('chat-buddy:local-backgrounds-changed')));
    await act(async () => finishSave(oldId));
    await waitFor(() => expect(imageStorage.deleteImage).toHaveBeenCalledExactlyOnceWith(oldId));
    expect(screen.getByTestId('current')).toHaveTextContent('none');
    expect(container.querySelector('input[type=file][accept="image/*"]')).toBeEnabled();
});

it('R26 a concurrently committed different background selection beats an earlier upload even before its cross-tab notification', async () => {
    localStorage.setItem(globalKey, JSON.stringify(DEFAULT_BACKGROUND));
    const { container } = render(<BackgroundProvider><Page /></BackgroundProvider>);
    await upload(container);
    const fresh = imageStorage.saveImage.mock.calls[0][0];
    const competing = { ...DEFAULT_BACKGROUND, type: 'preset', value: '/backgrounds/library.png' };
    // A cooperating tab has committed its config but its notification is queued.
    localStorage.setItem(globalKey, JSON.stringify(competing));
    await act(async () => finishSave(fresh));
    expect(JSON.parse(localStorage.getItem(globalKey))).toEqual(competing);
    expect(imageStorage.deleteImage).toHaveBeenCalledExactlyOnceWith(fresh);
});
