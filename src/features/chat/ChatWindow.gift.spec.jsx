import React, { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../../context/LanguageContext';
import { SocialProvider, useSocial } from '../../context/SocialContext';
import { notifySocialChanged } from '../../services/storage/socialAuthority.js';
import { LOCALES } from '../../data/locales';
import ChatWindow from './ChatWindow';

const fixture = vi.hoisted(() => ({
    chat: { id: 'only-local-fixture', participants: ['user-me', 'person'], name: 'Person', messages: [] },
    sendMessage: vi.fn(),
    markMessagesAsRead: vi.fn(),
}));

vi.mock('./context/ChatContext', () => ({
    useChat: () => ({
        chats: [fixture.chat], personas: [], currentUser: { id: 'user-me' },
        sendMessage: fixture.sendMessage, markMessagesAsRead: fixture.markMessagesAsRead,
    }),
}));
vi.mock('../../context/DocumentContext', () => ({ useDocuments: () => ({}) }));
vi.mock('../background/BackgroundLayer', () => ({ default: () => null }));
vi.mock('./components/window/ChatHeader', () => ({ default: () => null }));
vi.mock('./components/window/MessageTimeline', () => ({ default: () => null }));
vi.mock('./components/window/ChatComposer', () => ({
    default: ({ onOpenGift }) => <button onClick={onOpenGift}>Fixture: open gift</button>,
}));

const key = 'chat-buddy-social';
const initialClock = new Date('2026-12-16T04:30:00.000Z');
const today = '2026-12-16';
const yesterday = '2026-12-15';
const localeKey = 'chat-buddy-lang';
const foreignKey = 'fixture-control';

function seed(extra = {}) {
    return {
        intimacy: { person: 17 },
        points: 80,
        checkIns: [{ date: yesterday, points: 22 }],
        achievements: [],
        gifts: [],
        lastCheckIn: yesterday,
        streakDays: 6,
        dailyTasks: {
            date: today, completed: ['task_sticker'], progress: { task_sticker: 1, task_chat3: 2 },
        },
        unknown: { keep: '原样' },
        ...extra,
    };
}

function Wrapper({ children }) {
    return (
        <StrictMode>
            <MemoryRouter>
                <LanguageProvider><SocialProvider>{children}</SocialProvider></LanguageProvider>
            </MemoryRouter>
        </StrictMode>
    );
}

function storageState() {
    return JSON.parse(localStorage.getItem(key));
}

function mountStore() {
    return renderHook(useSocial, { wrapper: Wrapper });
}

async function selectFlower(lang) {
    const t = LOCALES[lang];
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Fixture: open gift' })));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: lang === 'zh' ? /鲜花/ : /Flower/ }));
    return dialog.getByRole('button', { name: t.send_gift_cost.replace('{emoji}', '🌹').replace('{cost}', '10') });
}

async function clickGift(button){const node=await button;await act(async()=>fireEvent.click(node));}

beforeEach(async () => {
    await import('./components/GiftPanel');
    vi.useFakeTimers();
    vi.setSystemTime(initialClock);
    fixture.sendMessage.mockReset().mockReturnValue({ success: true });
    const data = new Map();
    vi.stubGlobal('localStorage', {
        getItem: k => data.get(k) ?? null,
        setItem: (k, v) => { data.set(k, String(v)); },
    });
    localStorage.setItem(foreignKey, 'untouched');
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe.each(['en', 'zh'])('gift receipt through ChatWindow (%s)', lang => {
    it('shows no false success or chat callback on rejection, and retry writes a full receipt once', async () => {
        localStorage.setItem(localeKey, JSON.stringify(lang));
        const initial = seed();
        const raw = JSON.stringify(initial, null, 2);
        localStorage.setItem(key, raw);
        const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
            throw new DOMException('Synthetic quota rejection', 'QuotaExceededError');
        });

        const refused = render(<ChatWindow chatId={fixture.chat.id} />, { wrapper: Wrapper });
        await clickGift(selectFlower(lang));
        await act(async () => vi.advanceTimersByTimeAsync(800));
        expect(screen.getByRole('alert')).toHaveTextContent(LOCALES[lang].gift_save_failed);
        expect(screen.queryByText(LOCALES[lang].gift_sent_success, { exact: false })).not.toBeInTheDocument();
        expect(fixture.sendMessage).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).toBe(raw);
        expect(write).toHaveBeenCalledTimes(1);
        refused.unmount();

        render(<ChatWindow chatId={fixture.chat.id} />, { wrapper: Wrapper });
        const retry = await selectFlower(lang);
        const retriedAt = new Date().toISOString();
        await clickGift(retry);
        expect(write).toHaveBeenCalledTimes(2);
        expect(fixture.sendMessage).not.toHaveBeenCalled();
        const saved = storageState();
        expect(saved).toEqual({
            ...initial,
            intimacy: { person: 22 },
            gifts: [{ id: 'flower', recipientId: 'person', sentAt: retriedAt }],
            dailyTasks: {
                date: today, completed: ['task_sticker', 'task_gift'],
                progress: { task_sticker: 1, task_chat3: 2, task_gift: 1 },
            },
        });
        await act(async () => vi.advanceTimersByTimeAsync(800));
        expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
        expect(fixture.sendMessage).toHaveBeenCalledWith(fixture.chat.id, '[GIFT:🌹:鲜花:Flower]');
        expect(screen.getByText(LOCALES[lang].gift_sent)).toBeInTheDocument();
        expect(write).toHaveBeenCalledTimes(2);
        expect(storageState()).toEqual(saved);
        expect(localStorage.getItem(foreignKey)).toBe('untouched');
    });

    it.each([
        ['queued', { success: true, messageId: 'local-1' }, 'gift_sent'],
        ['busy', { success: false, error: 'ai_busy' }, 'gift_notice_busy'],
        ['missing chat', undefined, 'gift_notice_unknown'],
        ['unknown refusal', { success: false }, 'gift_notice_unknown'],
        ['exception', new Error('Synthetic notification error'), 'gift_notice_unknown'],
    ])('reports %s separately from the paid gift without retrying either operation', async (_, receipt, keyName) => {
        localStorage.setItem(localeKey, JSON.stringify(lang));
        localStorage.setItem(key, JSON.stringify(seed({
            dailyTasks: { date: today, completed: ['task_gift'], progress: { task_gift: 1 } },
        })));
        const write = vi.spyOn(localStorage, 'setItem');
        render(<ChatWindow chatId={fixture.chat.id} />, { wrapper: Wrapper });
        await clickGift(selectFlower(lang));
        const saved = storageState();
        expect(saved.points).toBe(70);
        expect(saved.gifts).toHaveLength(1);
        expect(saved.intimacy.person).toBe(22);
        expect(fixture.sendMessage).not.toHaveBeenCalled();

        // The chat may become busy during the delay, after the gift was charged.
        fixture.sendMessage.mockImplementationOnce(() => {
            if (receipt instanceof Error) throw receipt;
            return receipt;
        });
        await act(async () => vi.advanceTimersByTimeAsync(800));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        const toast = document.querySelector('.toast');
        expect(toast).toHaveTextContent(lang === 'zh' ? '礼物已记账' : 'Gift saved');
        expect(toast).toHaveTextContent(LOCALES[lang][keyName]);
        await act(async () => vi.advanceTimersByTimeAsync(10000));
        expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
        expect(fixture.sendMessage).toHaveBeenCalledWith(fixture.chat.id, '[GIFT:🌹:鲜花:Flower]');
        expect(write).toHaveBeenCalledTimes(1);
        expect(storageState()).toEqual(saved);
    });

    it('fails closed if a snapshot changes between rendering and submission', async () => {
        localStorage.setItem(localeKey, JSON.stringify(lang));
        const initial = seed();
        localStorage.setItem(key, JSON.stringify(initial));
        render(<ChatWindow chatId={fixture.chat.id} />, { wrapper: Wrapper });
        const submit = await selectFlower(lang);
        const external = JSON.stringify({ ...initial, points: 35, unrelatedNewField: true }, null, 1);
        localStorage.setItem(key, external);
        const write = vi.spyOn(localStorage, 'setItem');
        await clickGift(submit);
        await act(async () => vi.advanceTimersByTimeAsync(800));
        expect(screen.getByRole('alert')).toHaveTextContent(LOCALES[lang].gift_storage_unavailable);
        expect(fixture.sendMessage).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).toBe(external);
        expect(write).not.toHaveBeenCalled();
    });
});

describe('one gift confirmation per mounted form', () => {
    const paidToday = () => seed({
        dailyTasks: { date: today, completed: ['task_gift'], progress: { task_gift: 1 } },
    });

    async function openCake() {
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Fixture: open gift' })));
        const dialog = within(screen.getByRole('dialog'));
        fireEvent.click(dialog.getByRole('button', { name: /Cake/ }));
        return dialog.getByRole('button', { name: 'Send 🎂 (20 pts)' });
    }

    async function clickTwice(submit) {
        await act(async () => {
            submit.click();
            submit.click();
        });
    }

    it.each(['same React batch', 'nested native click'])('does not charge or notify twice from a %s', async kind => {
        localStorage.setItem(localeKey, JSON.stringify('en'));
        localStorage.setItem(key, JSON.stringify(paidToday()));
        const writes = vi.spyOn(localStorage, 'setItem');
        render(<ChatWindow chatId={fixture.chat.id} />, { wrapper: Wrapper });
        const submit = await openCake();
        if (kind === 'same React batch') {
            await clickTwice(submit);
        } else {
            const reenter = vi.fn(() => submit.click());
            submit.addEventListener('click', reenter, { once: true });
            await clickGift(submit);
            expect(reenter).toHaveBeenCalledTimes(1);
        }
        const accepted = storageState();
        expect(accepted.points).toBe(60);
        expect(accepted.intimacy.person).toBe(27);
        expect(accepted.gifts).toEqual([{ id: 'cake', recipientId: 'person', sentAt: initialClock.toISOString() }]);
        expect(accepted.dailyTasks).toEqual(paidToday().dailyTasks);
        expect(writes).toHaveBeenCalledTimes(1);
        expect(fixture.sendMessage).not.toHaveBeenCalled();

        fixture.sendMessage.mockReturnValueOnce({ success: false, error: 'ai_busy' });
        await act(async () => vi.advanceTimersByTimeAsync(800));
        expect(screen.getByText(LOCALES.en.gift_notice_busy)).toBeInTheDocument();
        await act(async () => vi.advanceTimersByTimeAsync(60000));
        expect(writes).toHaveBeenCalledTimes(1);
        expect(fixture.sendMessage).toHaveBeenCalledExactlyOnceWith(fixture.chat.id, '[GIFT:🎂:蛋糕:Cake]');
        expect(storageState()).toEqual(accepted);
    });

    it('unlocks a failed save only after reporting the failure and charges a deliberate retry once', async () => {
        localStorage.setItem(localeKey, JSON.stringify('en'));
        const raw = JSON.stringify(paidToday());
        localStorage.setItem(key, raw);
        const writes = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
            throw new DOMException('Synthetic first write refused', 'QuotaExceededError');
        });
        render(<ChatWindow chatId={fixture.chat.id} />, { wrapper: Wrapper });
        const submit = await openCake();
        await clickTwice(submit);
        expect(localStorage.getItem(key)).toBe(raw);
        expect(writes).toHaveBeenCalledTimes(1);
        expect(submit).toBeDisabled();
        await act(async () => vi.advanceTimersByTimeAsync(799));
        expect(submit).toBeDisabled();
        expect(fixture.sendMessage).not.toHaveBeenCalled();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(screen.getByRole('alert')).toHaveTextContent(LOCALES.en.gift_save_failed);
        expect(submit).toBeEnabled();

        await clickTwice(submit);
        expect(writes).toHaveBeenCalledTimes(2);
        const saved = storageState();
        expect(saved.points).toBe(60);
        expect(saved.intimacy.person).toBe(27);
        expect(saved.gifts).toHaveLength(1);
        expect(saved.dailyTasks).toEqual(paidToday().dailyTasks);
        await act(async () => vi.advanceTimersByTimeAsync(60000));
        expect(fixture.sendMessage).toHaveBeenCalledExactlyOnceWith(fixture.chat.id, '[GIFT:🎂:蛋糕:Cake]');
        expect(writes).toHaveBeenCalledTimes(2);
        expect(storageState()).toEqual(saved);
    });

    it('preserves a second explicitly confirmed gift after closing and reopening the form', async () => {
        localStorage.setItem(localeKey, JSON.stringify('en'));
        localStorage.setItem(key, JSON.stringify(paidToday()));
        const writes = vi.spyOn(localStorage, 'setItem');
        render(<ChatWindow chatId={fixture.chat.id} />, { wrapper: Wrapper });
        await clickGift(openCake());
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        await clickGift(openCake());

        expect(storageState().points).toBe(40);
        expect(storageState().gifts).toHaveLength(2);
        expect(writes).toHaveBeenCalledTimes(2);
        await act(async () => vi.advanceTimersByTimeAsync(800));
        expect(fixture.sendMessage).toHaveBeenCalledTimes(2);
        expect(writes).toHaveBeenCalledTimes(2);
    });
});

it('the delayed ChatWindow notification crossing UTC midnight does not mark tomorrow’s task', async () => {
    const start = new Date('2026-12-16T23:59:59.600Z');
    vi.setSystemTime(start);
    localStorage.setItem(localeKey, JSON.stringify('en'));
    localStorage.setItem(key, JSON.stringify(seed()));
    const writes = vi.spyOn(localStorage, 'setItem');
    render(<ChatWindow chatId={fixture.chat.id} />, { wrapper: Wrapper });
    await clickGift(selectFlower('en'));
    const clicked = storageState();
    expect(clicked.gifts[0].sentAt).toBe(start.toISOString());
    expect(clicked.dailyTasks.date).toBe(today);
    expect(clicked.dailyTasks.completed).toContain('task_gift');
    expect(clicked.points).toBe(80);
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(new Date().toISOString()).toBe('2026-12-17T00:00:00.400Z');
    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.sendMessage).toHaveBeenCalledWith(fixture.chat.id, '[GIFT:🌹:鲜花:Flower]');
    expect(writes).toHaveBeenCalledTimes(1);
    expect(storageState()).toEqual(clicked);
});

it('checks current balance before charging, including a later callback from the same render', async () => {
    const initial = seed({
        points: 10,
        dailyTasks: { date: today, completed: ['task_gift'], progress: { task_gift: 1 } },
    });
    localStorage.setItem(key, JSON.stringify(initial));
    const writes = vi.spyOn(localStorage, 'setItem');
    const rendered = mountStore();
    const before = rendered.result.current;
    let first, second;
    await act(async () => {
        first = await before.sendGift('person', 'flower');
        second = await before.sendGift('person', 'flower');
    });
    expect(first).toMatchObject({ success: true, gift: { id: 'flower' }, newIntimacy: 22 });
    expect(second).toEqual({ success: false, reason: 'insufficient_points' });
    expect(storageState().points).toBe(0);
    expect(storageState().gifts).toHaveLength(1);
    expect(writes).toHaveBeenCalledTimes(1);
});

it('does not use the unearned gift task reward to pay for a gift', async () => {
    const raw = JSON.stringify(seed({ points: 9 }));
    localStorage.setItem(key, raw);
    const writes = vi.spyOn(localStorage, 'setItem');
    const rendered = mountStore();
    let refused;
    await act(async () => { refused = await rendered.result.current.sendGift('person', 'flower'); });
    expect(refused).toEqual({ success: false, reason: 'insufficient_points' });
    expect(localStorage.getItem(key)).toBe(raw);
    expect(writes).not.toHaveBeenCalled();
});

it('caps intimacy and credits the tenth-gift badge and task once using the existing rewards', async () => {
    const gifts = Array.from({ length: 9 }, (_, i) => ({ id: 'flower', recipientId: 'prior' + i, sentAt: '2026-12-12T04:30:00.000Z' }));
    const initial = seed({ gifts, intimacy: { person: 97 } });
    localStorage.setItem(key, JSON.stringify(initial));
    const writes = vi.spyOn(localStorage, 'setItem');
    const rendered = mountStore();
    let first, second;
    await act(async () => {
        const sendGift = rendered.result.current.sendGift;
        first = await sendGift('person', 'flower');
        second = await sendGift('person', 'flower');
    });
    expect(first).toMatchObject({ success: true, newIntimacy: 100 });
    expect(second).toMatchObject({ success: true, newIntimacy: 100 });
    expect(writes.mock.calls.map(([, raw]) => JSON.parse(raw).points)).toEqual([130, 120]);
    const final = storageState();
    expect(final.gifts).toHaveLength(11);
    expect(final.gifts.slice(0, 9)).toEqual(gifts);
    expect(final.achievements).toEqual([{ id: 'gift_giver', personaId: null, unlockedAt: initialClock.toISOString() }]);
    expect(final.dailyTasks.completed).toEqual(['task_sticker', 'task_gift']);
    expect(final.dailyTasks.progress).toEqual({ task_sticker: 1, task_chat3: 2, task_gift: 1 });
    expect(final.unknown).toEqual(initial.unknown);
});

it('does not consume intimacy cooldown or acknowledge a badge until its write succeeded', async () => {
    localStorage.setItem(key, JSON.stringify(seed()));
    const writes = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
        throw new DOMException('Synthetic quota rejection', 'QuotaExceededError');
    });
    const mounted = mountStore();
    await act(async () => {
        const social = mounted.result.current;
        await social.addChatIntimacy('person');
        expect(storageState().intimacy.person).toBe(17);
        await social.addChatIntimacy('person');
        await social.addChatIntimacy('person');
        expect(storageState().intimacy.person).toBe(18);

        writes.mockImplementationOnce(() => { throw new DOMException('Synthetic quota rejection', 'QuotaExceededError'); });
        expect(await social.unlockAchievement('first_chat')).toBe(false);
        expect(storageState().achievements).toEqual([]);
        expect(await social.unlockAchievement('first_chat')).toMatchObject({ id: 'first_chat', points: 10 });
        expect(await social.unlockAchievement('first_chat')).toBe(false);
    });
    expect(writes).toHaveBeenCalledTimes(4);
    expect(storageState().points).toBe(90);
    expect(storageState().achievements).toHaveLength(1);
});

it('uses the newly earned tenth gift award as current balance without granting it twice', async () => {
    const initial = seed({
        points: 10,
        gifts: Array.from({ length: 9 }, () => ({ id: 'flower', recipientId: 'person', sentAt: '2026-12-12T04:30:00.000Z' })),
        dailyTasks: { date: today, completed: ['task_gift'], progress: { task_gift: 1 } },
    });
    localStorage.setItem(key, JSON.stringify(initial));
    const writes = vi.spyOn(localStorage, 'setItem');
    const mounted = mountStore();
    const { sendGift } = mounted.result.current;
    await act(async () => {
        expect((await sendGift('person', 'flower')).success).toBe(true);
        expect((await sendGift('person', 'flower')).success).toBe(true);
    });
    expect(writes.mock.calls.map(([, raw]) => JSON.parse(raw).points)).toEqual([50, 40]);
    expect(storageState().achievements).toHaveLength(1);
    expect(storageState().gifts).toHaveLength(11);
});


it('an already recorded gift may notify the same chat but must not close a reopened unconfirmed form',async()=>{
    localStorage.setItem(localeKey,JSON.stringify('en'));localStorage.setItem(key,JSON.stringify(seed()));
    render(<ChatWindow chatId={fixture.chat.id}/>,{wrapper:Wrapper});
    await clickGift(selectFlower('en'));fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Close'}));
    const next=await selectFlower('en');await act(async()=>vi.advanceTimersByTimeAsync(800));
    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);expect(next).toBeInTheDocument();expect(next).toBeEnabled();
    expect(storageState().gifts).toHaveLength(1);
});

it('retirement of the conversation session cancels its saved gift notice without recharging',async()=>{
    localStorage.setItem(localeKey,JSON.stringify('en'));localStorage.setItem(key,JSON.stringify(seed()));
    const view=render(<ChatWindow chatId={fixture.chat.id}/>,{wrapper:Wrapper});
    await clickGift(selectFlower('en'));const saved=storageState();view.unmount();
    await act(async()=>vi.advanceTimersByTimeAsync(800));
    expect(fixture.sendMessage).not.toHaveBeenCalled();expect(storageState()).toEqual(saved);
});

it('a full restore invalidation fences an old delayed notice even when the recorded gift bytes are identical',async()=>{
    localStorage.setItem(localeKey,JSON.stringify('en'));localStorage.setItem(key,JSON.stringify(seed()));
    render(<ChatWindow chatId={fixture.chat.id}/>,{wrapper:Wrapper});
    await clickGift(selectFlower('en'));const saved=storageState();
    await act(async()=>notifySocialChanged(true));await act(async()=>vi.advanceTimersByTimeAsync(800));
    expect(fixture.sendMessage).not.toHaveBeenCalled();expect(storageState()).toEqual(saved);
    expect(screen.getByText(LOCALES.en.gift_notice_retired)).toBeInTheDocument();
});
