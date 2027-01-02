import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../../context/LanguageContext';
import { UserProvider } from '../../context/UserContext';
import ChatWindow from './ChatWindow';

const fixture = vi.hoisted(() => ({
    chats: [], personas: [{ id: 'ai-1', name: 'Luna', name_zh: '露娜' }, { id: 'ai-2', name: 'Max', name_zh: '麦克斯' }],
    mark: vi.fn(), greet: vi.fn(), bookmark: vi.fn(), unbookmark: vi.fn(),
}));
vi.mock('./context/ChatContext', () => ({
    useChat: () => ({ chats: fixture.chats, personas: fixture.personas, currentUser: { id: 'user-me', name: 'You' },
        markMessagesAsRead: fixture.mark, triggerGreeting: fixture.greet, bookmarkMessage: fixture.bookmark, unbookmarkMessage: fixture.unbookmark, chatsHydrated: true }),
}));
vi.mock('../../context/DocumentContext', () => ({ useDocuments: () => ({}) }));
vi.mock('../../context/SocialContext', () => ({ useSocial: () => ({ updateTaskProgress: vi.fn() }) }));
vi.mock('../background/BackgroundLayer', () => ({ default: () => null }));
vi.mock('./components/window/ChatComposer', () => ({ default: () => null }));
vi.mock('./components/window/MessageTimeline', () => ({
    default: ({ chat, focusMessageId, onContextMenu }) => <>
        <output data-testid="focus">{chat.id}:{focusMessageId || ''}</output>
        {chat.messages.map(msg => <button key={msg.id} onContextMenu={e => onContextMenu(e, msg)}>{msg.id}</button>)}
    </>,
}));

const ts = '2024-05-01T10:00:00Z';
const msg = (id, content, extra = {}) => ({ id, content, senderId: 'ai-1', timestamp: ts, ...extra });
const chat = (id, messages) => ({ id, name: id, participants: ['user-me', 'ai-1'], messages, createdAt: ts });
const url = () => screen.getByTestId('url').textContent;
function Locations() {
    const location = useLocation();
    return <output data-testid="url">{location.pathname}</output>;
}
function App({ path = '/chat/source/search' }) {
    return <MemoryRouter initialEntries={[path]}><LanguageProvider><UserProvider>
        <Locations /><Routes><Route path="/chat/:id" element={<ChatWindow />} /><Route path="/chat/:id/search" element={<ChatWindow />} /></Routes>
    </UserProvider></LanguageProvider></MemoryRouter>;
}
const input = () => screen.getByPlaceholderText('Search messages...');
const dialog = () => screen.getByRole('dialog');

beforeEach(() => {
    localStorage.clear(); localStorage.setItem('chat-buddy-lang', '"en"');
    fixture.chats = [chat('source', [msg('same-id', 'Source phrase')]),
        chat('target', [msg('same-id', 'Unique target phrase'), msg('media', '[IMG:data:image/png;base64,syntheticpayload]'),
            msg('generated', 'Here is the report', { generatedFiles: [{ filename: 'example-report.txt', content: 'file bytes' }] }),
            msg('recalled', 'Hidden target phrase', { recalled: true }),
            msg('stream', 'Transient target phrase', { type: 'ai_stream' }),
            msg('tool', 'Transient target phrase', { type: 'tool_event' }),
            msg('error', 'Transient target phrase', { type: 'ai_error' })])];
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

it('opens the chosen result in its actual conversation rather than the previous route', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'All Chats' }));
    fireEvent.change(input(), { target: { value: 'Unique target phrase' } });
    fireEvent.click(await screen.findByRole('button', { name: /Unique target phrase/ }));
    expect(url()).toBe('/chat/target');
    expect(screen.getByTestId('focus')).toHaveTextContent('target:same-id');
});

it('never offers a prior query result while a new query is pending', async () => {
    render(<App />);
    fireEvent.change(await screen.findByPlaceholderText('Search messages...'), { target: { value: 'Source phrase' } });
    expect(await screen.findByRole('button', { name: /Source phrase/ })).toBeVisible();
    fireEvent.change(input(), { target: { value: 'other phrase' } });
    expect(screen.queryByRole('button', { name: /Source phrase/ })).not.toBeInTheDocument();
});

it('searches trimmed keywords and only settled conversation messages', async () => {
    render(<App path="/chat/target/search" />);
    fireEvent.change(await screen.findByPlaceholderText('Search messages...'), { target: { value: '  target phrase  ' } });
    expect(await screen.findByRole('button', { name: /Unique target phrase/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Hidden target phrase|Transient target phrase/ })).not.toBeInTheDocument();
});

it('browses media by type without copying inline image bytes into a result', async () => {
    render(<App path="/chat/target/search" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Image', exact: true }));
    expect(await screen.findByRole('button', { name: /target.*Image/ })).toBeVisible();
    expect(dialog()).not.toHaveTextContent('syntheticpayload');
});

it('finds generated-file names through the File filter', async () => {
    render(<App path="/chat/target/search" />);
    fireEvent.click(await screen.findByRole('button', { name: 'File', exact: true }));
    fireEvent.change(input(), { target: { value: 'example-report.txt' } });
    expect(await screen.findByRole('button', { name: /example-report.txt/ })).toBeVisible();
    expect(dialog()).not.toHaveTextContent('file bytes');
});

it('uses current bookmark source text and does not navigate to a recalled source', async () => {
    localStorage.setItem('chat-buddy:message-bookmarks', JSON.stringify([
        { chatId: 'target', messageId: 'same-id', content: 'Stale snapshot', senderId: 'ai-1', chatName: 'target', bookmarkedAt: ts },
        { chatId: 'target', messageId: 'recalled', content: 'Retracted saved snapshot', senderId: 'ai-1', chatName: 'target', bookmarkedAt: ts },
    ]));
    render(<App path="/chat/source" />);
    fireEvent.click(screen.getByRole('button', { name: 'Bookmarks' }));
    const shelf = await screen.findByRole('dialog', { name: 'Bookmarks' });
    expect(shelf).toHaveTextContent('Unique target phrase');
    expect(shelf).not.toHaveTextContent('Stale snapshot');
    expect(shelf).not.toHaveTextContent('Retracted saved snapshot');
    expect(within(shelf).getAllByRole('button', { name: 'View Message' })).toHaveLength(1);
});

it('does not defer a selected export until after the dialog is closed', async () => {
    localStorage.setItem('chat-buddy-user-profile', JSON.stringify({ id: 'user-me', nickname: 'Robert' }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const objectURL = globalThis.URL.createObjectURL;
    const revokeURL = globalThis.URL.revokeObjectURL;
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:synthetic');
    globalThis.URL.revokeObjectURL = vi.fn();
    try {
        render(<App path="/chat/source" />);
        fireEvent.click(screen.getByRole('button', { name: 'Export Chat' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Export', exact: true }));
        expect(click).toHaveBeenCalledOnce();
        expect(screen.queryByRole('dialog', { name: 'Export Chat' })).not.toBeInTheDocument();
    } finally {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 320)); });
        globalThis.URL.createObjectURL = objectURL;
        globalThis.URL.revokeObjectURL = revokeURL;
    }
});

it('keeps the bookmark list synchronized after a cross-tab removal', async () => {
    const key = 'chat-buddy:message-bookmarks';
    localStorage.setItem(key, JSON.stringify([{ chatId: 'source', messageId: 'same-id', content: 'Source phrase', senderId: 'ai-1', bookmarkedAt: ts }]));
    render(<App path="/chat/source" />);
    fireEvent.click(screen.getByRole('button', { name: 'Bookmarks' }));
    const shelf = await screen.findByRole('dialog', { name: 'Bookmarks' });
    expect(shelf).toHaveTextContent('Source phrase');
    act(() => {
        localStorage.setItem(key, '[]');
        window.dispatchEvent(new StorageEvent('storage', { key, newValue: '[]' }));
    });
    expect(shelf).not.toHaveTextContent('Source phrase');
    expect(shelf).toHaveTextContent('No bookmarks yet');
});

it('re-reads the bookmark shelf on reopening after a failed read', async () => {
    const key = 'chat-buddy:message-bookmarks';
    localStorage.setItem(key, JSON.stringify([{ chatId: 'source', messageId: 'same-id', content: 'Source phrase', senderId: 'ai-1', bookmarkedAt: ts }]));
    render(<App path="/chat/source" />);
    const read = localStorage.getItem.bind(localStorage);
    const failure = vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
        if (name === key) throw new Error('synthetic read failure');
        return read(name);
    });
    try {
        fireEvent.click(screen.getByRole('button', { name: 'Bookmarks' }));
        const shelf = await screen.findByRole('dialog', { name: 'Bookmarks' });
        expect(shelf).toHaveTextContent('Could not read bookmarks.');
        expect(shelf).not.toHaveTextContent('Source phrase');
        fireEvent.click(within(shelf).getByRole('button', { name: 'Close' }));
    } finally { failure.mockRestore(); }
    fireEvent.click(screen.getByRole('button', { name: 'Bookmarks' }));
    const shelf = await screen.findByRole('dialog', { name: 'Bookmarks' });
    expect(shelf).toHaveTextContent('Source phrase');
});
