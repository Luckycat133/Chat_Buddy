import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authedCloudFetch, boundCloudFetch, clearTokens, cloudAccountChangedEvent,
  buildSessionCloudClient, devSignIn, getCloud, loadTokens, openCloudSession, saveTokens,
} from './cloud-adapter.js';

const fetchMock = vi.fn<typeof fetch>();
const body = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});
const pair = (name: string, expired = false, owner = 'a') => ({
  accessToken: `${name}-access`, refreshToken: `${name}-refresh`,
  accessExpiresAt: expired ? '2000-01-01T00:00:00Z' : '2099-01-01T00:00:00Z',
  refreshExpiresAt: '2099-01-01T00:00:00Z',
  accountId: `account-${owner}`, actorId: `actor-${owner}`,
});
function rotated(name: string, owner = 'a') {
  const { actorId: _actorId, ...tokens } = pair(name, false, owner);
  return tokens;
}
function gate<T>() {
  let resolve!: (value: T) => void;
  const wait = new Promise<T>(r => { resolve = r; });
  return { wait, resolve };
}
const path = (input: Parameters<typeof fetch>[0]) => new URL(String(input)).pathname;
const auth = (init?: RequestInit) => new Headers(init?.headers).get('authorization');
const paths = () => fetchMock.mock.calls.map(([input]) => path(input));
function expectStored(name: string, owner = 'a') {
  const { accessExpiresAt, refreshExpiresAt, ...tokens } = pair(name, false, owner);
  expect(loadTokens()).toEqual(tokens);
  expect(sessionStorage.getItem('cb.access_expires_at')).toBe(accessExpiresAt);
  expect(sessionStorage.getItem('cb.refresh_expires_at')).toBe(refreshExpiresAt);
}
const operation = () => authedCloudFetch('/v1/fixture', { method: 'POST', body: JSON.stringify({ intent: 'fixture' }) });

beforeEach(() => {
  sessionStorage.clear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('one tab, one logical cloud session', () => {
  it('single-flights concurrent expired refreshes and never executes an A request under a replacement account', async () => {
    saveTokens(pair('old', true));
    let refreshes = 0;
    const release = gate<Response>();
    fetchMock.mockImplementation((input, init) => {
      if (path(input) === '/v1/auth/refresh') return ++refreshes === 1 ? release.wait : Promise.resolve(body({}, 401));
      if (path(input) === '/v1/auth/dev-signin') return Promise.resolve(body(pair('unexpected', false, 'b')));
      return Promise.resolve(body({ bearer: auth(init) }));
    });
    const first = operation();
    const second = operation();
    release.resolve(body(rotated('fresh')));
    const results = await Promise.all([first, second].map(async request => (await request).json()));
    expect.soft(refreshes).toBe(1);
    expect.soft(paths()).not.toContain('/v1/auth/dev-signin');
    expect(results).toEqual([{ bearer: 'Bearer fresh-access' }, { bearer: 'Bearer fresh-access' }]);
    expectStored('fresh');
  });

  it('retains the truthful original 401 for rejected existing credentials, without demo account creation or replay', async () => {
    saveTokens(pair('old', true));
    fetchMock.mockImplementation(async (input, init) => {
      if (path(input) === '/v1/auth/refresh') return body({ error: 'revoked' }, 401);
      if (path(input) === '/v1/auth/dev-signin') return body(pair('unexpected', false, 'b'));
      return auth(init) === 'Bearer old-access' ? body({ error: 'original' }, 401) : body({ unexpected: true });
    });
    const res = await operation();
    expect.soft(res.status).toBe(401);
    expect.soft(paths()).toEqual(['/v1/auth/refresh', '/v1/fixture']);
    expect.soft(await res.json()).toEqual({ error: 'original' });
    expect(loadTokens().accountId).toBe('account-a');
  });

  it('rejects a late refresh after a newer explicit sign-in to the same account and does not overwrite either credential', async () => {
    saveTokens(pair('old', true));
    const release = gate<Response>();
    const started = gate<void>();
    fetchMock.mockImplementation(async input => {
      if (path(input) === '/v1/auth/refresh') { started.resolve(); return release.wait; }
      return body({ unexpected: true });
    });
    const pending = operation();
    const check = expect(pending).rejects.toThrow('signed-in account changed');
    await started.wait;
    saveTokens(pair('new-session'));
    release.resolve(body(rotated('late')));
    await check;
    expect.soft(paths()).toEqual(['/v1/auth/refresh']);
    expectStored('new-session');
  });

  it('does not resurrect credentials or start another bootstrap after sign-out during first-use bootstrap', async () => {
    const release = gate<Response>();
    fetchMock.mockImplementation(async input => path(input) === '/v1/auth/dev-signin' ? release.wait : body({ unexpected: true }));
    const pending = operation();
    const check = expect(pending).rejects.toThrow('signed-in account changed');
    clearTokens();
    release.resolve(body(pair('late')));
    await check;
    expect.soft(loadTokens().accessToken).toBeNull();
    expect.soft(paths()).toEqual(['/v1/auth/dev-signin']);
    await expect(operation()).rejects.toThrow('Sign in');
    expect(paths()).toEqual(['/v1/auth/dev-signin']);
  });

  it('does not retry an old-account mutation with the new account when its 401 arrives late', async () => {
    saveTokens(pair('old'));
    const release = gate<Response>();
    const started = gate<void>();
    fetchMock.mockImplementation(async (input, init) => {
      if (path(input) === '/v1/auth/refresh') return body(rotated('fresh', 'b'));
      if (auth(init) === 'Bearer old-access') { started.resolve(); return release.wait; }
      return body({ unexpected: true });
    });
    const pending = operation();
    const check = expect(pending).rejects.toThrow('signed-in account changed');
    await started.wait;
    saveTokens(pair('new-session', false, 'b'));
    release.resolve(body({ error: 'old' }, 401));
    await check;
    expect(paths()).toEqual(['/v1/fixture']);
    expect(loadTokens().accountId).toBe('account-b');
  });

  it('guards an in-flight response body after replacing the session, including a same-account backup clone', async () => {
    saveTokens(pair('old'));
    const value = body({ private: 'old account' });
    const release = gate<unknown>();
    const cloned = value.clone();
    vi.spyOn(cloned, 'json').mockImplementation(() => release.wait);
    vi.spyOn(value, 'clone').mockReturnValue(cloned);
    fetchMock.mockResolvedValue(value);
    const res = await boundCloudFetch('/v1/account/backup');
    const pending = res.clone().json();
    const check = expect(pending).rejects.toThrow('signed-in account changed');
    saveTokens(pair('new-session'));
    release.resolve({ private: 'old account' });
    await check;
    await expect(res.json()).rejects.toThrow('signed-in account changed');
  });

  it('uses the same refresh and authorization path for the live typed message client', async () => {
    saveTokens(pair('old', true));
    fetchMock.mockImplementation(async (input, init) => {
      if (path(input) === '/v1/auth/refresh') return body(rotated('fresh'));
      return auth(init) === 'Bearer fresh-access' ? body({ items: [] }) : body({ error: {} }, 401);
    });
    await expect(getCloud().getMessages('fixture-conversation')).resolves.toEqual({ items: [] });
    expect(paths()).toEqual(['/v1/auth/refresh', '/v1/conversations/fixture-conversation/messages']);
    expect(auth(fetchMock.mock.calls[1]?.[1])).toBe('Bearer fresh-access');
  });

  it('uses a concurrent successful rotation for late 401 recovery instead of consuming the new refresh again', async () => {
    saveTokens(pair('old'));
    const first401 = gate<Response>();
    let oldCalls = 0;
    fetchMock.mockImplementation(async (input, init) => {
      if (path(input) === '/v1/auth/refresh') return body(rotated('fresh'));
      if (auth(init) === 'Bearer old-access') return ++oldCalls === 1 ? first401.wait : body({}, 401);
      return body({ bearer: auth(init) });
    });
    const first = operation();
    expect(await (await operation()).json()).toEqual({ bearer: 'Bearer fresh-access' });
    first401.resolve(body({}, 401));
    expect(await (await first).json()).toEqual({ bearer: 'Bearer fresh-access' });
    expect(paths().filter(p => p === '/v1/auth/refresh')).toHaveLength(1);
    expect(paths().filter(p => p === '/v1/fixture')).toHaveLength(4);
  });

  it('publishes account changes on explicit same-account replacement, not on an ordinary refresh', async () => {
    saveTokens(pair('old', true));
    const onChange = vi.fn();
    globalThis.addEventListener(cloudAccountChangedEvent, onChange);
    try {
      fetchMock.mockImplementation(async input => path(input) === '/v1/auth/refresh' ? body(rotated('fresh')) : body({ ok: true }));
      expect((await operation()).status).toBe(200);
      expect(onChange).not.toHaveBeenCalled();
      saveTokens(pair('new-session'));
      expect(onChange).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.removeEventListener(cloudAccountChangedEvent, onChange);
    }
  });

  it('lets a later explicit dev sign-in win over a slow earlier sign-in', async () => {
    const late = gate<Response>();
    fetchMock.mockImplementationOnce(() => late.wait).mockResolvedValueOnce(body(pair('winner', false, 'b')));
    const first = devSignIn('First');
    const check = expect(first).rejects.toThrow('signed-in account changed');
    await expect(devSignIn('Second')).resolves.toEqual(pair('winner', false, 'b'));
    late.resolve(body(pair('obsolete')));
    await check;
    expectStored('winner', 'b');
  });
  it('does not send legacy or current credentials to another configured backend', async () => {
    saveTokens(pair('old'));
    sessionStorage.removeItem('cb.session_base_url'); // a pre-upgrade tab
    const alternative = buildSessionCloudClient('https://alternate.example.invalid');
    expect(alternative.getAccessToken()).toBeNull();
    await expect(alternative.getMessages('fixture')).rejects.toThrow('configured cloud server');
    expect(fetchMock).not.toHaveBeenCalled();
    saveTokens(pair('new-session'));
    await expect(alternative.getMessages('fixture')).rejects.toThrow('configured cloud server');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { ...rotated('wrong', 'b') },
    { ...rotated('wrong'), actorId: 'other-actor' },
    { ...rotated('incomplete'), accessToken: '' },
  ])('rejects a refresh response with wrong identity or missing credential', async response => {
    saveTokens(pair('old', true));
    fetchMock.mockImplementation(async (input, init) => {
      if (path(input) === '/v1/auth/refresh') return body(response);
      expect(auth(init)).toBe('Bearer old-access');
      return body({ error: 'original' }, 401);
    });
    expect((await operation()).status).toBe(401);
    expect(paths()).toEqual(['/v1/auth/refresh', '/v1/fixture']);
    expect(loadTokens().refreshToken).toBe('old-refresh');
  });

  it('does not bootstrap a partially stored legacy identity or a sensitive empty tab', async () => {
    await expect(boundCloudFetch('/v1/account/backup')).rejects.toThrow('Sign in');
    sessionStorage.setItem('cb.account_id', 'account-a');
    await expect(operation()).rejects.toThrow('Sign in');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps multi-step onboarding inside its original identity even after a successful first operation', async () => {
    saveTokens(pair('old'));
    fetchMock.mockResolvedValue(body({ conversationId: 'first' }));
    const scoped = await openCloudSession();
    expect(await (await scoped.fetch('/v1/onboarding/bootstrap', { method: 'POST' })).json()).toEqual({ conversationId: 'first' });
    saveTokens(pair('new-session', false, 'b'));
    await expect(scoped.fetch('/v1/conversations')).rejects.toThrow('signed-in account changed');
    expect(paths()).toEqual(['/v1/onboarding/bootstrap']);
  });

  it('does not retry an authorized request after a non-401 or network failure', async () => {
    saveTokens(pair('old'));
    fetchMock.mockResolvedValueOnce(body({ error: 'unavailable' }, 503)).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect((await operation()).status).toBe(503);
    await expect(operation()).rejects.toThrow('Failed to fetch');
    expect(paths()).toEqual(['/v1/fixture', '/v1/fixture']);
  });

});
