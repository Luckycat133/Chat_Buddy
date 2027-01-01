import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../../context/LanguageContext';
import { FriendProvider } from '../../context/FriendContext';
import { clearTokens, saveTokens } from '../../api/cloud-session';
import FriendsPage from '../../pages/FriendsPage';
import FriendGroups from '../../pages/FriendGroups';
import { readCloudAccountScope } from '../chat/hooks/useCloudConversationScope';
import { createCloudContactsSession } from './cloudContactsSession';

const mocks = vi.hoisted(() => ({ cloudEnabled: vi.fn(), fetch: vi.fn(), personas: [], createChat: vi.fn(), addPersona: vi.fn() }));
vi.mock('../../api/cloud-adapter', async original => ({
    ...await original(), cloudEnabled: mocks.cloudEnabled, boundCloudFetch: mocks.fetch, authedCloudFetch: mocks.fetch,
}));
vi.mock('../chat/context/ChatContext', () => ({
    useChat: () => ({ personas: mocks.personas, chats: [], createChat: mocks.createChat, addPersona: mocks.addPersona, presenceMap: {} }),
}));
vi.mock('../../context/SocialContext', () => ({
    useSocial: () => ({ getIntimacy: () => 0, getIntimacyLevel: () => ({ color: '#999', name: 'Local', name_en: 'Local' }) }),
}));

const id = n => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const me = id(1), accepted = id(2), stranger = id(3), retired = id(4), another = id(5), graph = id(10);
const stamp = '2027-01-01T12:00:00.000Z';
const legacyKey = 'chat-buddy-friend-data';
const legacy = JSON.stringify({ groups: [{ id: 'legacy-group', name: '本地组', name_en: 'Legacy private group', color: '#999999', icon: '📁' }],
    friendMeta: { 'local-z': { remark: 'Zulu private remark', groupId: 'legacy-group' } }, interactions: {} });
const actor = (id, publicName, type = 'human', status = 'active') => ({ id, publicName, type, status, avatarAssetId: null, templateId: null });
const relationship = (peer, state = 'accepted', rid = id(20), owner = me) => ({ id: rid, socialGraphId: graph, actorAId: owner,
    actorBId: peer, state, initiatedBy: owner, createdAt: stamp, updatedAt: stamp });
const request = (sender, recipient, status = 'pending', rid = id(30)) => ({ id: rid, senderActorId: sender,
    recipientActorId: recipient, introductionEventId: null, note: null, status, expiresAt: null, decidedAt: status === 'pending' ? null : stamp, createdAt: stamp });
function response(body, status = 200) { return { ok: status >= 200 && status < 300, status, json: async () => body }; }
function login(actorId = me, accountId = actorId) {
    saveTokens({ actorId, accountId, accessToken: 'synthetic-access-' + actorId, refreshToken: 'synthetic-refresh-' + actorId,
        accessExpiresAt: '2099-01-01T00:00:00.000Z', refreshExpiresAt: '2099-01-02T00:00:00.000Z' });
}
function directory(owner = me) {
    return [actor(owner, 'Current person'), actor(accepted, 'Cloud accepted'), actor(stranger, 'Cloud directory character', 'character'),
        actor(retired, 'Retired actor', 'character', 'retired')];
}
function answer({ actors = directory(), relationships = [relationship(accepted)], requests = [] } = {}) {
    return async path => {
        if (path === '/v1/actors') return response({ items: actors });
        if (path === '/v1/relationships') return response({ items: relationships });
        if (path === '/v1/friend-requests') return response({ items: requests });
        throw Error('Unexpected synthetic endpoint ' + path);
    };
}
function renderRoute(path = '/friends') {
    return render(<LanguageProvider><FriendProvider><MemoryRouter initialEntries={[path]}><Routes>
        <Route path="friends" element={<FriendsPage />} />
        <Route path="friends/groups" element={<FriendGroups />} />
        <Route path="chats" element={<p>Cloud chats route</p>} />
        <Route path="chat/:id" element={<p>Legacy chat route</p>} />
    </Routes></MemoryRouter></FriendProvider></LanguageProvider>);
}
const card = name => screen.getByRole('article', { name });
function deferred() { let resolve; const promise = new Promise(ok => { resolve = ok; }); return { promise, resolve }; }

beforeEach(() => {
    localStorage.clear(); sessionStorage.clear();
    localStorage.setItem('chat-buddy-lang', '"en"');
    localStorage.setItem(legacyKey, legacy);
    login(); mocks.cloudEnabled.mockReturnValue(true); mocks.fetch.mockReset(); mocks.fetch.mockImplementation(answer());
    mocks.personas.splice(0, mocks.personas.length, { id: 'local-z', name: 'Zulu local', avatar: '/local-z.png' },
        { id: 'local-a', name: 'Alpha local', avatar: '/local-a.png' });
    mocks.createChat.mockReset(); mocks.addPersona.mockReset();
});

describe('actual Contacts route authority', () => {
    it('uses the current hosted actors and relationships, never local personas, private remarks, or fake friendships', async () => {
        renderRoute();
        await screen.findByRole('article', { name: 'Cloud accepted' });
        expect(within(card('Cloud accepted')).getByText('Accepted friend')).toBeVisible();
        expect(within(card('Cloud directory character')).getByText('Directory contact')).toBeVisible();
        expect(screen.queryByText('Current person')).not.toBeInTheDocument();
        expect(screen.queryByText('Retired actor')).not.toBeInTheDocument();
        expect(screen.queryByText('Zulu private remark')).not.toBeInTheDocument();
        expect(screen.queryByText('Legacy private group')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Create Custom Character|Starred|Friend groups/ })).not.toBeInTheDocument();
        expect(mocks.createChat).not.toHaveBeenCalled();
        expect(localStorage.getItem(legacyKey)).toBe(legacy);
    });

    it('disambiguates duplicate public names without treating another same-name actor as the intended peer', async () => {
        const names = [actor(me, 'Me'), actor(accepted, 'Duplicate'), actor(stranger, 'Duplicate')];
        const pending = deferred();
        mocks.fetch.mockImplementation((path, init) => init.method === 'POST' ? pending.promise : answer({ actors: names, relationships: [] })(path));
        renderRoute();
        const target = await screen.findByRole('article', { name: `Duplicate · ${stranger}` });
        expect(screen.getByRole('article', { name: `Duplicate · ${accepted}` })).toBeVisible();
        fireEvent.click(within(target).getByRole('button', { name: 'Send friend request' }));
        const writes = mocks.fetch.mock.calls.filter(([, init]) => init.method === 'POST');
        expect(writes).toHaveLength(1);
        expect(JSON.parse(writes[0][1].body)).toEqual({ recipientActorId: stranger });
    });

    it('requires a bound signed-in account rather than falling back to local contacts or creating a demo account', async () => {
        clearTokens(); renderRoute();
        await screen.findByText('Sign in to view cloud contacts.');
        expect(screen.queryByText('Zulu private remark')).not.toBeInTheDocument();
        expect(mocks.fetch).not.toHaveBeenCalled();
        expect(localStorage.getItem(legacyKey)).toBe(legacy);
    });

    it('keeps the legacy group editor and its private names out of the hosted route', async () => {
        renderRoute('/friends/groups');
        await screen.findByText('Friend groups are local-only in this Web client.');
        expect(screen.queryByText('Legacy private group')).not.toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Back to cloud contacts' })).toHaveAttribute('href', '/friends');
        expect(localStorage.getItem(legacyKey)).toBe(legacy);
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it('retains the local friend list but never sorts the shared persona array in place', async () => {
        mocks.cloudEnabled.mockReturnValue(false); renderRoute();
        await screen.findByText('Zulu private remark');
        expect(screen.getByText('Alpha local')).toBeVisible();
        expect(mocks.personas.map(p => p.id)).toEqual(['local-z', 'local-a']);
        expect(mocks.fetch).not.toHaveBeenCalled();
        expect(localStorage.getItem(legacyKey)).toBe(legacy);
    });
});

describe('account-bound contact lifecycle', () => {
    it('withdraws the previous directory and search immediately on account replacement, and ignores a late old page', async () => {
        const oldRead = deferred();
        let owner = me;
        mocks.fetch.mockImplementation((path, init) => {
            if (owner === me && path === '/v1/actors') return oldRead.promise;
            const data = owner === me ? { actors: directory(), relationships: [relationship(accepted)] }
                : { actors: [actor(another, 'New owner'), actor(retired, 'New owner contact')], relationships: [] };
            return answer(data)(path, init);
        });
        renderRoute();
        await waitFor(() => expect(mocks.fetch.mock.calls.some(([path]) => path === '/v1/actors')).toBe(true));
        const oldSignal = mocks.fetch.mock.calls.find(([path]) => path === '/v1/actors')[1].signal;
        owner = another;
        act(() => login(another));
        await screen.findByRole('article', { name: 'New owner contact' });
        expect(oldSignal.aborted).toBe(true);
        await act(async () => oldRead.resolve(response({ items: directory() })));
        expect(screen.queryByRole('article', { name: 'Cloud accepted' })).not.toBeInTheDocument();
        fireEvent.change(screen.getByRole('searchbox', { name: 'Search cloud contacts' }), { target: { value: 'New owner' } });
        act(() => clearTokens());
        expect(screen.queryByRole('article', { name: 'New owner contact' })).not.toBeInTheDocument();
        await screen.findByText('Sign in to view cloud contacts.');
        expect(localStorage.getItem(legacyKey)).toBe(legacy);
    });

    it('fences a late acknowledged write across an explicit replacement of the same account', async () => {
        const late = deferred();
        let replacement = false;
        mocks.fetch.mockImplementation((path, init) => {
            if (path === '/v1/friend-requests' && init.method === 'POST') return late.promise;
            return answer(replacement ? { actors: [actor(me, 'Current person'), actor(another, 'Replacement contact')], relationships: [] } : {})(path);
        });
        renderRoute();
        await screen.findByRole('article', { name: 'Cloud directory character' });
        fireEvent.click(within(card('Cloud directory character')).getByRole('button', { name: 'Send friend request' }));
        const write = mocks.fetch.mock.calls.find(([path, init]) => path === '/v1/friend-requests' && init.method === 'POST');
        expect(write).toBeDefined();
        replacement = true;
        act(() => login(me));
        await screen.findByRole('article', { name: 'Replacement contact' });
        expect(write[1].signal.aborted).toBe(true);
        const count = mocks.fetch.mock.calls.length;
        await act(async () => late.resolve(response({ id: id(30), deduped: false }, 201)));
        expect(mocks.fetch.mock.calls).toHaveLength(count);
        expect(screen.queryByRole('article', { name: 'Cloud directory character' })).not.toBeInTheDocument();
        expect(screen.queryByText(/server acknowledged the request/)).not.toBeInTheDocument();
    });

    it('coalesces a rapid send, waits for receipt and then displays the server request rather than a fabricated friendship', async () => {
        const sent = deferred();
        let requests = [];
        mocks.fetch.mockImplementation((path, init) => path === '/v1/friend-requests' && init.method === 'POST'
            ? sent.promise : answer({ requests })(path));
        renderRoute();
        await screen.findByRole('article', { name: 'Cloud directory character' });
        const send = within(card('Cloud directory character')).getByRole('button', { name: 'Send friend request' });
        fireEvent.click(send); fireEvent.click(send);
        const writes = () => mocks.fetch.mock.calls.filter(([path, init]) => path === '/v1/friend-requests' && init.method === 'POST');
        expect(writes()).toHaveLength(1);
        expect(JSON.parse(writes()[0][1].body)).toEqual({ recipientActorId: stranger });
        expect(send).toBeDisabled();
        expect(within(card('Cloud directory character')).getByText('Directory contact')).toBeVisible();
        // A crossed simultaneous request may be the server's deduped inbound
        // record. The receipt ID alone does not authorize pretending we sent it.
        requests = [request(stranger, me)];
        await act(async () => sent.resolve(response({ id: id(30), deduped: true })));
        const inbound = await screen.findByRole('article', { name: 'Incoming request: Cloud directory character' });
        expect(within(inbound).getByRole('button', { name: 'Accept' })).toBeEnabled();
        expect(within(inbound).queryByRole('button', { name: 'Cancel request' })).not.toBeInTheDocument();
        expect(within(card('Cloud directory character')).getByText('Request pending')).toBeVisible();
        expect(within(card('Cloud directory character')).queryByText('Accepted friend')).not.toBeInTheDocument();
        expect(writes()).toHaveLength(1);
        expect(localStorage.getItem(legacyKey)).toBe(legacy);
    });

    it('does not claim an accepted friendship when the authoritative decision raced with expiration', async () => {
        let requests = [request(stranger, me)];
        mocks.fetch.mockImplementation(async (path, init) => {
            if (path === `/v1/friend-requests/${id(30)}/decision` && init.method === 'POST') {
                expect(JSON.parse(init.body)).toEqual({ decision: 'accepted' });
                requests = [request(stranger, me, 'expired')];
                return response({ id: id(30), status: 'expired', idempotent: true });
            }
            return answer({ requests })(path);
        });
        renderRoute();
        const inbound = await screen.findByRole('article', { name: 'Incoming request: Cloud directory character' });
        fireEvent.click(within(inbound).getByRole('button', { name: 'Accept' }));
        await screen.findByText('The server reports request status: Expired');
        const terminal = await screen.findByRole('article', { name: 'Incoming request: Cloud directory character' });
        expect(within(terminal).getByText('Incoming request · Expired')).toBeVisible();
        expect(within(terminal).queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
        expect(within(card('Cloud directory character')).getByText('Directory contact')).toBeVisible();
    });

    it('only offers cancel on a pending outgoing request and reconciles its actual cancellation', async () => {
        let requests = [request(me, stranger)];
        let decisions = 0;
        mocks.fetch.mockImplementation(async (path, init) => {
            if (path === `/v1/friend-requests/${id(30)}/decision` && init.method === 'POST') {
                decisions++; expect(JSON.parse(init.body)).toEqual({ decision: 'cancelled' });
                requests = [request(me, stranger, 'cancelled')];
                return response({ id: id(30), status: 'cancelled' });
            }
            return answer({ requests })(path);
        });
        renderRoute();
        const outbound = await screen.findByRole('article', { name: 'Outgoing request: Cloud directory character' });
        expect(within(outbound).queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
        fireEvent.click(within(outbound).getByRole('button', { name: 'Cancel request' }));
        await screen.findByText('The server reports request status: Cancelled');
        await waitFor(() => expect(within(card('Cloud directory character')).getByRole('button', { name: 'Send friend request' })).toBeEnabled());
        expect(decisions).toBe(1);
    });

    it('requires a fresh read after a lost write response, and does not resend when the server actually committed it', async () => {
        let requests = [], calls = 0;
        mocks.fetch.mockImplementation(async (path, init) => {
            if (path === '/v1/friend-requests' && init.method === 'POST') {
                calls++; requests = [request(me, stranger)]; throw Error('Synthetic lost response');
            }
            return answer({ requests })(path);
        });
        renderRoute();
        await screen.findByRole('article', { name: 'Cloud directory character' });
        fireEvent.click(within(card('Cloud directory character')).getByRole('button', { name: 'Send friend request' }));
        await screen.findByText('The server outcome is unconfirmed.');
        expect(screen.queryByRole('article', { name: 'Cloud directory character' })).not.toBeInTheDocument();
        expect(calls).toBe(1);
        fireEvent.click(screen.getByRole('button', { name: 'Refresh cloud contacts' }));
        await screen.findByRole('article', { name: 'Outgoing request: Cloud directory character' });
        expect(within(card('Cloud directory character')).queryByRole('button', { name: 'Send friend request' })).not.toBeInTheDocument();
        expect(calls).toBe(1);
    });

    it('uses actual relationship decisions and describes an own-block release that remains blocked', async () => {
        let relationships = [relationship(accepted)], actions = [];
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        try {
            mocks.fetch.mockImplementation(async (path, init) => {
                if (path === `/v1/relationships/${id(20)}/decision` && init.method === 'POST') {
                    const { action } = JSON.parse(init.body); actions.push(action);
                    const state = 'blocked'; relationships = [relationship(accepted, state)];
                    return response({ id: id(20), state, idempotent: action === 'unblock' });
                }
                return answer({ relationships })(path);
            });
            renderRoute();
            await screen.findByRole('article', { name: 'Cloud accepted' });
            fireEvent.click(within(card('Cloud accepted')).getByRole('button', { name: 'Block contact' }));
            await waitFor(() => expect(within(card('Cloud accepted')).getByText('Blocked relationship')).toBeVisible());
            expect(within(card('Cloud accepted')).queryByRole('button', { name: 'Remove friend' })).not.toBeInTheDocument();
            fireEvent.click(within(card('Cloud accepted')).getByRole('button', { name: 'Release my block' }));
            await waitFor(() => expect(actions).toEqual(['block', 'unblock']));
            await screen.findByText('The server reports relationship state: Blocked relationship');
            await waitFor(() => expect(within(card('Cloud accepted')).getByRole('button', { name: 'Release my block' })).toBeEnabled());
            expect(within(card('Cloud accepted')).getByText('Blocked relationship')).toBeVisible();
            expect(confirm).toHaveBeenCalledWith('Release only your own block of Cloud accepted? Another block may remain.');
        } finally { confirm.mockRestore(); }
    });

    it('does not keep stale contacts if a refresh returns a record that is not the current actor’s relationship', async () => {
        renderRoute();
        await screen.findByRole('article', { name: 'Cloud accepted' });
        mocks.fetch.mockImplementation(answer({ relationships: [relationship(accepted, 'accepted', id(21), another)] }));
        fireEvent.click(screen.getByRole('button', { name: 'Refresh cloud contacts' }));
        await screen.findByText('Cloud contact record does not belong to this account');
        expect(screen.queryByRole('article', { name: 'Cloud accepted' })).not.toBeInTheDocument();
        expect(mocks.fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    });

    it('keeps legitimate local chat creation on its original route in local mode', async () => {
        mocks.cloudEnabled.mockReturnValue(false);
        mocks.createChat.mockReturnValue('local-chat');
        renderRoute();
        const friend = await screen.findByRole('button', { name: /Alpha local/ });
        fireEvent.click(friend);
        fireEvent.click(screen.getByRole('button', { name: 'Start Chat' }));
        await screen.findByText('Legacy chat route');
        expect(mocks.createChat).toHaveBeenCalledWith('Alpha local', ['local-a']);
        expect(mocks.fetch).not.toHaveBeenCalled();
    });
});

describe('bounded contact request lifetimes', () => {
    it('settles a stalled read, aborts siblings and ignores an eventual old response', async () => {
        vi.useFakeTimers();
        const session = createCloudContactsSession(readCloudAccountScope(), me);
        const late = deferred();
        try {
            session.connect();
            mocks.fetch.mockImplementation(path => path === '/v1/actors' ? late.promise : answer()(path));
            const pending = session.refresh();
            await vi.advanceTimersByTimeAsync(30_000);
            expect(await pending).toBe(false);
            expect(session.getSnapshot()).toMatchObject({ status: 'error', snapshot: null, busy: false, uncertain: false });
            expect(mocks.fetch.mock.calls.every(([, init]) => init.signal.aborted)).toBe(true);
            late.resolve(response({ items: directory() }));
            await Promise.resolve();
            expect(session.getSnapshot().snapshot).toBeNull();
        } finally { session.disconnect(); vi.useRealTimers(); }
    });

    it('bounds a stalled write without automatic retry and never revives its eventual receipt', async () => {
        vi.useFakeTimers();
        const session = createCloudContactsSession(readCloudAccountScope(), me);
        const late = deferred();
        try {
            session.connect();
            expect(await session.refresh()).toBe(true);
            mocks.fetch.mockImplementation((path, init) => init.method === 'POST' ? late.promise : answer()(path));
            const pending = session.mutate(session.getSnapshot().generation, { type: 'request', peerId: stranger });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(await pending).toMatchObject({ success: false, uncertain: true });
            expect(session.getSnapshot()).toMatchObject({ status: 'error', snapshot: null, busy: false, uncertain: true });
            const count = mocks.fetch.mock.calls.length;
            late.resolve(response({ id: id(30), deduped: false }, 201));
            await Promise.resolve();
            expect(mocks.fetch.mock.calls).toHaveLength(count);
            expect(session.getSnapshot().notice).toBeNull();
        } finally { session.disconnect(); vi.useRealTimers(); }
    });

    it('distinguishes a confirmed write from a stalled reconciliation read', async () => {
        vi.useFakeTimers();
        const session = createCloudContactsSession(readCloudAccountScope(), me);
        const late = deferred();
        try {
            session.connect();
            expect(await session.refresh()).toBe(true);
            mocks.fetch.mockImplementation((path, init) => init.method === 'POST' ? Promise.resolve(response({ id: id(30), deduped: false }, 201))
                : path === '/v1/actors' ? late.promise : answer()(path));
            const pending = session.mutate(session.getSnapshot().generation, { type: 'request', peerId: stranger });
            await vi.advanceTimersByTimeAsync(1);
            expect(session.getSnapshot()).toMatchObject({ status: 'loading', notice: { type: 'request' }, uncertain: false });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(await pending).toMatchObject({ success: true, refreshed: false, receipt: { type: 'request' } });
            expect(session.getSnapshot()).toMatchObject({ status: 'error', snapshot: null, notice: { type: 'request' }, uncertain: false });
        } finally { session.disconnect(); vi.useRealTimers(); }
    });
});
