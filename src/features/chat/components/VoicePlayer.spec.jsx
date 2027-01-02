import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import VoicePlayer from './VoicePlayer';
import { LanguageProvider } from '../../../context/LanguageContext';

beforeEach(() => localStorage.setItem('chat-buddy-lang', JSON.stringify('en')));
describe('historical marker stores a duration, not audio bytes', () => {
    it('renders the duration and explicitly explains that no recording exists', () => {
        render(<VoicePlayer duration="3s" url="#" />, { wrapper: LanguageProvider });
        expect(screen.getByText('0:03')).toBeVisible();
        expect(screen.getByText('Recording unavailable')).toBeVisible();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(document.querySelector('audio')).toBeNull();
    });
    it('does not reinterpret a malformed historical duration as playable content', () => {
        render(<VoicePlayer duration="3bad7s" url="#" />, { wrapper: LanguageProvider });
        expect(screen.getByText('Recording unavailable')).toBeVisible();
        expect(screen.queryByText('0:37')).not.toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });
    it('keeps explicit caller-owned audio playable with native controls and reports real decode failures', () => {
        const view = render(<VoicePlayer duration="3s" url="blob:existing-voice" />, { wrapper: LanguageProvider });
        const audio = view.container.querySelector('audio');
        expect(audio).toHaveAttribute('src', 'blob:existing-voice');
        expect(audio).toHaveAttribute('preload', 'none');
        expect(audio).toHaveAttribute('controls');
        const pause = vi.spyOn(audio, 'pause').mockImplementation(() => {});
        Object.defineProperty(audio, 'paused', { value: false, configurable: true });
        fireEvent.play(audio);
        fireEvent.error(audio);
        expect(screen.getByRole('alert')).toHaveTextContent('Audio could not play');
        expect(pause).toHaveBeenCalledTimes(1);
        expect(audio).toHaveAttribute('src', 'blob:existing-voice');
    });
});
