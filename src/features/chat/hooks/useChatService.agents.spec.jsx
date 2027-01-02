import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
const mocks = vi.hoisted(() => ({ getAll: vi.fn(), save: vi.fn(), delete: vi.fn(), decay: vi.fn() }));
vi.mock('../../../core/agents/AgentStore', () => ({ agentStore: { getAllAgents: mocks.getAll, saveAgent: mocks.save, deleteAgent: mocks.delete } }));
vi.mock('../../../services/storage/ChatStorageService', () => ({ default: { migrateFromLocalStorage: vi.fn().mockResolvedValue(), loadChats: vi.fn().mockResolvedValue(null), saveChats:vi.fn().mockResolvedValue({status:'committed'}) } }));
vi.mock('../../../core/memory/MemoryStore', () => ({ memoryStore: { applyDecay: mocks.decay } }));
import { useChatService } from './useChatService';
import { chatEngine } from '../../../core/chat/ChatEngine';
const agent = { id: 'custom-agent-cold', name: 'Cold Assistant', systemPrompt: 'Synthetic prompt', agentType: 'task-specialist', isCustom: true, createdAt: 1, updatedAt: 1 };
function Probe() {
    const service = useChatService();
    const [receipt, setReceipt] = React.useState(null);
    return <><output data-testid="agents">{service.personas.map(p => p.name).join(',')}</output>
        <output data-testid="status">{service.localAgentCatalog?.status}</output>
        <output data-testid="receipt">{receipt}</output>
        <button onClick={() => service.refreshCustomAgents()}>Refresh</button>
        <button onClick={() => service.saveCustomAgent({ name: 'Synthetic', systemPrompt: 'Local' }).then(id => setReceipt(id), () => setReceipt('failed'))}>Save</button></>;
}
beforeEach(() => { localStorage.clear(); mocks.getAll.mockReset().mockResolvedValue([agent]); mocks.decay.mockResolvedValue(); });
afterEach(() => { chatEngine.destroy(); vi.restoreAllMocks(); localStorage.clear(); });
it('R27 a fresh global chat provider loads a local assistant without visiting its catalog page', async () => {
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('agents')).toHaveTextContent('Cold Assistant'));
    expect(chatEngine.personas.find(persona => persona.id === agent.id)).toMatchObject({ name: 'Cold Assistant' });
});
it('R27 a store replacement removes obsolete runtime authority and admits the new committed row', async () => {
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('agents')).toHaveTextContent('Cold Assistant'));
    const next = { ...agent, name: 'Restored Assistant', systemPrompt: 'New local prompt' };
    mocks.getAll.mockResolvedValue([next]);
    act(() => window.dispatchEvent(new CustomEvent('chat-buddy:local-agents-changed', { detail: { id: null } })));
    await waitFor(() => expect(screen.getByTestId('agents')).toHaveTextContent('Restored Assistant'));
    expect(screen.getByTestId('agents')).not.toHaveTextContent('Cold Assistant');
    mocks.getAll.mockResolvedValue([]);
    act(() => window.dispatchEvent(new CustomEvent('chat-buddy:local-agents-changed', { detail: { id: null } })));
    await waitFor(() => expect(screen.getByTestId('agents')).not.toHaveTextContent('Restored Assistant'));
    expect(chatEngine.personas.some(persona => persona.id === agent.id)).toBe(false);
});

it('R27 a failed post-commit catalog read preserves the save receipt and exposes retry', async () => {
    mocks.save.mockResolvedValueOnce('custom-agent-new');
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    mocks.getAll.mockRejectedValueOnce(new Error('Synthetic IDB read failure after commit'));
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(screen.getByTestId('receipt')).toHaveTextContent('custom-agent-new'));
    expect(screen.getByTestId('status')).toHaveTextContent('error');
    expect(screen.getByTestId('agents')).not.toHaveTextContent('Cold Assistant');
    const newRow = { ...agent, id: 'custom-agent-new', name: 'Newly Committed' };
    mocks.getAll.mockResolvedValue([agent, newRow]);
    fireEvent.click(screen.getByText('Refresh'));
    await waitFor(() => expect(screen.getByTestId('agents')).toHaveTextContent('Newly Committed'));
    expect(screen.getByTestId('status')).toHaveTextContent('ready');
    expect(mocks.save).toHaveBeenCalledOnce();
});
it('R27 the late result of a pre-replacement read cannot restore obsolete runtime identity', async () => {
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    let release;
    mocks.getAll.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    fireEvent.click(screen.getByText('Refresh'));
    await waitFor(() => expect(release).toBeTypeOf('function'));
    let commit;
    mocks.getAll.mockImplementationOnce(() => new Promise(resolve => { commit = resolve; }));
    act(() => window.dispatchEvent(new CustomEvent('chat-buddy:local-agents-changed', { detail: { id: agent.id } })));
    expect(chatEngine.personas.some(persona => persona.id === agent.id)).toBe(false);
    await act(async () => commit([{ ...agent, name: 'Newest Assistant' }]));
    expect(screen.getByTestId('agents')).toHaveTextContent('Newest Assistant');
    const identity = chatEngine.personas.find(persona => persona.id === agent.id);
    await act(async () => release([agent]));
    expect(screen.getByTestId('agents')).not.toHaveTextContent('Cold Assistant');
    expect(chatEngine.personas.find(persona => persona.id === agent.id)).toBe(identity);
    mocks.getAll.mockResolvedValue([{ ...agent, name: 'Newest Assistant' }]);
    fireEvent.click(screen.getByText('Refresh'));
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    expect(chatEngine.personas.find(persona => persona.id === agent.id)).toBe(identity);
});
