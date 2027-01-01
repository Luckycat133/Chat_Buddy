import React from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import AgentWorkspace from './AgentWorkspace';
const agents = [{ id: 'custom-agent-a', name: 'Alpha', agentType: 'task-specialist' }, { id: 'custom-agent-b', name: 'Beta', agentType: 'task-specialist' }];
const topics = [{ id: 'alpha-topic', name: 'Alpha topic', participants: ['user-me', agents[0].id], messages: [] }, { id: 'beta-topic', name: 'Beta topic', participants: ['user-me', agents[1].id], messages: [] }];
vi.mock('../features/chat/context/ChatContext', () => ({ useChat: () => ({ chats: topics, personas: agents, createChat: vi.fn() }) }));
vi.mock('../features/chat/ChatWindow', () => ({ default: ({ chatId }) => <output>{chatId}</output> }));
vi.mock('../context/LanguageContext', () => ({ useLanguage: () => ({ language: 'en', t: k => k }) }));
function NavigateToBeta() { const navigate = useNavigate(); return <button onClick={() => navigate('/agents/custom-agent-b')}>Switch</button>; }
it('R27 a workspace change cannot retain the other assistant’s selected topic', () => {
    render(<MemoryRouter initialEntries={['/agents/custom-agent-a']}><NavigateToBeta /><Routes><Route path="/agents/:agentId" element={<AgentWorkspace />} /></Routes></MemoryRouter>);
    fireEvent.click(screen.getByText('Alpha topic'));
    expect(screen.getByText('alpha-topic')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    expect(screen.getByText('Beta topic')).toBeInTheDocument();
    expect(screen.queryByText('alpha-topic')).not.toBeInTheDocument();
});
