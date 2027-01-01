import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../../context/LanguageContext';
import ChatWindow from './ChatWindow';

const fixture = vi.hoisted(() => ({
    chat: { id: 'local-chat', participants: ['user-me', 'other'], name: 'Local', messages: [] },
    queue: vi.fn(), send: vi.fn(), add: vi.fn(), confirm: vi.fn(), outcome: vi.fn(), mark: vi.fn(),
    file: { name: 'fixture.txt', type: 'txt', size: 3, content: 'abc' },
}));
vi.mock('./context/ChatContext', () => ({
    useChat: () => ({ chats: [fixture.chat], personas: [], currentUser: { id: 'user-me' }, sendMessage: fixture.send,
        queueLocalMessage: fixture.queue, markMessagesAsRead: fixture.mark }),
}));
vi.mock('../../context/DocumentContext', () => ({ useDocuments: () => ({ addDocument: fixture.add, confirmDocument: fixture.confirm }) }));
vi.mock('../../context/SocialContext', () => ({ useSocial: () => ({ updateTaskProgress: vi.fn() }) }));
vi.mock('../background/BackgroundLayer', () => ({ default: () => null }));
vi.mock('./components/window/ChatHeader', () => ({ default: () => null }));
vi.mock('./components/window/MessageTimeline', () => ({ default: () => null }));
vi.mock('./components/window/ChatComposer', () => ({
    default: ({ onSendFile }) => <>
        <button onClick={async () => fixture.outcome(await onSendFile(fixture.file, { isCurrent: () => true }))}>Upload fixture</button>
        <button onClick={async () => fixture.outcome(await onSendFile(fixture.file, { documentId: 'doc-1', isCurrent: () => true }))}>Retry fixture note</button>
    </>,
}));
function mount() { return render(<MemoryRouter><LanguageProvider><ChatWindow chatId={fixture.chat.id} /></LanguageProvider></MemoryRouter>); }
const saved = () => ({ ...fixture.file, id: 'doc-1' });
beforeEach(() => {
    localStorage.clear(); localStorage.setItem('chat-buddy-lang', '"en"');
    fixture.add.mockReset().mockResolvedValue(saved());
    fixture.confirm.mockReset().mockResolvedValue(saved());
    fixture.queue.mockReset().mockReturnValue('busy');
    fixture.send.mockReset(); fixture.outcome.mockReset();
});

it('reports the durable local save separately from a busy note and retries against the original stored document', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Upload fixture' }));
    await waitFor(() => expect(fixture.outcome).toHaveBeenCalledWith({ documentId: 'doc-1', marker: 'busy' }));
    expect(fixture.add).toHaveBeenCalledOnce();
    expect(fixture.queue).toHaveBeenCalledWith('local-chat', '[FILE] fixture.txt (3 B)');
    expect(screen.queryByText('File uploaded')).not.toBeInTheDocument();
    fixture.queue.mockReturnValue('queued');
    fireEvent.click(screen.getByRole('button', { name: 'Retry fixture note' }));
    await waitFor(() => expect(fixture.outcome).toHaveBeenLastCalledWith({ documentId: 'doc-1', marker: 'queued' }));
    expect(fixture.add).toHaveBeenCalledOnce();
    expect(fixture.confirm).toHaveBeenCalledWith('doc-1');
    expect(fixture.queue).toHaveBeenCalledTimes(2);
    expect(screen.getByText('File saved locally; chat note queued.')).toBeInTheDocument();
    expect(fixture.send).not.toHaveBeenCalled();
});

it('does not queue a note for a document replaced or deleted after its first durable receipt', async () => {
    fixture.confirm.mockResolvedValue({ ...saved(), content: 'changed' });
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Retry fixture note' }));
    await waitFor(() => expect(fixture.outcome).toHaveBeenCalledWith({ documentId: 'doc-1', marker: 'document_missing' }));
    expect(fixture.queue).not.toHaveBeenCalled();
    expect(fixture.add).not.toHaveBeenCalled();
});

it('never sends the late file marker into a conversation after its owner view was closed', async () => {
    let complete;
    fixture.add.mockImplementation(() => new Promise(ok => { complete = ok; }));
    const { unmount } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Upload fixture' }));
    await waitFor(() => expect(fixture.add).toHaveBeenCalledOnce());
    unmount();
    await act(async () => complete(saved()));
    expect(fixture.queue).not.toHaveBeenCalled();
    expect(fixture.outcome).toHaveBeenCalledWith({ documentId: 'doc-1', marker: 'saved_only' });
});
