import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeMood, getMoodMap, MOODS } from './MoodService.js';

describe('src/core/presence/MoodService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies presence overrides before schedule/personality rules', () => {
    vi.setSystemTime(new Date('2026-12-21T04:00:00.000Z'));
    const persona = { id: 'p-1', personality: 'cheerful, energetic' };

    expect(computeMood(persona, 'offline')).toBe(MOODS.tired);
    expect(computeMood(persona, 'busy')).toBe(MOODS.calm);
  });

  it('computes deterministic moods by timezone hour and persona id', () => {
    vi.setSystemTime(new Date('2026-12-21T01:00:00.000Z'));
    const persona = {
      id: 'persona-alpha',
      personality: 'quiet reflective thinker',
      schedule: { timezone: 'Asia/Shanghai' },
    };

    const first = computeMood(persona, 'online');
    const second = computeMood(persona, 'online');
    expect(first).toBe(second);
    expect(Object.values(MOODS)).toContain(first);

    const usPersona = {
      ...persona,
      schedule: { timezone: 'America/Los_Angeles' },
    };
    const usMood = computeMood(usPersona, 'online');
    expect(Object.values(MOODS)).toContain(usMood);
  });

  it('builds a mood map for non-user personas and defaults missing presence to online', () => {
    vi.setSystemTime(new Date('2026-12-21T06:00:00.000Z'));
    const personas = [
      { id: 'user-me', personality: 'cheerful' },
      { id: 'bot-1', personality: 'friendly' },
      { id: 'bot-2', personality: 'mysterious' },
    ];

    const map = getMoodMap(personas, { 'bot-2': 'offline' });
    expect(map['user-me']).toBeUndefined();
    expect(map['bot-2']).toBe(MOODS.tired);
    expect(Object.values(MOODS)).toContain(map['bot-1']);
  });
});
