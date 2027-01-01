import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../context/LanguageContext';
import KnowledgeBasePanel from './KnowledgeBasePanel';

const mock = vi.hoisted(() => ({ addDocument: vi.fn(), removeDocuments: vi.fn(), toggleRAG: vi.fn(), refresh: vi.fn(), state: {} }));
vi.mock('../context/DocumentContext', () => ({
    useDocuments: () => ({ documents: [], indexedChunks: [], ragEnabled: true, status: 'ready',
        addDocument: mock.addDocument, removeDocuments: mock.removeDocuments, toggleRAG: mock.toggleRAG, refresh: mock.refresh, ...mock.state }),
}));
function mount() {
    const { container } = render(<LanguageProvider><KnowledgeBasePanel onClose={() => {}} /></LanguageProvider>);
    return container.querySelector('input[type="file"]');
}
function select(input, file) { fireEvent.change(input, { target: { files: [file] } }); }
beforeEach(() => {
    localStorage.clear(); localStorage.setItem('chat-buddy-lang', '"en"');
    mock.state = {}; mock.addDocument.mockReset().mockResolvedValue({ id: 'saved' });
    mock.removeDocuments.mockReset(); mock.refresh.mockReset(); mock.toggleRAG.mockClear();
});

it('rejects unsupported and oversize files at the actual knowledge-base input instead of saving arbitrary text', async () => {
    const input = mount();
    const unsafe = { name: 'synthetic.bin', size: 12, type: 'application/octet-stream', text: async () => 'synthetic' };
    select(input, unsafe);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Unsupported file type'));
    expect(mock.addDocument).not.toHaveBeenCalled();
    const large = { name: 'huge.txt', size: 5 * 1024 * 1024 + 1, type: 'text/plain', text: async () => 'synthetic' };
    select(input, large);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('File too large'));
    expect(mock.addDocument).not.toHaveBeenCalled();
});

it('snapshots one upload operation even if another change event arrives while the first save is pending', async () => {
    let finish;
    mock.addDocument.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const input = mount();
    const first = new File(['first'], 'first.txt', { type: 'text/plain' });
    const second = new File(['second'], 'second.txt', { type: 'text/plain' });
    select(input, first);
    await waitFor(() => expect(mock.addDocument).toHaveBeenCalledTimes(1));
    select(input, second);
    await act(async () => { await Promise.resolve(); });
    expect(mock.addDocument).toHaveBeenCalledTimes(1);
    await act(async () => finish({ id: 'saved' }));
});

it('does not describe a failed local storage read as an empty knowledge base or permit edits until reloaded', () => {
    mock.state = { status: 'error', storageError: 'synthetic read failure' };
    const input = mount();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read the local knowledge base');
    expect(input).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retry loading documents' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading documents' }));
    expect(mock.refresh).toHaveBeenCalledOnce();
});
