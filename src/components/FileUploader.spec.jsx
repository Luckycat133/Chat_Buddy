import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../context/LanguageContext';
import FileUploader from './FileUploader';

function mount(onFileSelect, onClose = vi.fn()) {
    const { container, unmount } = render(<LanguageProvider><FileUploader onFileSelect={onFileSelect} onClose={onClose} /></LanguageProvider>);
    return { input: container.querySelector('input[type="file"]'), onClose, unmount };
}
const file = () => new File(['synthetic text'], 'fixture.txt', { type: 'text/plain' });
const deferred = () => { let resolve; const promise = new Promise(ok => { resolve = ok; }); return { promise, resolve }; };
const select = (input, selected = file()) => fireEvent.change(input, { target: { files: [selected] } });
beforeEach(() => { localStorage.clear(); localStorage.setItem('chat-buddy-lang', '"en"'); });

it('keeps a confirmed document receipt on busy and retries only its note, never a second file save', async () => {
    const send = vi.fn().mockResolvedValueOnce({ documentId: 'doc-1', marker: 'busy' }).mockResolvedValueOnce({ documentId: 'doc-1', marker: 'queued' });
    const { input, onClose } = mount(send);
    select(input);
    await screen.findByText('File saved locally. The chat is busy; its note was not queued.');
    expect(input).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry chat note only' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][1].documentId).toBeUndefined();
    expect(send.mock.calls[1][1].documentId).toBe('doc-1');
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
});

it('never enables automatic or explicit note retry after an unconfirmed queue receipt', async () => {
    const send = vi.fn().mockResolvedValue({ documentId: 'doc-1', marker: 'unknown' });
    const { input, onClose } = mount(send);
    select(input);
    await screen.findByText('File saved locally. The chat note could not be confirmed; do not blindly resend.');
    expect(input).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Retry chat note only' })).not.toBeInTheDocument();
    select(input);
    expect(send).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
});

it('accepts just one rapid input while actual processing or the durable callback is pending', async () => {
    const pending = deferred(), send = vi.fn(() => pending.promise);
    const { input } = mount(send);
    act(() => { select(input); select(input); });
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    select(input);
    expect(send).toHaveBeenCalledOnce();
    await act(async () => pending.resolve({ documentId: 'doc-1', marker: 'queued' }));
});

it('does not pass a file read that finishes after the uploader has unmounted into persistent storage', async () => {
    const pending = deferred(), send = vi.fn();
    const { input, unmount } = mount(send);
    const fake = { name: 'late.txt', size: 3, type: 'text/plain', arrayBuffer: () => pending.promise };
    select(input, fake);
    unmount();
    await act(async () => pending.resolve(Uint8Array.of(97, 98, 99).buffer));
    expect(send).not.toHaveBeenCalled();
});
