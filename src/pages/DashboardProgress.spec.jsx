import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Dashboard from './Dashboard';
import AchievementsPage from './AchievementsPage';
import { LanguageProvider } from '../context/LanguageContext';
import { SocialProvider } from '../context/SocialContext';
import { LOCALES } from '../data/locales';

vi.mock('../features/chat/context/ChatContext', () => ({
  useChat: () => ({ chats: [], personas: [] }),
}));

// Use the real read paths without mounting layout or persistence effects.
function page(path, component) {
  const html = renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <LanguageProvider>
        <SocialProvider>{component}</SocialProvider>
      </LanguageProvider>
    </MemoryRouter>
  );
  return new DOMParser().parseFromString(html, 'text/html');
}

function label(doc, selector, title) {
  return [...doc.querySelectorAll(selector)].find(el => el.textContent === title);
}

function readOnlyFixture(lang, data) {
  const write = vi.fn(() => { throw new Error('read-only fixture'); });
  const source = {
    'chat-buddy-social': data ? JSON.stringify(data) : null,
    'chat-buddy-lang': JSON.stringify(lang),
    'chat-buddy-dashboard-widgets': JSON.stringify(['stats', 'achievements']),
  };
  vi.stubGlobal('localStorage', {
    getItem: key => source[key] ?? null, setItem: write, removeItem: write, clear: write,
  });
  return write;
}

const all = [
  'first_chat', 'chat_master', 'group_creator', 'early_bird', 'night_owl',
  'streak_7', 'streak_30', 'best_friend', 'gift_giver', 'social_butterfly', 'moment_star',
];

describe.each(['zh', 'en'])('Dashboard social counters (%s)', lang => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['new account', [], 0, 0],
    ['saved progress', all.slice(0, 3), 12, 3],
    ['duplicate and retired IDs', ['first_chat', 'first_chat', 'retired'], 2, 1],
    ['full catalog', all, 35, 11],
    ['seven day control', all.slice(0, 5), 7, 5],
  ])('matches the achievements page for %s', (name, ids, days, count) => {
    const data = {
      points: days * 10, streakDays: days, checkIns: [], gifts: [], intimacy: {},
      achievements: ids.map(id => ({ id, unlockedAt: '2026-01-01T00:00:00Z' })),
    };
    const write = readOnlyFixture(lang, name === 'new account' ? null : data);
    const reference = page('/achievements', <AchievementsPage />);
    const dashboard = page('/dashboard', <Dashboard />);
    expect(write).not.toHaveBeenCalled();

    const t = LOCALES[lang];
    const ratio = label(reference, 'p', t.unlocked).previousElementSibling.textContent;
    const streak = label(reference, 'p', t.streak_days).previousElementSibling.textContent;
    const [unlocked, total] = ratio.split('/').map(Number);
    expect(unlocked).toBe(count);
    expect(total).toBeGreaterThan(0);
    expect(streak).toBe(String(days));
    const stat = label(dashboard, '.dashboard-stat-label', t.streak_stat);
    const progress = label(dashboard, 'span', t.progress);
    const expected = Math.round(100 * unlocked / total) + '%';
    expect({
      days: stat.previousElementSibling.textContent,
      label: progress.nextElementSibling.textContent,
      bar: progress.parentElement.nextElementSibling.firstElementChild.style.width,
    }).toEqual({ days: streak + t.days_unit, label: expected, bar: expected });
  });

  it('does not invent saved values when an incomplete record lacks them', () => {
    const write = readOnlyFixture(lang, { points: 20 });
    const dashboard = page('/dashboard', <Dashboard />);
    const t = LOCALES[lang];
    const stat = label(dashboard, '.dashboard-stat-label', t.streak_stat);
    const progress = label(dashboard, 'span', t.progress);
    expect(write).not.toHaveBeenCalled();
    expect(stat.previousElementSibling.textContent).toBe('—' + t.days_unit);
    expect(progress.nextElementSibling.textContent).toBe('—');
    expect(progress.parentElement.nextElementSibling.children).toHaveLength(0);
  });
});
