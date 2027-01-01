import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BackgroundProvider, useBackground } from './BackgroundContext';
import BackgroundLayer from './BackgroundLayer';
import imageStorage from '../../services/storage/ImageStorageService';
import { DEFAULT_BACKGROUND } from './themes';

vi.mock('../../services/storage/ImageStorageService', () => ({ default: { migrateFromLocalStorage: vi.fn(), getImage: vi.fn(), saveImage: vi.fn(), deleteImage: vi.fn() } }));
const globalKey = 'chat-buddy:background:global-theme';
const chatKey = 'chat-buddy:background:chat-backgrounds';
const oldImage = 'data:image/png;base64,T0xE', newImage = 'data:image/png;base64,TkVX';
const custom = value => ({ ...DEFAULT_BACKGROUND, type: 'custom', value });
const preset = { ...DEFAULT_BACKGROUND, type: 'preset', value: '/backgrounds/cyberpunk.png' };
const settle = async () => { await act(async () => { await Promise.resolve(); }); };
function Page({ chatId }) {
    const { globalTheme, setGlobalTheme, getBackgroundForChat } = useBackground();
    const effective = getBackgroundForChat(chatId);
    return <>
        <output data-testid="global">{globalTheme.value ?? 'none'}</output>
        <output data-testid="effective">{effective.value ?? 'none'}</output>
        <button onClick={() => { void Promise.resolve(setGlobalTheme(preset)).catch(() => {}); }}>Preset</button>
        <BackgroundLayer chatId={chatId} />
    </>;
}

describe('R26 local background authority', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.resetAllMocks();
        imageStorage.migrateFromLocalStorage.mockResolvedValue();
        imageStorage.getImage.mockResolvedValue(null);
    });
    afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

    it('never renders an unresolved IndexedDB image ID as an HTTP path', async () => {
        localStorage.setItem(globalKey, JSON.stringify(custom('img-missing')));
        render(<BackgroundProvider><Page /></BackgroundProvider>);
        await settle();
        expect(screen.queryByRole('img', { name: 'Chat Background' })).not.toBeInTheDocument();
    });

    it('invalidates the same image ID when another tab restores different authoritative bytes', async () => {
        localStorage.setItem(globalKey, JSON.stringify(custom('img-kept')));
        imageStorage.getImage.mockResolvedValue(oldImage);
        render(<BackgroundProvider><Page /></BackgroundProvider>);
        await waitFor(() => expect(screen.getByRole('img', { name: 'Chat Background' })).toHaveAttribute('src', oldImage));
        imageStorage.getImage.mockResolvedValue(newImage);
        act(() => window.dispatchEvent(new Event('chat-buddy:local-backgrounds-changed')));
        await waitFor(() => expect(screen.getByRole('img', { name: 'Chat Background' })).toHaveAttribute('src', newImage));
    });

    it('R26 an old pending image read cannot replace later restored bytes for the same ID', async () => {
        localStorage.setItem(globalKey, JSON.stringify(custom('img-pending')));
        let release;
        const pending = new Promise(resolve => { release = resolve; });
        imageStorage.getImage.mockReturnValue(pending);
        render(<BackgroundProvider><Page /></BackgroundProvider>);
        await waitFor(() => expect(imageStorage.getImage).toHaveBeenCalled());
        imageStorage.getImage.mockResolvedValue(newImage);
        act(() => window.dispatchEvent(new Event('chat-buddy:local-backgrounds-changed')));
        await waitFor(() => expect(screen.getByRole('img', { name: 'Chat Background' })).toHaveAttribute('src', newImage));
        await act(async () => release(oldImage));
        expect(screen.getByRole('img', { name: 'Chat Background' })).toHaveAttribute('src', newImage);
    });

    it('R26 a corrupt restored image can fail decoding without treating its ID as a URL', async () => {
        localStorage.setItem(globalKey, JSON.stringify(custom('img-corrupt')));
        imageStorage.getImage.mockResolvedValue(oldImage);
        render(<BackgroundProvider><Page /></BackgroundProvider>);
        await waitFor(() => expect(screen.getByRole('img', { name: 'Chat Background' })).toHaveAttribute('src', oldImage));
        fireEvent.error(screen.getByRole('img', { name: 'Chat Background' }));
        await waitFor(() => expect(screen.queryByRole('img', { name: 'Chat Background' })).not.toBeInTheDocument());
        expect(JSON.parse(localStorage.getItem(globalKey))).toEqual(custom('img-corrupt'));
    });

    it('R26 resolves a per-chat named day/night preset without mutating the raw per-chat config', async () => {
        const hour = new Date().getHours(), day = hour >= 6 && hour < 18;
        const config = { ...preset, autoSwitch: true, dayValue: day ? 'ai_library' : '', nightValue: day ? '' : 'ai_library' };
        localStorage.setItem(chatKey, JSON.stringify({ a: config }));
        render(<BackgroundProvider><Page chatId="a" /></BackgroundProvider>);
        await waitFor(() => expect(screen.getByTestId('effective')).toHaveTextContent('/backgrounds/library.png'));
        expect(JSON.parse(localStorage.getItem(chatKey))).toEqual({ a: config });
    });

    it('does not publish a selection that localStorage rejected', async () => {
        localStorage.setItem(globalKey, JSON.stringify(DEFAULT_BACKGROUND));
        const store = localStorage.setItem.bind(localStorage);
        vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
            if (key === globalKey) throw new Error('quota');
            return store(key, value);
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        render(<BackgroundProvider><Page /></BackgroundProvider>);
        await settle();
        fireEvent.click(screen.getByRole('button', { name: 'Preset' }));
        await settle();
        expect(screen.getByTestId('global')).toHaveTextContent('none');
        expect(JSON.parse(localStorage.getItem(globalKey))).toEqual(DEFAULT_BACKGROUND);
    });

    it('derives a time-selected display without overwriting the durable manual background', async () => {
        const hour = new Date().getHours();
        const day = hour >= 6 && hour < 18;
        const alternate = '/backgrounds/library.png';
        const raw = { ...preset, autoSwitch: true, dayValue: day ? alternate : '', nightValue: day ? '' : alternate };
        localStorage.setItem(globalKey, JSON.stringify(raw));
        render(<BackgroundProvider><Page /></BackgroundProvider>);
        await waitFor(() => expect(screen.getByTestId('effective')).toHaveTextContent(alternate));
        expect(JSON.parse(localStorage.getItem(globalKey))).toEqual(raw);
    });

    it('updates the selected per-chat background on storage changes while retaining other chat settings', async () => {
        localStorage.setItem(chatKey, JSON.stringify({ a: preset, b: custom('img-b') }));
        render(<BackgroundProvider><Page chatId="a" /></BackgroundProvider>);
        await waitFor(() => expect(screen.getByTestId('effective')).toHaveTextContent(preset.value));
        const replaced = { ...preset, value: '/backgrounds/library.png' };
        localStorage.setItem(chatKey, JSON.stringify({ a: replaced, b: custom('img-b') }));
        act(() => window.dispatchEvent(new StorageEvent('storage', { key: chatKey, newValue: localStorage.getItem(chatKey) })));
        await waitFor(() => expect(screen.getByTestId('effective')).toHaveTextContent(replaced.value));
        expect(JSON.parse(localStorage.getItem(chatKey)).b).toEqual(custom('img-b'));
    });
});
