import React from 'react';
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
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
