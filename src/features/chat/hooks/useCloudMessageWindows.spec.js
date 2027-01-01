import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCloudMessages } from './useCloudMessages';
import { cloudMessageBook } from './cloudMessageLedger';

const cloudMocks = vi.hoisted(() => ({
    getCloud: vi.fn(), loadTokens: vi.fn(() => ({ actorId: 'me' })),
}));
vi.mock('../../../api/cloud-adapter', () => ({
    getCloud: cloudMocks.getCloud, loadTokens: cloudMocks.loadTokens,
}));

let fixture = 0;
const pollMs = 10_000;
function row(sequence, content = 'line ' + sequence, senderActorId = 'other', key = 'key-' + sequence) {
    return {
        id: 'row-' + sequence, conversationId: 'c', senderActorId,
        sequence, clientIdempotencyKey: key, kind: 'text', content,
        structuredPayload: null, replyToMessageId: null, burstId: null,
        status: 'accepted', createdAt: '2026-12-31T00:00:00Z', editedAt: null, deletedAt: null,
    };
}
const rows = (first, last) => Array.from({ length: last - first + 1 }, (_, offset) => row(first + offset));
function deferred() {
    let resolve, reject;
    const promise = new Promise((ok, bad) => { resolve = ok; reject = bad; });
    return { promise, resolve, reject };
}
function fixtureCloud(initial = [], overrides = {}) {
    let current = initial;
    const cloud = {
        setRows(value) { current = value; },
        getMessages: vi.fn(async (_conversationId, options) => {
            const sorted = current.filter(message => !message.deletedAt).sort((a, b) => a.sequence - b.sequence);
            const { window, anchor, limit = 100, cursor = 0 } = options;
            if (!window) return { items: sorted.filter(message => message.sequence >= cursor).slice(0, limit) };
            let items, hasOlder, hasNewer;
            if (window === 'newer') {
                const matching = sorted.filter(message => message.sequence > anchor);
                items = matching.slice(0, limit);
                hasOlder = sorted.some(message => message.sequence <= anchor);
                hasNewer = matching.length > limit;
            } else {
                const matching = sorted.filter(message => window === 'latest' || (window === 'older' ? message.sequence < anchor : message.sequence <= anchor));
                items = matching.slice(-limit);
                hasOlder = matching.length > limit;
                hasNewer = window !== 'latest' && sorted.some(message => window === 'older' ? message.sequence >= anchor : message.sequence > anchor);
            }
            return { items, page: { window, ...(anchor === undefined ? {} : { anchor }), hasOlder, hasNewer } };
        }),
        listActors: vi.fn(async () => [{ id: 'other', publicName: 'Other' }, { id: 'me', publicName: 'Me' }]),
        sendMessage: vi.fn(async () => ({ id: 'receipt', sequence: 500 })),
        ...overrides,
    };
    cloudMocks.getCloud.mockReturnValue(cloud);
    return cloud;
}
const seqs = result => result.current.messages.map(message => message.sequence);
const range = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => first + i);
async function ready(result) {
    await waitFor(() => expect(result.current.status).toBe('ready'));
}
async function settled(result) {
    await waitFor(() => expect(result.current.refreshing).toBe(false));
}

beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem('cb.account_id', 'window-account-' + ++fixture);
    sessionStorage.setItem('cb.actor_id', 'me');
    sessionStorage.setItem('cb.access_token', 'synthetic-access');
    sessionStorage.setItem('cb.refresh_token', 'synthetic-refresh');
    cloudMocks.getCloud.mockReset();
    cloudMocks.loadTokens.mockReturnValue({ actorId: 'me' });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('live cloud message windows', () => {
    it('opens the latest window, navigates in both directions without duplicate or skipped sparse sequences, and returns to real latest', async () => {
        const visible = range(0, 254).map(i => row(2 * i + 1));
        const cloud = fixtureCloud(visible);
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        expect.soft(seqs(result)).toEqual(visible.slice(-100).map(item => item.sequence));
        expect.soft(result.current.page).toMatchObject({ window: 'latest', hasOlder: true, hasNewer: false });
        await act(async () => result.current.older());
        expect.soft(seqs(result)).toEqual(visible.slice(55, 155).map(item => item.sequence));
        expect.soft(result.current.page).toMatchObject({ window: 'older', anchor: 311, hasOlder: true, hasNewer: true });
        await act(async () => result.current.older());
        expect.soft(seqs(result)).toEqual(visible.slice(0, 55).map(item => item.sequence));
        expect.soft(result.current.page.hasOlder).toBe(false);
        await act(async () => result.current.newer());
        expect.soft(seqs(result)).toEqual(visible.slice(55, 155).map(item => item.sequence));
        cloud.setRows([...visible, row(600), row(999)]);
        await act(async () => result.current.latest());
        expect(seqs(result)).toEqual([...visible, row(600), row(999)].slice(-100).map(item => item.sequence));
    });

    it('pins a scrolled reader to the last authorized boundary instead of sliding over their window when many messages arrive', async () => {
        const cloud = fixtureCloud(rows(1, 120));
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        act(() => result.current.setFollowing(false));
        cloud.setRows([...rows(1, 120), ...rows(121, 350)]);
        act(() => result.current.refetch());
        await settled(result);
        expect.soft(seqs(result)).toEqual(range(21, 120));
        expect.soft(result.current.page).toMatchObject({ window: 'through', anchor: 120, hasNewer: true });
        await act(async () => result.current.latest());
        expect(seqs(result)).toEqual(range(251, 350));
    });

    it('revalidates every displayed row on pinned refresh, applies edits/deletions and does not retain rows from a previous admission', async () => {
        const cloud = fixtureCloud(rows(1, 120));
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        await act(async () => result.current.older());
        const anchor = result.current.page.anchor;
        cloud.setRows([row(15, 'edited'), row(16), ...rows(121, 230)]);
        act(() => result.current.refetch());
        await settled(result);
        expect.soft(seqs(result)).toEqual([15, 16]);
        expect.soft(result.current.messages[0].content).toBe('edited');
        expect.soft(result.current.page.anchor).toBe(anchor);
        cloud.setRows(rows(121, 230)); // synthetic re-admission: old window now empty
        act(() => result.current.refetch());
        await settled(result);
        expect.soft(seqs(result)).toEqual([]);
        expect.soft(result.current.page.hasNewer).toBe(true);
        await act(async () => result.current.latest());
        expect(seqs(result)).toEqual(range(131, 230));
    });

    it('does not treat an older window as negative evidence for an accepted out-of-window receipt or render that receipt in old history', async () => {
        const cloud = fixtureCloud(rows(1, 120));
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        await act(async () => { await result.current.sendMessage('new accepted'); });
        expect.soft(seqs(result).at(-1)).toBe(500);
        await act(async () => result.current.older());
        expect.soft(seqs(result)).toEqual(range(1, 20));
        expect.soft(result.current.messages.some(message => message.content === 'new accepted')).toBe(false);
        // The later authoritative tail can cover and remove the old overlay.
        cloud.setRows([...rows(1, 120), row(500, 'new accepted', 'me', cloud.sendMessage.mock.calls[0][1].clientIdempotencyKey)]);
        await act(async () => result.current.latest());
        expect(result.current.messages.filter(message => message.content === 'new accepted')).toEqual([
            expect.objectContaining({ id: 'row-500', sequence: 500 }),
        ]);
    });

    it('does not apply a response for a different window or a row beyond its requested anchor', async () => {
        const cloud = fixtureCloud(rows(1, 120));
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        cloud.getMessages.mockResolvedValueOnce({
            items: [row(999)], page: { window: 'older', anchor: 21, hasOlder: false, hasNewer: true },
        });
        await act(async () => result.current.older());
        expect.soft(result.current.status).toBe('error');
        expect.soft(seqs(result)).toEqual([]);
        await act(async () => { expect((await result.current.sendMessage('not authorized')).success).toBe(false); });
        expect(cloud.sendMessage).not.toHaveBeenCalled();
    });

    it('does not discard a full legacy first-page receipt merely because its sequence is beyond that page, and identifies the fallback honestly', async () => {
        const cloud = fixtureCloud([], {
            getMessages: vi.fn(async () => ({ items: rows(1, 100) })),
        });
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        expect.soft(result.current.legacy).toBe(true);
        await act(async () => { await result.current.sendMessage('accepted beyond old first page'); });
        act(() => result.current.refetch());
        await settled(result);
        expect.soft(result.current.messages.at(-1)).toMatchObject({ sequence: 500, content: 'accepted beyond old first page' });
        expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('polls only the foreground active live view, coalesces in-flight reads and refreshes on returning to the tab', async () => {
        const cloud = fixtureCloud([row(1)]);
        vi.useFakeTimers();
        const view = renderHook(() => useCloudMessages('c'));
        await act(async () => {});
        expect(view.result.current.status).toBe('ready');
        const pending = deferred();
        cloud.getMessages.mockImplementationOnce(() => pending.promise);
        await act(async () => vi.advanceTimersByTimeAsync(pollMs));
        expect.soft(cloud.getMessages).toHaveBeenCalledTimes(2);
        await act(async () => vi.advanceTimersByTimeAsync(pollMs * 2));
        expect.soft(cloud.getMessages).toHaveBeenCalledTimes(2);
        await act(async () => pending.resolve({ items: [row(1), row(2)], page: { window: 'latest', hasOlder: false, hasNewer: false } }));
        expect.soft(seqs(view.result)).toEqual([1, 2]);
        vi.mocked(Object.getOwnPropertyDescriptor(document, 'visibilityState').get).mockReturnValue('hidden');
        act(() => document.dispatchEvent(new Event('visibilitychange')));
        await act(async () => vi.advanceTimersByTimeAsync(pollMs * 2));
        expect.soft(cloud.getMessages).toHaveBeenCalledTimes(2);
        cloud.setRows([row(1), row(2), row(3)]);
        vi.mocked(Object.getOwnPropertyDescriptor(document, 'visibilityState').get).mockReturnValue('visible');
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
        expect.soft(cloud.getMessages).toHaveBeenCalledTimes(3);
        expect.soft(seqs(view.result)).toEqual([1, 2, 3]);
        view.unmount();
        await act(async () => vi.advanceTimersByTimeAsync(pollMs * 2));
        expect(cloud.getMessages).toHaveBeenCalledTimes(3);
        expect(cloud.sendMessage).not.toHaveBeenCalled();
    });

    it('supersedes the pending automatic tail read when the user navigates and rejects a late response from it', async () => {
        const cloud = fixtureCloud(rows(1, 120));
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        const pending = deferred();
        cloud.getMessages.mockImplementationOnce(() => pending.promise);
        act(() => result.current.refetch());
        await waitFor(() => expect(cloud.getMessages).toHaveBeenCalledTimes(2));
        await act(async () => result.current.older());
        expect.soft(seqs(result)).toEqual(range(1, 20));
        await act(async () => pending.resolve({ items: rows(101, 200), page: { window: 'latest', hasOlder: true, hasNewer: false } }));
        expect(seqs(result)).toEqual(range(1, 20));
    });

    it('pins the already visible window when the reader scrolls away during a pending rolling tail refresh', async () => {
        const cloud = fixtureCloud(rows(1, 120));
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        const pending = deferred();
        cloud.getMessages.mockImplementationOnce(() => pending.promise);
        act(() => result.current.refetch());
        await waitFor(() => expect(cloud.getMessages).toHaveBeenCalledTimes(2));
        act(() => result.current.setFollowing(false));
        cloud.setRows(rows(1, 350));
        await act(async () => pending.resolve({ items: rows(251, 350), page: { window: 'latest', hasOlder: true, hasNewer: false } }));
        await settled(result);
        expect.soft(seqs(result)).toEqual(range(21, 120));
        expect(result.current.page).toMatchObject({ window: 'through', anchor: 120, hasNewer: true });
    });

    it('returns to the latest window on an explicit send from older history, without auto-replaying anything', async () => {
        const cloud = fixtureCloud(rows(1, 120));
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        await act(async () => result.current.older());
        await act(async () => { expect((await result.current.sendMessage('explicit send')).success).toBe(true); });
        await settled(result);
        expect.soft(result.current.page.window).toBe('latest');
        expect.soft(result.current.messages.at(-1)).toMatchObject({ sequence: 500, content: 'explicit send' });
        expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('keeps restored cursor semantics and never polls or posts from the restored view', async () => {
        const cloud = fixtureCloud(rows(1, 250));
        const { result } = renderHook(() => useCloudMessages('c', 75));
        await ready(result);
        expect.soft(seqs(result)).toEqual(range(75, 174));
        expect.soft(cloud.getMessages.mock.calls[0][1]).toMatchObject({ cursor: 75, limit: 101 });
        expect.soft(result.current.restoredPage).toEqual({ cursor: 75, nextCursor: 175 });
        vi.useFakeTimers();
        await act(async () => vi.advanceTimersByTimeAsync(pollMs * 3));
        await act(async () => { expect((await result.current.sendMessage('read only')).success).toBe(false); });
        expect(cloud.getMessages).toHaveBeenCalledTimes(1);
        expect(cloud.sendMessage).not.toHaveBeenCalled();
    });

    it('retains a confirmed operation until a newer authorized read actually covers its sequence', async () => {
        const book = cloudMessageBook('synthetic-ledger-' + fixture, 'c', 'me');
        book.connect();
        try {
            await book.submit('accepted', undefined, async () => ({ id: 'receipt', sequence: 500 }));
            const newerRead = book.stamp();
            book.reconcile([], newerRead, sequence => sequence <= 100);
            expect(book.getSnapshot().rows).toEqual([expect.objectContaining({ sequence: 500, status: 'accepted' })]);
            book.reconcile([], newerRead, sequence => sequence >= 400);
            expect(book.getSnapshot().rows).toEqual([]);
        } finally {
            book.disconnect();
        }
    });

    it('coalesces duplicate navigation gestures but aborts an obsolete window when a different navigation wins', async () => {
        const cloud = fixtureCloud(rows(1, 120));
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        const pending = deferred();
        cloud.getMessages.mockImplementationOnce(() => pending.promise);
        let first, second;
        act(() => { first = result.current.older(); second = result.current.older(); });
        expect.soft(cloud.getMessages).toHaveBeenCalledTimes(2);
        expect.soft(first).toBe(second);
        const oldSignal = cloud.getMessages.mock.calls[1][1].signal;
        await act(async () => result.current.latest());
        expect.soft(oldSignal.aborted).toBe(true);
        await act(async () => pending.resolve({ items: rows(1, 20), page: { window: 'older', anchor: 21, hasOlder: false, hasNewer: true } }));
        expect(seqs(result)).toEqual(range(21, 120));
    });

    it('fences late history reads across an owner switch and does not show or post either owner’s old drafts automatically', async () => {
        const cloud = fixtureCloud([row(1, 'private first owner')]);
        const { result } = renderHook(() => useCloudMessages('c'));
        await ready(result);
        const pending = deferred();
        cloud.getMessages.mockImplementationOnce(() => pending.promise);
        act(() => result.current.refetch());
        await waitFor(() => expect(cloud.getMessages).toHaveBeenCalledTimes(2));
        const oldSignal = cloud.getMessages.mock.calls[1][1].signal;
        cloud.setRows([row(2, 'second owner')]);
        act(() => {
            sessionStorage.setItem('cb.account_id', 'new-owner-' + fixture);
            sessionStorage.setItem('cb.actor_id', 'second-me');
            cloudMocks.loadTokens.mockReturnValue({ actorId: 'second-me' });
            globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
        });
        await waitFor(() => expect(seqs(result)).toEqual([2]));
        expect.soft(oldSignal.aborted).toBe(true);
        await act(async () => pending.resolve({ items: [row(1, 'private first owner')], page: { window: 'latest', hasOlder: false, hasNewer: false } }));
        expect.soft(seqs(result)).toEqual([2]);
        expect(cloud.sendMessage).not.toHaveBeenCalled();
    });

    it('fails closed on polling revocation, stops automatic denied reads, and requires fresh authorization before another explicit send', async () => {
        const cloud = fixtureCloud([row(1)]);
        vi.useFakeTimers();
        const { result } = renderHook(() => useCloudMessages('c'));
        await act(async () => {});
        expect(result.current.status).toBe('ready');
        await act(async () => { await result.current.sendMessage('accepted local'); });
        cloud.getMessages.mockRejectedValueOnce(Object.assign(Error('Conversation unavailable'), { status: 403 }));
        await act(async () => vi.advanceTimersByTimeAsync(pollMs));
        expect.soft(result.current.status).toBe('error');
        expect.soft(seqs(result)).toEqual([]);
        await act(async () => { expect((await result.current.sendMessage('not admitted')).success).toBe(false); });
        await act(async () => vi.advanceTimersByTimeAsync(pollMs * 3));
        expect.soft(cloud.getMessages).toHaveBeenCalledTimes(2);
        cloud.setRows([row(3, 'newly authorized')]);
        await act(async () => { result.current.refetch(); });
        expect.soft(result.current.status).toBe('ready');
        expect.soft(seqs(result)).toEqual([3]);
        expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
    });


    it('bounds an unresponsive history read, hides unverified data and resumes polling without letting its late result win', async () => {
        const cloud = fixtureCloud([row(1, 'previously visible')]);
        vi.useFakeTimers();
        const { result } = renderHook(() => useCloudMessages('c'));
        await act(async () => {});
        expect(result.current.status).toBe('ready');
        const hung = deferred();
        cloud.getMessages.mockImplementationOnce(() => hung.promise);
        // Start the hung manual read off the interval grid: at its deadline
        // the next periodic revalidation has not already succeeded.
        await act(async () => vi.advanceTimersByTimeAsync(1000));
        act(() => result.current.refetch());
        expect(cloud.getMessages).toHaveBeenCalledTimes(2);
        const signal = cloud.getMessages.mock.calls[1][1].signal;
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect.soft(signal.aborted).toBe(true);
        expect.soft(result.current.status).toBe('error');
        expect.soft(seqs(result)).toEqual([]);
        cloud.setRows([row(2, 'fresh')]);
        await act(async () => vi.advanceTimersByTimeAsync(pollMs));
        expect.soft(result.current.status).toBe('ready');
        expect.soft(seqs(result)).toEqual([2]);
        await act(async () => hung.resolve({ items: [row(1, 'obsolete')], page: { window: 'latest', hasOlder: false, hasNewer: false } }));
        expect(seqs(result)).toEqual([2]);
        expect(cloud.sendMessage).not.toHaveBeenCalled();
    });

});
