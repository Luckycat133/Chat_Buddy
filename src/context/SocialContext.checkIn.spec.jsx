import React, { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CheckInPanel from '../components/CheckInPanel';
import { LanguageProvider } from './LanguageContext';
import { SocialProvider, useSocial } from './SocialContext';
import { LOCALES } from '../data/locales';

const key = 'chat-buddy-social';
const noon = new Date(2026, 11, 16, 12);
const dateKey = date => date.toISOString().slice(0, 10);
const offsetDay = (today, offset) => {
    const date = new Date(today);
    date.setDate(date.getDate() + offset);
    return dateKey(date);
};
const badge = (id, now) => ({ id, personaId: null, unlockedAt: now.toISOString() });

function seed(streak, now = noon, badges = []) {
    return {
        intimacy: { before: 5 },
        achievements: badges.map(id => badge(id, now)),
        checkIns: streak ? [{ date: offsetDay(now, -1), points: 22 }] : [],
        points: 80,
        gifts: [],
        streakDays: streak,
        lastCheckIn: streak ? offsetDay(now, -1) : null,
        dailyTasks: { date: dateKey(now), completed: ['task_game'], progress: { task_game: 1, task_messages: 3 } },
        forwardCompatibleField: { retain: true },
    };
}

function Wrapper({ children }) {
    return <StrictMode><LanguageProvider><SocialProvider>{children}</SocialProvider></LanguageProvider></StrictMode>;
}

const read = () => JSON.parse(localStorage.getItem(key));
const mountStore = () => renderHook(useSocial, { wrapper: Wrapper });
const openPanel = () => render(<CheckInPanel onClose={() => {}} />, { wrapper: Wrapper });

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(noon);
    // The shared setup replaces global localStorage. Use an exact-byte fake
    // here instead of spying on the now-unused Storage prototype in jsdom.
    const store = new Map();
    vi.stubGlobal('localStorage', {
        getItem: name => store.get(name) ?? null,
        setItem: (name, value) => { store.set(name, String(value)); },
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe.each(['en', 'zh'])('durable check-in result (%s)', lang => {
    it('rejects quota failure without changing storage or showing success; reload and retry award once', () => {
        const t = LOCALES[lang];
        const initial = seed(6);
        const before = JSON.stringify(initial, null, 2);
        localStorage.setItem(key, before);
        localStorage.setItem('chat-buddy-lang', JSON.stringify(lang));
        localStorage.setItem('fixture-control', 'unchanged');

        const set = localStorage.setItem;
        let reject = true;
        const write = vi.spyOn(localStorage, 'setItem').mockImplementation(function(name, value) {
            if (name === key && reject) throw new DOMException('Synthetic quota rejection', 'QuotaExceededError');
            return set.call(this, name, value);
        });

        const failed = openPanel();
        const submit = screen.getByRole('button', { name: t.check_in_now, exact: true });
        fireEvent.click(submit);
        expect(screen.getByRole('alert')).toHaveTextContent(t.checkin_save_failed);
        expect(screen.queryByText(t.checkin_success, { exact: false })).not.toBeInTheDocument();
        expect(submit).toBeEnabled();
        expect(write).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem(key)).toBe(before);
        failed.unmount();

        reject = false;
        const restarted = openPanel();
        fireEvent.click(screen.getByRole('button', { name: t.check_in_now, exact: true }));
        expect(screen.getByText(t.checkin_success, { exact: false })).toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: t.already_checked_in, exact: true })).toBeDisabled();
        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
        expect(write).toHaveBeenCalledTimes(2);
        const after = {
            ...initial,
            points: 204,
            streakDays: 7,
            lastCheckIn: dateKey(noon),
            checkIns: [...initial.checkIns, { date: dateKey(noon), points: 24 }],
            achievements: [badge('streak_7', noon)],
            dailyTasks: {
                date: dateKey(noon),
                completed: ['task_game', 'task_checkin'],
                progress: { task_game: 1, task_messages: 3, task_checkin: 1 },
            },
        };
        expect(read()).toEqual(after);
        expect(localStorage.getItem('fixture-control')).toBe('unchanged');
        restarted.unmount();

        const reloaded = mountStore();
        expect(reloaded.result.current.socialData).toEqual(after);
        let duplicate;
        act(() => { duplicate = reloaded.result.current.checkIn(); });
        expect(duplicate).toEqual({ success: false, reason: 'already_checked_in' });
        expect(write).toHaveBeenCalledTimes(2);
    });
});

describe('check-in snapshot and rewards', () => {
    it.each([
        [new Date(2026, 11, 16, 5, 59, 59), 29, [], 740, ['streak_7', 'streak_30', 'early_bird']],
        [new Date(2026, 11, 16, 6, 0), 29, ['streak_7'], 610, ['streak_7', 'streak_30']],
        [new Date(2026, 11, 16, 5, 59), 30, ['streak_7', 'streak_30', 'early_bird'], 110, ['streak_7', 'streak_30', 'early_bird']],
    ])('retains monthly and early-bird rewards without duplication at %s (old streak %s)', (now, old, badges, points, expected) => {
        vi.setSystemTime(now);
        const initial = seed(old, now, badges);
        initial.dailyTasks.date = offsetDay(now, -1);
        localStorage.setItem(key, JSON.stringify(initial));
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let result;
        act(() => { result = mounted.result.current.checkIn(); });
        expect(result).toEqual({ success: true, points: 30, streak: old + 1 });
        expect(write).toHaveBeenCalledTimes(1);
        expect(read()).toEqual({
            ...initial,
            points, streakDays: old + 1, lastCheckIn: dateKey(now),
            achievements: expected.map(id => badge(id, now)),
            checkIns: [...initial.checkIns, { date: dateKey(now), points: 30 }],
            dailyTasks: { date: dateKey(now), completed: ['task_checkin'], progress: { task_checkin: 1 } },
        });
        expect(mounted.result.current.socialData).toEqual(read());
    });

    it('uses current committed state for batched sibling writes and same-day replay', () => {
        const initial = seed(6);
        localStorage.setItem(key, JSON.stringify(initial));
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        const previousRender = mounted.result.current;
        let accepted;
        let blocked;
        act(() => {
            previousRender.addPoints(11);
            previousRender.updateTaskProgress('task_messages', 2);
            accepted = previousRender.checkIn();
            blocked = previousRender.checkIn();
            previousRender.addPoints(5);
        });
        expect(accepted).toEqual({ success: true, points: 24, streak: 7 });
        expect(blocked).toEqual({ success: false, reason: 'already_checked_in' });
        expect(write.mock.calls.map(([, bytes]) => JSON.parse(bytes).points)).toEqual([91, 111, 235, 240]);
        expect(read().checkIns.filter(row => row.date === dateKey(noon))).toHaveLength(1);
        expect(read().achievements.filter(achievement => achievement.id === 'streak_7')).toHaveLength(1);
        expect(read().dailyTasks).toEqual({
            date: dateKey(noon),
            completed: ['task_game', 'task_messages', 'task_checkin'],
            progress: { task_game: 1, task_messages: 5, task_checkin: 1 },
        });
        expect(mounted.result.current.socialData).toEqual(read());
    });

    it('a refused snapshot does not alter the live cache used by the next successful write', () => {
        const initial = seed(6);
        const before = JSON.stringify(initial);
        localStorage.setItem(key, before);
        const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
            throw new DOMException('Synthetic quota rejection', 'QuotaExceededError');
        });
        const mounted = mountStore();
        const oldRender = mounted.result.current;
        let failure;
        let retry;
        act(() => {
            failure = oldRender.checkIn();
            expect(localStorage.getItem(key)).toBe(before);
            oldRender.addPoints(9);
            retry = oldRender.checkIn();
        });
        expect(failure).toEqual({ success: false, reason: 'checkin_save_failed' });
        expect(retry).toEqual({ success: true, points: 24, streak: 7 });
        expect(write.mock.calls.map(([, bytes]) => JSON.parse(bytes).points)).toEqual([204, 89, 213]);
        expect(read().checkIns.filter(row => row.date === dateKey(noon))).toHaveLength(1);
        expect(mounted.result.current.socialData).toEqual(read());
    });

    it('prevents writers from overwriting a changed snapshot; a remount can proceed', () => {
        localStorage.setItem(key, JSON.stringify(seed(6)));
        const mounted = mountStore();
        const other = JSON.stringify({ ...seed(6), points: 98 }, null, 2);
        localStorage.setItem(key, other);
        const write = vi.spyOn(localStorage, 'setItem');
        let blocked;
        act(() => {
            blocked = mounted.result.current.checkIn();
            mounted.result.current.addPoints(5);
        });
        expect(blocked).toEqual({ success: false, reason: 'checkin_unavailable' });
        expect(write).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).toBe(other);
        mounted.unmount();
        const remounted = mountStore();
        act(() => { remounted.result.current.checkIn(); });
        expect(read().points).toBe(222);
        expect(write).toHaveBeenCalledTimes(1);
    });

    it.each(['', 'null', '[]', '{"points":11,', '{"points":11}'])('preserves previously unreadable or incomplete bytes %s', raw => {
        localStorage.setItem(key, raw);
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let blocked;
        act(() => { blocked = mounted.result.current.checkIn(); });
        expect(blocked).toEqual({ success: false, reason: 'checkin_unavailable' });
        expect(write).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).toBe(raw);
    });

    it('never treats an initial storage read failure as a new account', () => {
        const get = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
            throw new DOMException('Synthetic access denial', 'SecurityError');
        });
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        get.mockRestore();
        let blocked;
        act(() => { blocked = mounted.result.current.checkIn(); });
        expect(blocked).toEqual({ success: false, reason: 'checkin_unavailable' });
        expect(write).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).toBeNull();
    });

    it('first check-in populates a truly absent key once', () => {
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let result;
        act(() => { result = mounted.result.current.checkIn(); });
        expect(result).toEqual({ success: true, points: 12, streak: 1 });
        expect(write).toHaveBeenCalledTimes(1);
        expect(read().points).toBe(12);
        expect(read().dailyTasks.completed).toEqual(['task_checkin']);
    });
});
