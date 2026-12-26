import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Dashboard from './Dashboard';

const fixture = vi.hoisted(() => ({ chats: [], language: 'zh' }));

vi.mock('../context/LanguageContext', () => ({
  useLanguage: () => ({ language: fixture.language, t: key => key }),
}));
vi.mock('../features/chat/context/ChatContext', () => ({
  useChat: () => ({
    personas: [{ id: 'ai-1', name: 'Luna', name_zh: '露娜' }],
    chats: fixture.chats,
  }),
}));

function Location() {
  return <output aria-label="route">{useLocation().pathname}</output>;
}

function chat(id, participants) {
  return { id, participants, messages: [], name: id };
}

describe("Dashboard today's pick", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('chat-buddy-dashboard-widgets', JSON.stringify(['todays-pick']));
  });

  const group = chat('book-club', ['user-me', 'ai-1', 'ai-2']);
  const direct = chat('private', ['ai-1', 'user-me']);
  const someoneElse = chat('other', ['user-me', 'ai-2']);

  it.each([
    ['zh', [group, direct], '/chat/private'],
    ['en', [group], '/chat/'],
    ['en', [direct, group], '/chat/private'],
    ['zh', [someoneElse], '/chat/'],
  ])('selects only a direct conversation in %s: %j', (language, chats, path) => {
    fixture.language = language;
    fixture.chats = chats;
    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <Dashboard />
        <Location />
      </MemoryRouter>
    );
    const card = screen.getByRole('heading', { name: 'todays_pick' }).closest('.bento-card');
    const link = within(card).getByRole('link');
    expect(link).toHaveTextContent(language === 'zh' ? '露娜' : 'Luna');
    expect(link).toHaveAttribute('href', path);
    fireEvent.click(link);
    expect(screen.getByRole('status', { name: 'route' })).toHaveTextContent(path);
  });
});
