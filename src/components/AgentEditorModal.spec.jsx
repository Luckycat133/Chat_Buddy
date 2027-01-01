import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import AgentEditorModal from './AgentEditorModal';
vi.mock('../context/LanguageContext', () => ({ useLanguage: () => ({ language: 'en', t: k => k }) }));
const agent = { id: 'custom-agent-a', name: 'Existing', name_zh: 'Existing', systemPrompt: 'Local prompt', skills: [] };
afterEach(() => vi.restoreAllMocks());
it('R27 accepts only one delete while the first durable deletion is pending', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let finish; const onDelete = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const onClose = vi.fn();
    render(<AgentEditorModal isOpen agent={agent} onClose={onClose} onDelete={onDelete} />);
    const button = screen.getByRole('button', { name: 'delete' });
    fireEvent.click(button); fireEvent.click(button);
    expect(onDelete).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(onClose).toHaveBeenCalledOnce();
});
it('R27 completion after a closed editor cannot close a new editor instance', async () => {
    let finish; const onSave = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const onClose = vi.fn();
    const { rerender } = render(<AgentEditorModal isOpen agent={agent} onSave={onSave} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'save' }));
    rerender(<AgentEditorModal isOpen={false} agent={agent} onSave={onSave} onClose={onClose} />);
    rerender(<AgentEditorModal isOpen agent={{ ...agent, id: 'custom-agent-b', name: 'Other' }} onSave={onSave} onClose={onClose} />);
    await act(async () => finish());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Other')).toBeInTheDocument();
});
