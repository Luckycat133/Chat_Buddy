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

function seed(streak, now = noon, badges = [], previous = offsetDay(now, -1)) {
    return {
        intimacy: { before: 5 },
        achievements: badges.map(id => badge(id, now)),
        checkIns: streak ? [{ date: previous, points: 22 }] : [],
        points: 80,
        gifts: [],
        streakDays: streak,
        lastCheckIn: streak ? previous : null,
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

describe.each(['en', 'zh'])('durable check-in result (%s)', async lang => {
    it('rejects quota failure without changing storage or showing success; reload and retry award once', async () => {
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
        await act(async()=>fireEvent.click(submit));
        expect(screen.getByRole('alert')).toHaveTextContent(t.checkin_save_failed);
        expect(screen.queryByText(t.checkin_success, { exact: false })).not.toBeInTheDocument();
        expect(submit).toBeEnabled();
        expect(write).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem(key)).toBe(before);
        failed.unmount();

        reject = false;
        const restarted = openPanel();
        await act(async()=>fireEvent.click(screen.getByRole('button', { name: t.check_in_now, exact: true })));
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
        await act(async () => { duplicate = await reloaded.result.current.checkIn(); });
        expect(duplicate).toEqual({ success: false, reason: 'already_checked_in' });
        expect(write).toHaveBeenCalledTimes(2);
    });
});

describe('check-in snapshot and rewards', () => {
    it.each([
        [new Date(2026, 11, 16, 5, 59, 59), 29, [], 740, ['streak_7', 'streak_30', 'early_bird']],
        [new Date(2026, 11, 16, 6, 0), 29, ['streak_7'], 610, ['streak_7', 'streak_30']],
        [new Date(2026, 11, 16, 5, 59), 30, ['streak_7', 'streak_30', 'early_bird'], 110, ['streak_7', 'streak_30', 'early_bird']],
    ])('retains monthly and early-bird rewards without duplication at %s (old streak %s)', async (now, old, badges, points, expected) => {
        vi.setSystemTime(now);
        const initial = seed(old, now, badges);
        initial.dailyTasks.date = offsetDay(now, -1);
        localStorage.setItem(key, JSON.stringify(initial));
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let result;
        await act(async () => { result = await mounted.result.current.checkIn(); });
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

    it('uses current committed state for batched sibling writes and same-day replay', async () => {
        const initial = seed(6);
        localStorage.setItem(key, JSON.stringify(initial));
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        const previousRender = mounted.result.current;
        let accepted;
        let blocked;
        await act(async () => {
            const operations=[previousRender.addPoints(11),previousRender.updateTaskProgress('task_messages',2),previousRender.checkIn(),previousRender.checkIn(),previousRender.addPoints(5)];
            [, , accepted, blocked]=await Promise.all(operations);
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

    it('a refused snapshot does not alter the live cache used by the next successful write', async () => {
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
        await act(async () => {
            failure = await oldRender.checkIn();
            expect(localStorage.getItem(key)).toBe(before);
            await oldRender.addPoints(9);
            retry = await oldRender.checkIn();
        });
        expect(failure).toEqual({ success: false, reason: 'checkin_save_failed' });
        expect(retry).toEqual({ success: true, points: 24, streak: 7 });
        expect(write.mock.calls.map(([, bytes]) => JSON.parse(bytes).points)).toEqual([204, 89, 213]);
        expect(read().checkIns.filter(row => row.date === dateKey(noon))).toHaveLength(1);
        expect(mounted.result.current.socialData).toEqual(read());
    });

    it('prevents writers from overwriting a changed snapshot; a remount can proceed', async () => {
        localStorage.setItem(key, JSON.stringify(seed(6)));
        const mounted = mountStore();
        const other = JSON.stringify({ ...seed(6), points: 98 }, null, 2);
        localStorage.setItem(key, other);
        const write = vi.spyOn(localStorage, 'setItem');
        let blocked;
        await act(async () => {
            blocked = await mounted.result.current.checkIn();
            await mounted.result.current.addPoints(5);
        });
        expect(blocked).toEqual({ success: false, reason: 'checkin_unavailable' });
        expect(write).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).toBe(other);
        mounted.unmount();
        const remounted = mountStore();
        await act(async () => { await remounted.result.current.checkIn(); });
        expect(read().points).toBe(222);
        expect(write).toHaveBeenCalledTimes(1);
    });

    it.each(['', 'null', '[]', '{"points":11,', '{"points":11}'])('preserves previously unreadable or incomplete bytes %s', async raw => {
        localStorage.setItem(key, raw);
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let blocked;
        await act(async () => { blocked = await mounted.result.current.checkIn(); });
        expect(blocked).toEqual({ success: false, reason: 'checkin_unavailable' });
        expect(write).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).toBe(raw);
    });

    it('never treats an initial storage read failure as a new account', async () => {
        const get = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
            throw new DOMException('Synthetic access denial', 'SecurityError');
        });
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        get.mockRestore();
        let blocked;
        await act(async () => { blocked = await mounted.result.current.checkIn(); });
        expect(blocked).toEqual({ success: false, reason: 'checkin_unavailable' });
        expect(write).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).toBeNull();
    });

    it('first check-in populates a truly absent key once', async () => {
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let result;
        await act(async () => { result = await mounted.result.current.checkIn(); });
        expect(result).toEqual({ success: true, points: 12, streak: 1 });
        expect(write).toHaveBeenCalledTimes(1);
        expect(read().points).toBe(12);
        expect(read().dailyTasks.completed).toEqual(['task_checkin']);
    });
});

describe('UTC check-in calendar', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    function atTime(zone, iso, offset) {
        vi.stubEnv('TZ', zone);
        const now = new Date(iso);
        expect(now.getTimezoneOffset()).toBe(offset);
        vi.setSystemTime(now);
        return now;
    }

    it.each([
        ['New York spring-forward', 'America/New_York', '2026-03-08T23:30:00Z', 240, '2026-03-07', '2026-03-08'],
        ['New York fall-back', 'America/New_York', '2026-11-02T00:30:00Z', 300, '2026-11-01', '2026-11-02'],
        ['UTC year change', 'UTC', '2026-01-01T12:00:00Z', 0, '2025-12-31', '2026-01-01'],
        ['UTC leap day', 'UTC', '2028-03-01T12:00:00Z', 0, '2028-02-29', '2028-03-01'],
    ])('%s extends the UTC streak and awards exactly one weekly badge', async (_description, zone, iso, offset, previous, today) => {
        const now = atTime(zone, iso, offset);
        const initial = seed(6, now, [], previous);
        localStorage.setItem(key, JSON.stringify(initial));
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let accepted;
        await act(async () => { accepted = await mounted.result.current.checkIn(); });
        expect(accepted).toEqual({ success: true, points: 24, streak: 7 });
        expect(write).toHaveBeenCalledTimes(1);
        expect(read()).toEqual({
            ...initial,
            points: 204,
            streakDays: 7,
            lastCheckIn: today,
            checkIns: [...initial.checkIns, { date: today, points: 24 }],
            achievements: [badge('streak_7', now)],
            dailyTasks: {
                date: today,
                completed: ['task_game', 'task_checkin'],
                progress: { task_game: 1, task_messages: 3, task_checkin: 1 },
            },
        });
    });

    it('awards the monthly badge once across a DST change without changing local early-bird hours', async () => {
        const now = atTime('America/New_York', '2026-11-02T00:30:00Z', 300);
        const initial = seed(29, now, ['streak_7'], '2026-11-01');
        localStorage.setItem(key, JSON.stringify(initial));
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let accepted;
        await act(async () => { accepted = await mounted.result.current.checkIn(); });
        expect(accepted).toEqual({ success: true, points: 30, streak: 30 });
        expect(write).toHaveBeenCalledTimes(1);
        expect(read()).toMatchObject({
            points: 610,
            achievements: [...initial.achievements, badge('streak_30', now)],
            checkIns: [...initial.checkIns, { date: '2026-11-02', points: 30 }],
        });
    });

    it('restarts the streak on a genuine gap in UTC dates without rewriting old rewards', async () => {
        const now = atTime('America/New_York', '2026-03-08T23:30:00Z', 240);
        const initial = seed(6, now, [], '2026-03-06');
        localStorage.setItem(key, JSON.stringify(initial));
        const mounted = mountStore();
        let accepted;
        await act(async () => { accepted = await mounted.result.current.checkIn(); });
        expect(accepted).toEqual({ success: true, points: 12, streak: 1 });
        expect(read()).toMatchObject({
            points: 92, achievements: [],
            checkIns: [...initial.checkIns, { date: '2026-03-08', points: 12 }],
        });
    });

    it('keeps an existing UTC+8 history key, and allows only one write when the UTC day changes', async () => {
        const now = atTime('Asia/Shanghai', '2026-07-05T23:59:59.999Z', -480);
        const initial = seed(1, now, [], '2026-07-05');
        initial.dailyTasks = { date: '2026-07-05', completed: ['task_checkin'], progress: { task_checkin: 1 } };
        const before = JSON.stringify(initial);
        localStorage.setItem(key, before);
        const write = vi.spyOn(localStorage, 'setItem');
        const mounted = mountStore();
        let result;
        await act(async () => { result = await mounted.result.current.checkIn(); });
        expect(result).toEqual({ success: false, reason: 'already_checked_in' });
        expect(localStorage.getItem(key)).toBe(before);
        expect(write).not.toHaveBeenCalled();

        vi.setSystemTime(new Date('2026-07-06T00:00:00Z'));
        await act(async () => { result = await mounted.result.current.checkIn(); });
        expect(result).toEqual({ success: true, points: 14, streak: 2 });
        expect(read()).toMatchObject({
            checkIns: [...initial.checkIns, { date: '2026-07-06', points: 14 }],
            dailyTasks: { date: '2026-07-06', completed: ['task_checkin'], progress: { task_checkin: 1 } },
        });
        mounted.unmount();
        const reloaded = mountStore();
        await act(async () => { result = await reloaded.result.current.checkIn(); });
        expect(result).toEqual({ success: false, reason: 'already_checked_in' });
        expect(write).toHaveBeenCalledTimes(1);
    });

    it('preserves old bytes on a DST-day quota rejection, then awards once on retry', async () => {
        const now = atTime('America/New_York', '2026-03-08T23:30:00Z', 240);
        const initial = seed(6, now, [], '2026-03-07');
        const before = JSON.stringify(initial, null, 2);
        localStorage.setItem(key, before);
        const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
            throw new DOMException('Synthetic quota rejection', 'QuotaExceededError');
        });
        const mounted = mountStore();
        let result;
        await act(async () => { result = await mounted.result.current.checkIn(); });
        expect(result).toEqual({ success: false, reason: 'checkin_save_failed' });
        expect(write).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem(key)).toBe(before);
        expect(mounted.result.current.socialData).toEqual(initial);

        await act(async () => { result = await mounted.result.current.checkIn(); });
        expect(result).toEqual({ success: true, points: 24, streak: 7 });
        expect(write).toHaveBeenCalledTimes(2);
        expect(read()).toMatchObject({
            points: 204,
            achievements: [badge('streak_7', now)],
            checkIns: [...initial.checkIns, { date: '2026-03-08', points: 24 }],
        });
    });
});
