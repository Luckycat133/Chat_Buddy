import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Dashboard from './Dashboard';

vi.mock('../context/LanguageContext', () => ({
  useLanguage: () => ({ language: 'zh', t: key => key }),
}));

vi.mock('../features/chat/context/ChatContext', () => ({
  useChat: () => ({
    personas: [{ id: 'ai-1', name: 'Luna', name_zh: '露娜', avatar: '/luna.png' }],
    chats: [
      {
        id: 'a', name: 'Luna', participants: ['user-me', 'ai-1'],
        messages: [{ timestamp: 10, content: 'private' }],
      },
      {
        id: 'b', name: '青枝', avatar: '/group.png', participants: ['user-me', 'ai-1', 'ai-2'],
        messages: [{ timestamp: 30, content: 'book club' }],
      },
      {
        id: 'c', name: '夜舟', participants: ['ai-1', 'user-me', 'ai-3'],
        messages: [{ timestamp: 20, content: 'film crew' }],
      },
    ],
  }),
}));

function Location() {
  return <output aria-label="route">{useLocation().pathname}</output>;
}

function openRecent() {
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <Dashboard />
      <Location />
    </MemoryRouter>
  );
  return screen.getByRole('heading', { name: 'recent_chats' }).closest('.bento-card');
}

describe('Dashboard recent chats', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('chat-buddy-dashboard-widgets', JSON.stringify(['recent-chats']));
  });

  it.each([['private', 'a'], ['book club', 'b']])('opens only the chosen row: %s', (preview, id) => {
    const card = openRecent();
    const text = within(card).getByText(preview + '...');
    fireEvent.click(text);
    expect(screen.getByRole('status', { name: 'route' })).toHaveTextContent('/chat/' + id);
    expect(text.closest('button')).toBeNull();
  });

  it('identifies the conversation, not the first group member, without reordering previews', () => {
    const card = openRecent();
    const rows = [...card.querySelectorAll('a[href^="/chat/"]')];
    expect(rows.map(row => row.getAttribute('href'))).toEqual(['/chat/b', '/chat/c', '/chat/a']);
    expect(rows[0]).toHaveTextContent('青枝');
    expect(rows[0].querySelector('img')).toHaveAttribute('src', '/group.png');
    expect(rows[1]).toHaveTextContent('夜舟');
    expect(rows[1].querySelector('img')).toBeNull();
    expect(within(rows[1]).getByText('夜')).toBeVisible();
    expect(rows[2]).toHaveTextContent('露娜');
    expect(rows[2].querySelector('img')).toHaveAttribute('src', '/luna.png');
  });

  it('keeps a separate, focusable title and the card background linked to the chat list', () => {
    const card = openRecent();
    const title = within(card).getByRole('link', { name: 'recent_chats' });
    expect(title).toHaveAttribute('href', '/chats');
    expect(title.closest('button')).toBeNull();
    fireEvent.click(card);
    expect(screen.getByRole('status', { name: 'route' })).toHaveTextContent('/chats');
  });
});
