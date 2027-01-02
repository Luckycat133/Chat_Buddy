import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Dashboard from './Dashboard';
import CheckInPanel from '../components/CheckInPanel';
import { LanguageProvider } from '../context/LanguageContext';
import { SocialProvider } from '../context/SocialContext';
import { LOCALES } from '../data/locales';

vi.mock('../features/chat/context/ChatContext', () => ({
    useChat: () => ({ chats: [], personas: [] }),
}));

const key = 'chat-buddy-social';
const today = '2026-09-22';
const yesterday = '2026-09-21';
const now = today + 'T12:00:00.000Z';
const weeklyAward = { id: 'streak_7', unlockedAt: now, personaId: null };
const prior = { date: yesterday, points: 22 };

function saved(done) {
    return {
        points: done ? 204 : 80,
        streakDays: done ? 7 : 6,
        lastCheckIn: done ? today : yesterday,
        checkIns: done ? [{ date: today, points: 24 }, prior] : [prior],
        achievements: done ? [weeklyAward] : [],
        gifts: [],
        intimacy: {},
        dailyTasks: done
            ? { date: today, completed: ['task_checkin'], progress: { task_checkin: 1 } }
            : { date: '', completed: [], progress: {} },
    };
}

function Location() {
    return <output aria-label="route">{useLocation().pathname}</output>;
}

function open(lang, data, { raw, readFails = false } = {}) {
    const store = new Map([
        [key, raw ?? (data === null ? null : JSON.stringify(data))],
        ['chat-buddy-lang', JSON.stringify(lang)],
        ['chat-buddy-dashboard-widgets', JSON.stringify(['checkin', 'stats', 'achievements'])],
        ['fixture-control', 'intact'],
    ]);
    const writes = vi.fn((name, value) => store.set(name, String(value)));
    vi.stubGlobal('localStorage', {
        getItem: name => {
            if (name === key && readFails) throw new Error('Synthetic read failure');
            return store.get(name) ?? null;
        },
        setItem: writes,
        removeItem: () => { throw new Error('No deletion expected'); },
        clear: () => { throw new Error('No clear expected'); },
    });
    const app = existingPanel => (
        <MemoryRouter initialEntries={['/dashboard']}>
            <LanguageProvider><SocialProvider>
                <Dashboard />
                {existingPanel && <CheckInPanel onClose={() => {}} />}
            </SocialProvider></LanguageProvider>
            <Location />
        </MemoryRouter>
    );
    const rendered = render(app(false));
    const t = LOCALES[lang];
    const card = screen.getByRole('heading', { name: t.daily_checkin }).closest('button');
    return { card, t, rendered, store, openExistingPanel: () => rendered.rerender(app(true)),
        socialWrites: () => writes.mock.calls.filter(([name]) => name === key) };
}

function dialog(t) {
    return screen.getByRole('dialog', { name: t.daily_checkin });
}

describe.each(['zh', 'en'])('dashboard check-in entry (%s)', lang => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(now));
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it.each([
        ['existing streak starts pending', false, false, 7, 204, 24, [weeklyAward], '9%'],
        ['same-day completed status remains viewable', true, false, 7, 204, 24, [weeklyAward], '9%'],
        ['new account uses the normal first-day award', false, true, 1, 12, 12, [], '0%'],
    ])('%s', async (_, done, fresh, next, points, award, achievements, percent) => {
        const existing = fresh ? null : saved(done);
        const { card, t, rendered, store, socialWrites } = open(lang, existing);
        expect(card).toHaveTextContent(done ? t.already_checked_in : t.tap_to_checkin);
        expect(card).toHaveAttribute('aria-haspopup', 'dialog');
        expect(card).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(card);
        const panel = dialog(t);
        expect(panel.parentElement.parentElement).toBe(document.body);
        expect(rendered.container).not.toContainElement(panel);
        expect(card).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByRole('status', { name: 'route' })).toHaveTextContent('/dashboard');
        expect(socialWrites()).toHaveLength(0);
        if (!done) {
            const submit = within(panel).getByRole('button', { name: t.check_in_now });
            submit.focus();
            await act(async()=>fireEvent.click(submit));
            expect(within(panel).getByRole('button', { name: 'Close' })).toHaveFocus();
        }
        const complete = within(panel).getByRole('button', { name: t.already_checked_in });
        expect(complete).toBeDisabled();
        expect(card).toHaveTextContent(t.already_checked_in);

        const snapshot = store.get(key);
        expect(JSON.parse(snapshot)).toMatchObject({
            points, streakDays: next, lastCheckIn: today, achievements,
            checkIns: done ? existing.checkIns : [...(existing?.checkIns ?? []), { date: today, points: award }],
            dailyTasks: { completed: ['task_checkin'], progress: { task_checkin: 1 } },
        });
        const before = socialWrites().length;
        if (done) expect(before).toBe(0); else expect(before).toBeGreaterThan(0);
        fireEvent.click(complete);
        fireEvent.keyDown(within(panel).getByRole('button', { name: 'Close' }), { key: 'Escape' });
        expect(screen.queryByRole('dialog', { name: t.daily_checkin })).toBeNull();
        expect(card).toHaveAttribute('aria-expanded', 'false');
        expect(screen.getByRole('status', { name: 'route' })).toHaveTextContent('/dashboard');
        fireEvent.click(card);
        expect(within(dialog(t)).getByRole('button', { name: t.already_checked_in })).toBeDisabled();
        const progress = screen.getByText(t.progress, { selector: 'span' });
        expect(progress.nextElementSibling).toHaveTextContent(percent);
        expect(progress.parentElement.nextElementSibling.firstElementChild.style.width).toBe(percent);
        expect(socialWrites()).toHaveLength(before);
        expect(store.get(key)).toBe(snapshot);
        expect(store.get('fixture-control')).toBe('intact');
    });

    it.each([
        ['missing saved fields', { points: 30 }],
        ['missing check-in history', { ...saved(false), checkIns: undefined }],
        ['null achievement', { ...saved(false), achievements: [null] }],
        ['invalid achievement date', { ...saved(false), achievements: [{ id: 'streak_7', unlockedAt: 5 }] }],
        ['malformed daily tasks', { ...saved(false), dailyTasks: { date: today } }],
        ['missing lastCheckIn with today recorded and 620 points', { ...saved(true), points: 620, streakDays: 8, lastCheckIn: undefined }],
        ['null lastCheckIn with today recorded', { ...saved(true), lastCheckIn: null }],
        ['today in unsorted history with yesterday as latest marker', { ...saved(true), lastCheckIn: yesterday }],
        ['today as latest marker but absent from history', { ...saved(false), lastCheckIn: today }],
        ['today task completed but history still only yesterday', { ...saved(false), dailyTasks: { date: today, completed: ['task_checkin'], progress: {} } }],
        ['today task progress but history still only yesterday', { ...saved(false), dailyTasks: { date: today, completed: [], progress: { task_checkin: 1 } } }],
        ['invalid time suffix in latest marker', { ...saved(true), lastCheckIn: now }],
        ['impossible local calendar date', { ...saved(false), checkIns: [{ date: '2026-02-30', points: 20 }] }],
        ['future check-in history', { ...saved(true), checkIns: [{ date: '2026-09-23', points: 24 }] }],
        ['duplicated history day', { ...saved(false), checkIns: [prior, prior] }],
        ['future task date', { ...saved(false), dailyTasks: { date: '2026-09-23', completed: [], progress: {} } }],
    ])('leaves %s unchanged instead of attempting a write', async (_, data) => {
        const { card, socialWrites, t, store, openExistingPanel } = open(lang, data);
        expect(card).toBeDisabled();
        expect(card).toHaveTextContent(t.checkin_unavailable);
        fireEvent.click(card);
        expect(screen.queryByRole('dialog', { name: t.daily_checkin })).toBeNull();
        openExistingPanel();
        const submit = within(dialog(t)).getByRole('button', { name: t.checkin_unavailable });
        expect(submit).toBeDisabled();
        await act(async()=>fireEvent.click(submit));
        expect(socialWrites()).toHaveLength(0);
        expect(store.get(key)).toBe(JSON.stringify(data));
        expect(store.get('fixture-control')).toBe('intact');
    });

    it.each([
        ['truncated persisted bytes', { raw: '{"points":630,"checkIns":[' }],
        ['empty persisted bytes', { raw: '' }],
        ['storage read failure', { readFails: true }],
    ])('does not treat %s as an empty account', async (_, options) => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const { card, t, socialWrites, store, openExistingPanel } = open(lang, null, options);
            const before = store.get(key);
            expect(card).toBeDisabled();
            expect(card).toHaveTextContent(t.checkin_unavailable);
            fireEvent.click(card);
            expect(screen.queryByRole('dialog', { name: t.daily_checkin })).toBeNull();
            openExistingPanel();
            const submit = within(dialog(t)).getByRole('button', { name: t.checkin_unavailable });
            expect(submit).toBeDisabled();
            await act(async()=>fireEvent.click(submit));
            expect(socialWrites()).toHaveLength(0);
            expect(store.get(key)).toBe(before);
        } finally {
            error.mockRestore();
        }
    });

    it.each([
        ['another tab wrote data', JSON.stringify(saved(true))],
        ['another tab removed the key', null],
        ['another tab left incomplete bytes', '{"points":630,"checkIns":['],
    ])('rechecks before submitting when %s', async (_, raw) => {
        const { card, t, socialWrites, store } = open(lang, saved(false));
        fireEvent.click(card);
        const submit = within(dialog(t)).getByRole('button', { name: t.check_in_now });
        store.set(key, raw);
        await act(async()=>fireEvent.click(submit));
        expect(within(dialog(t)).getByRole('button', { name: t.checkin_unavailable })).toBeDisabled();
        expect(socialWrites()).toHaveLength(0);
        expect(store.get(key)).toBe(raw);
        fireEvent.click(within(dialog(t)).getByRole('button', { name: 'Close' }));
        expect(card).toBeDisabled();
        expect(card).toHaveTextContent(t.checkin_unavailable);
    });

    it('does not require a same-day task receipt to view an already recorded check-in', async () => {
        const data = { ...saved(true), dailyTasks: undefined };
        const { card, t, socialWrites, store } = open(lang, data);
        expect(card).toHaveTextContent(t.already_checked_in);
        fireEvent.click(card);
        expect(within(dialog(t)).getByRole('button', { name: t.already_checked_in })).toBeDisabled();
        expect(store.get(key)).toBe(JSON.stringify(data));
        expect(socialWrites()).toHaveLength(0);
    });

    it('still accepts yesterday with a stale task record and preserves earlier history', async () => {
        const oldTask = { date: '2026-09-19', completed: ['task_checkin'], progress: { task_checkin: 1 } };
        const { card, t, store } = open(lang, { ...saved(false), dailyTasks: oldTask });
        expect(card).toHaveTextContent(t.tap_to_checkin);
        fireEvent.click(card);
        await act(async()=>fireEvent.click(within(dialog(t)).getByRole('button', { name: t.check_in_now })));
        expect(JSON.parse(store.get(key))).toMatchObject({
            streakDays: 7, points: 204, checkIns: [prior, { date: today, points: 24 }],
            dailyTasks: { date: today, completed: ['task_checkin'] },
        });
    });
});
