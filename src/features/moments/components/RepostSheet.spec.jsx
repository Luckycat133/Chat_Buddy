import React from 'react';
import { expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
const mocks = vi.hoisted(() => ({ restartHook: vi.fn(() => ({ chats: [], sendMessage: vi.fn() })), useChat: vi.fn(() => ({ chats: [{ id: 'existing', name: 'Existing topic' }], sendMessage: vi.fn() })) }));
vi.mock('../../chat/hooks/useChatService', () => ({ useChatService: mocks.restartHook }));
vi.mock('../../chat/context/ChatContext', () => ({ useChat: mocks.useChat }));
vi.mock('../context/MomentsContext', () => ({ useMoments: () => ({ incrementShare: vi.fn(), repostPost: vi.fn() }) }));
vi.mock('../../../context/LanguageContext', () => ({ useLanguage: () => ({ language: 'en', t: k => k }) }));
import RepostSheet from './RepostSheet';
it('R27 opening the sharing sheet uses the existing provider without starting a second ChatEngine', () => {
    render(<RepostSheet post={{ id: 'post', content: 'Synthetic' }} authorName="Local" onClose={() => {}} />);
    expect(screen.getByText('Existing topic')).toBeInTheDocument();
    expect(mocks.restartHook).not.toHaveBeenCalled();
});

it('a retired sharing sheet timer does not close a later opening', async () => {
    vi.useFakeTimers();
    try {
        const close=vi.fn();const sheet=<RepostSheet post={{id:'post',content:'Synthetic'}} authorName="Local" onClose={close}/>;
        const first=render(sheet);fireEvent.click(screen.getByRole('button',{name:/Existing topic$/}));first.unmount();
        const next=render(sheet);await act(async()=>vi.advanceTimersByTime(1300));
        expect(close).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button',{name:/Existing topic$/}));await act(async()=>vi.advanceTimersByTime(1200));
        expect(close).toHaveBeenCalledOnce();next.unmount();
    } finally {vi.useRealTimers();}
});
