import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import CharacterMemoryPanel from './CharacterMemoryPanel';
import { memoryStore } from '../core/memory/MemoryStore';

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
    expect(forget).toHaveBeenCalledWith('first');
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
