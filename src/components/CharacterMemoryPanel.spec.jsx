import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render as renderView, screen } from '@testing-library/react';
import CharacterMemoryPanel from './CharacterMemoryPanel';
import { memoryStore } from '../core/memory/MemoryStore';
import { LanguageProvider } from '../context/LanguageContext';
import { getMemoryConsent } from '../core/memory/memoryConsent';
const render = ui => renderView(ui, { wrapper: LanguageProvider });
beforeEach(() => { localStorage.clear(); localStorage.setItem('chat-buddy-lang', '"en"'); });

afterEach(() => vi.restoreAllMocks());

async function openPanel() {
    const facts = ['first', 'second'].map((id) => ({
        id, characterId: 'sample', fact: id, category: 'fact', importance: 6,
    }));
    vi.spyOn(memoryStore, 'getAllFactsForUI').mockResolvedValue(facts);
    render(<CharacterMemoryPanel character={{ id: 'sample', name: 'Sample' }} onClose={() => {}} />);
    await screen.findByText('first');
}

it('keeps a fact visible through a failed forget and allows retry', async () => {
    const forget = vi.spyOn(memoryStore, 'forgetFact')
        .mockRejectedValueOnce(new Error('transaction aborted'))
        .mockResolvedValueOnce(undefined);
    await openPanel();
    const button = screen.getAllByTitle('Forget this memory')[0];
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent(/try again/i);
    expect(screen.getByText('first')).toBeInTheDocument();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await screen.findByText('1 remembered fact');
    expect(screen.queryByText('first')).toBeNull();
    expect(screen.getByText('second')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(forget).toHaveBeenCalledTimes(2);
    expect(forget).toHaveBeenCalledWith('first', { expectedRecord: expect.objectContaining({ id: 'first', characterId: 'sample', fact: 'first' }) });
});

it('keeps all facts and prevents overlapping actions while a clear is pending', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let commit;
    const pending = new Promise((resolve) => { commit = resolve; });
    const forget = vi.spyOn(memoryStore, 'forgetAllFacts')
        .mockRejectedValueOnce(new Error('transaction aborted'))
        .mockReturnValueOnce(pending);
    await openPanel();
    const clear = screen.getByRole('button', { name: 'Clear All Memories' });
    fireEvent.click(clear);
    await screen.findByRole('alert');
    expect(screen.getByText('2 remembered facts')).toBeInTheDocument();
    expect(clear).toBeEnabled();
    fireEvent.click(clear);
    expect(clear).toBeDisabled();
    expect(screen.getByTitle('Refresh')).toBeDisabled();
    expect(screen.getAllByTitle('Forget this memory')[0]).toBeDisabled();
    expect(screen.getByText('2 remembered facts')).toBeInTheDocument();
    await act(async () => { commit(); });
    expect(screen.getByText('No memories yet')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(forget).toHaveBeenCalledTimes(2);
    expect(forget).toHaveBeenCalledWith('sample');
});

it('canceling the confirmation does not call the store', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const forget = vi.spyOn(memoryStore, 'forgetAllFacts');
    await openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Clear All Memories' }));
    expect(forget).not.toHaveBeenCalled();
    expect(screen.getByText('2 remembered facts')).toBeInTheDocument();
});

it('R28 distinguishes a failed read from a genuinely empty memory library and permits retry', async () => {
    const read = vi.spyOn(memoryStore, 'getAllFactsForUI')
        .mockRejectedValueOnce(new Error('late read abort'))
        .mockResolvedValueOnce([{ id: 'restored', characterId: 'sample', fact: 'Recovered memory', category: 'fact', importance: 6 }]);
    render(<CharacterMemoryPanel character={{ id: 'sample', name: 'Sample' }} onClose={() => {}} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not read/i);
    expect(screen.queryByText('No memories yet')).toBeNull();
    fireEvent.click(screen.getByTitle('Refresh'));
    expect(await screen.findByText('Recovered memory')).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
});
it('R28 a late refresh from an old character cannot replace a newly selected memory panel', async () => {
    const fact = (id, characterId) => ({ id, characterId, fact: id, category: 'fact', importance: 6 });
    let finish;
    vi.spyOn(memoryStore, 'getAllFactsForUI')
        .mockResolvedValueOnce([fact('Old memory', 'a')])
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce([fact('New memory', 'b')]);
    const view = render(<CharacterMemoryPanel character={{ id: 'a', name: 'A' }} onClose={() => {}} />);
    await screen.findByText('Old memory');
    fireEvent.click(screen.getByTitle('Refresh'));
    view.rerender(<CharacterMemoryPanel character={{ id: 'b', name: 'B' }} onClose={() => {}} />);
    await screen.findByText('New memory');
    await act(async () => finish([fact('Late former character', 'a')]));
    expect(screen.queryByText('Late former character')).toBeNull();
    expect(screen.getByText('New memory')).toBeInTheDocument();
});
it('R28 a late clear receipt for a previous character cannot remove a new character’s facts', async () => {
    const fact = (id, characterId) => ({ id, characterId, fact: id, category: 'fact', importance: 6 });
    let finish; vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(memoryStore, 'forgetAllFacts').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    vi.spyOn(memoryStore, 'getAllFactsForUI')
        .mockResolvedValueOnce([fact('Old memory', 'a')]).mockResolvedValueOnce([fact('New memory', 'b')]);
    const view = render(<CharacterMemoryPanel character={{ id: 'a', name: 'A' }} onClose={() => {}} />);
    await screen.findByText('Old memory');
    fireEvent.click(screen.getByRole('button', { name: 'Clear All Memories' }));
    view.rerender(<CharacterMemoryPanel character={{ id: 'b', name: 'B' }} onClose={() => {}} />);
    await screen.findByText('New memory');
    await act(async () => finish());
    expect(screen.getByText('New memory')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear All Memories' })).toBeEnabled();
});

it('R28 memory and role sharing start disabled and only this panel can opt its own character in', async () => {
    vi.spyOn(memoryStore, 'getAllFactsForUI').mockResolvedValue([]);
    render(<CharacterMemoryPanel character={{ id: 'sample', name: 'Sample' }} onClose={() => {}} />);
    await screen.findByText('No memories yet');
    const enable = screen.getByRole('checkbox', { name: 'Remember future messages' });
    const share = screen.getByRole('checkbox', { name: 'Allow other authorized characters to request these memories' });
    expect(enable).not.toBeChecked();
    expect(share).toBeDisabled();
    fireEvent.click(enable);
    await vi.waitFor(() => expect(enable).toBeChecked());
    expect(getMemoryConsent('sample')?.share).toBe(false);
    expect(getMemoryConsent('other')).toBeNull();
    await vi.waitFor(() => expect(share).toBeEnabled());
    fireEvent.click(share);
    await vi.waitFor(() => expect(share).toBeChecked());
    expect(getMemoryConsent('sample')?.share).toBe(true);
    await vi.waitFor(() => expect(enable).toBeEnabled());
    fireEvent.click(enable);
    await vi.waitFor(() => expect(enable).not.toBeChecked());
    expect(share).not.toBeChecked();
    expect(getMemoryConsent('sample')).toBeNull();
});
