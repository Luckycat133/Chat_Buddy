import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CloudFirstContact from './CloudFirstContact';
import { LanguageProvider } from '../../context/LanguageContext';

const mocks = vi.hoisted(() => ({ openCloudSession: vi.fn(), cloudEnabled: vi.fn(() => true) }));
vi.mock('../../api/cloud-adapter', () => mocks);

let fixture = 0;
const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const instant = '2026-12-31T00:00:00.000Z';
function row(n, name, preview = null) {
  return {
    id: id(n), type: 'direct', publicName: name, avatarAssetId: null,
    createdAt: instant, activityAt: instant, memberStatus: 'active', lastReadSequence: 0,
    latest: preview === null ? null : { sequence: 1, kind: 'text', status: 'accepted', preview, createdAt: instant },
  };
}
const contact = (n, preview, welcomeUnread = false) => ({ ...row(n, null, preview), welcomeUnread });
function catalog(items, firstContact = null, onboarding = firstContact ? 'active' : 'missing', nextCursor = null) {
  return { items, catalog: { firstContact, onboarding, nextCursor } };
}
function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: vi.fn(async () => body) };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, bad) => { resolve = ok; reject = bad; });
  return { promise, resolve, reject };
}
function owner(name) {
  sessionStorage.setItem('cb.account_id', name + '-account');
  sessionStorage.setItem('cb.actor_id', name + '-actor');
  sessionStorage.setItem('cb.access_token', 'synthetic-access');
  sessionStorage.setItem('cb.refresh_token', 'synthetic-refresh');
  globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
}
function session(handler) {
  const result = { fetch: vi.fn(handler), assertCurrent: vi.fn() };
  mocks.openCloudSession.mockResolvedValue(result);
  return result;
}
function renderRoute() {
  return render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/chats']}>
        <Routes>
          <Route path="chats" element={<CloudFirstContact />} />
          <Route path="chats/:conversationId" element={<p>Conversation route</p>} />
        </Routes>
      </MemoryRouter>
    </LanguageProvider>
  );
}
const posts = (s) => s.fetch.mock.calls.filter(([path, init]) => path === '/v1/onboarding/bootstrap' && init?.method === 'POST');
const reads = (s) => s.fetch.mock.calls.filter(([path]) => path.startsWith('/v1/conversations'));

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('chat-buddy-lang', '"en"');
  sessionStorage.clear();
  owner('fixture-' + ++fixture);
  mocks.openCloudSession.mockReset();
  mocks.cloudEnabled.mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('live authorized cloud landing catalog', () => {
  it('immediately removes a committed previous-owner catalog and fences a delayed obsolete read', async () => {
    const a = session(async path => path === '/v1/onboarding/bootstrap'
      ? response({ conversationId: id(1), preview: 'Owner A preview', unread: true })
      : response(catalog([row(2, 'Owner A chat')], contact(1, 'Owner A preview', true))));
    renderRoute();
    expect(await screen.findByText('Owner A preview')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Owner A chat' })).toBeInTheDocument();
    const pending = deferred();
    a.fetch.mockImplementationOnce(() => pending.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh chats' }));
    await waitFor(() => expect(reads(a)).toHaveLength(2));
    const oldSignal = reads(a)[1][1].signal;
    const b = session(async path => path === '/v1/onboarding/bootstrap'
      ? response({ conversationId: id(3), preview: 'Owner B preview', unread: false })
      : response(catalog([row(4, 'Owner B chat')], contact(3, 'Owner B preview'))));
    act(() => owner('second'));
    expect(screen.queryByText('Owner A preview')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Owner A chat' })).not.toBeInTheDocument();
    expect(await screen.findByText('Owner B preview')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Owner B chat' })).toBeInTheDocument();
    expect.soft(oldSignal.aborted).toBe(true);
    await act(async () => pending.resolve(response(catalog([row(2, 'Old late row')], contact(1, 'Old late preview')))));
    expect(screen.queryByText('Old late preview')).not.toBeInTheDocument();
    expect(screen.queryByText('Owner A preview')).not.toBeInTheDocument();
    expect(posts(b)).toHaveLength(0);
  });

  it.each([403, 409])('keeps authorized other chats usable when first-contact initialization is refused (%s), without auto-posting on refresh', async (status) => {
    const s = session(async path => path === '/v1/onboarding/bootstrap'
      ? response({ error: { message: 'First contact refused' } }, status)
      : response(catalog([row(11, 'Authorized independent chat')])));
    const user = userEvent.setup();
    renderRoute();
    expect(await screen.findByRole('link', { name: 'Authorized independent chat' })).toBeInTheDocument();
    expect(screen.queryByTestId('first-contact-mira')).not.toBeInTheDocument();
    expect(posts(s)).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Refresh chats' }));
    await waitFor(() => expect(reads(s).length).toBeGreaterThanOrEqual(3));
    expect(screen.getByRole('link', { name: 'Authorized independent chat' })).toBeInTheDocument();
    expect(posts(s)).toHaveLength(1);
  });

  it('uses the authorized catalog rather than a bootstrap receipt to render a freshly initialized first contact', async () => {
    let bootstrapped = false;
    const s = session(async path => {
      if (path === '/v1/onboarding/bootstrap') {
        bootstrapped = true;
        // A stale or misleading receipt must not be rendered blindly.
        return response({ conversationId: id(99), preview: 'Unverified old receipt', unread: true });
      }
      return response(bootstrapped ? catalog([row(12, 'Other')], contact(13, 'Actually authorized welcome', true)) : catalog([row(12, 'Other')]));
    });
    renderRoute();
    expect(await screen.findByText('Actually authorized welcome')).toBeInTheDocument();
    expect(screen.getByTestId('first-contact-unread')).toBeInTheDocument();
    expect(screen.queryByText('Unverified old receipt')).not.toBeInTheDocument();
    expect(posts(s)).toHaveLength(1);
    expect(reads(s)).toHaveLength(2);
    await userEvent.setup().click(screen.getByTestId('first-contact-mira'));
    expect(await screen.findByText('Conversation route')).toBeInTheDocument();
  });

  it('does not bootstrap an active or historical unavailable first contact and refreshes only the authoritative current catalog', async () => {
    let next = catalog([row(21, 'Existing chat', 'Old summary')], contact(22, 'Existing first contact', true));
    const s = session(async path => path === '/v1/onboarding/bootstrap'
      ? response({ conversationId: id(22), preview: 'Existing first contact', unread: true })
      : response(next));
    vi.useFakeTimers();
    const view = renderRoute();
    await act(async () => {});
    expect(screen.getByText('Old summary')).toBeInTheDocument();
    expect(screen.getByTestId('first-contact-unread')).toBeInTheDocument();
    expect(posts(s)).toHaveLength(0);
    next = catalog([row(21, 'Existing chat', 'Updated summary')], null, 'unavailable');
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.queryByText('Old summary')).not.toBeInTheDocument();
    expect(screen.getByText('Updated summary')).toBeInTheDocument();
    expect(screen.queryByTestId('first-contact-mira')).not.toBeInTheDocument();
    expect(posts(s)).toHaveLength(0);
    vi.mocked(Object.getOwnPropertyDescriptor(document, 'visibilityState').get).mockReturnValue('hidden');
    const before = reads(s).length;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(reads(s)).toHaveLength(before);
    next = catalog([row(23, 'Revalidated on return')], null, 'unavailable');
    vi.mocked(Object.getOwnPropertyDescriptor(document, 'visibilityState').get).mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.getByText('Revalidated on return')).toBeInTheDocument();
    expect(screen.queryByText('Updated summary')).not.toBeInTheDocument();
    view.unmount();
    const after = reads(s).length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(reads(s)).toHaveLength(after);
  });

  it('pages using opaque next cursors and re-reads previous/latest pages rather than accumulating stale membership rows', async () => {
    const user = userEvent.setup();
    const cursor = 'synthetic-next-cursor';
    let latest = catalog([row(31, 'First page chat')], null, 'unavailable', cursor);
    const s = session(async path => path === '/v1/onboarding/bootstrap'
      ? response(null, 404)
      : response(path.includes('cursor=') ? catalog([row(32, 'Second page chat')], null, 'unavailable') : latest));
    renderRoute();
    expect(await screen.findByText('First page chat')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More chats' }));
    expect(await screen.findByText('Second page chat')).toBeInTheDocument();
    expect(screen.queryByText('First page chat')).not.toBeInTheDocument();
    expect(reads(s).at(-1)[0]).toContain('cursor=' + cursor);
    latest = catalog([row(33, 'Newly authorized first page')], null, 'unavailable');
    await user.click(screen.getByRole('button', { name: 'Previous chats' }));
    expect(await screen.findByText('Newly authorized first page')).toBeInTheDocument();
    expect(screen.queryByText('Second page chat')).not.toBeInTheDocument();
    expect(posts(s)).toHaveLength(0);
  });

  it('fails closed on revoked list access and does not allow an old list to persist', async () => {
    const s = session(async path => path === '/v1/onboarding/bootstrap'
      ? response({ conversationId: id(41), preview: 'Visible contact' })
      : response(catalog([row(42, 'Previously authorized')], contact(41, 'Visible contact'))));
    renderRoute();
    expect(await screen.findByText('Previously authorized')).toBeInTheDocument();
    s.fetch.mockResolvedValueOnce(response({ error: { message: 'Conversation access revoked' } }, 403));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh chats' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Previously authorized')).not.toBeInTheDocument();
    expect(screen.queryByText('Visible contact')).not.toBeInTheDocument();
  });

  it('recognizes an old server, verifies a first-contact receipt by the targeted membership lookup and masks serialized snapshot titles', async () => {
    const legacy = { id: id(51), type: 'direct', publicName: 'onboarding:{"facts":{"private":"Never render this"}}', avatarAssetId: null,
      memberStatus: 'active', createdAt: instant, lastReadSequence: 0 };
    const other = { id: id(52), type: 'direct', publicName: 'Legacy authorized chat', avatarAssetId: null,
      memberStatus: 'active', createdAt: instant, lastReadSequence: 0 };
    const s = session(async (path) => {
      if (path === '/v1/onboarding/bootstrap') return response({ conversationId: legacy.id, preview: 'Legacy welcome', unread: true });
      if (path.includes('ids=')) return response({ items: [legacy] });
      return response({ items: [other] });
    });
    renderRoute();
    expect(await screen.findByText('Legacy welcome')).toBeInTheDocument();
    expect(screen.getByText('Legacy authorized chat')).toBeInTheDocument();
    expect(screen.queryByText(/Never render this/)).not.toBeInTheDocument();
    expect(screen.getByText('This server does not support the recent-chat catalog. Update the server to page and refresh recent activity.')).toBeInTheDocument();
    expect(reads(s).some(([path]) => path.includes('ids=' + legacy.id))).toBe(true);
    expect(posts(s)).toHaveLength(1);
  });

  it('does not blindly retry an unresolved first-contact write after returning to the same owner’s catalog', async () => {
    const pending = deferred();
    const first = session(async path => path === '/v1/onboarding/bootstrap'
      ? pending.promise : response(catalog([row(61, 'Other existing chat')])));
    const initial = renderRoute();
    expect(await screen.findByText('Other existing chat')).toBeInTheDocument();
    await waitFor(() => expect(posts(first)).toHaveLength(1));
    const signal = posts(first)[0][1].signal;
    initial.unmount();
    expect(signal.aborted).toBe(true);
    let created = false;
    const second = session(async path => {
      if (path === '/v1/onboarding/bootstrap') {
        created = true;
        return response({ conversationId: id(62), preview: 'new', unread: true });
      }
      return response(created ? catalog([row(61, 'Other existing chat')], contact(62, 'Confirmed contact', true)) :
        catalog([row(61, 'Other existing chat')]));
    });
    renderRoute();
    expect(await screen.findByText('Other existing chat')).toBeInTheDocument();
    expect.soft(posts(second)).toHaveLength(0);
    await act(async () => pending.resolve(response({ conversationId: id(99), preview: 'obsolete', unread: true })));
    expect(screen.queryByText('obsolete')).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try first contact again' }));
    expect(await screen.findByText('Confirmed contact')).toBeInTheDocument();
    expect(posts(second)).toHaveLength(1);
  });

  it('keeps other chats usable during a slow initialization, then cancels the stale initialization on catalog revocation', async () => {
    const pending = deferred();
    const s = session(async path => path === '/v1/onboarding/bootstrap'
      ? pending.promise : response(catalog([row(71, 'Visible while bootstrap waits')])));
    vi.useFakeTimers();
    renderRoute();
    await act(async () => {});
    expect(screen.getByText('Visible while bootstrap waits')).toBeInTheDocument();
    expect(posts(s)).toHaveLength(1);
    const signal = posts(s)[0][1].signal;
    s.fetch.mockResolvedValueOnce(response({ error: { message: 'Catalog revoked' } }, 403));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.queryByText('Visible while bootstrap waits')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Catalog revoked');
    expect.soft(signal.aborted).toBe(true);
    const before = reads(s).length;
    await act(async () => pending.resolve(response({ conversationId: id(72), preview: 'Late old contact', unread: true })));
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect.soft(reads(s)).toHaveLength(before);
    expect(screen.queryByText('Late old contact')).not.toBeInTheDocument();
  });

  it('reconciles a lost first-contact receipt from the authoritative catalog with no second POST', async () => {
    let created = false;
    const s = session(async path => {
      if (path === '/v1/onboarding/bootstrap') {
        created = true;
        throw new TypeError('Receipt lost');
      }
      return response(created ? catalog([row(81, 'Other chat')], contact(82, 'Persisted welcome', true)) :
        catalog([row(81, 'Other chat')]));
    });
    renderRoute();
    expect(await screen.findByText('Persisted welcome')).toBeInTheDocument();
    expect(screen.getByTestId('first-contact-unread')).toBeInTheDocument();
    expect(posts(s)).toHaveLength(1);
    expect(screen.queryByText(/Could not initialize/)).not.toBeInTheDocument();
  });

  it('times out an unresponsive read, clears unverified rows, and ignores its eventual obsolete result', async () => {
    const s = session(async () => response(catalog([row(91, 'Before timeout')], null, 'unavailable')));
    vi.useFakeTimers();
    renderRoute();
    await act(async () => {});
    expect(screen.getByText('Before timeout')).toBeInTheDocument();
    const pending = deferred();
    s.fetch.mockImplementationOnce(() => pending.promise);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh chats' })));
    expect(reads(s)).toHaveLength(2);
    const signal = reads(s).at(-1)[1].signal;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(signal.aborted).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent('timed out');
    expect(screen.queryByText('Before timeout')).not.toBeInTheDocument();
    s.fetch.mockImplementation(async () => response(catalog([row(92, 'Recovered current')], null, 'unavailable')));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByText('Recovered current')).toBeInTheDocument();
    await act(async () => pending.resolve(response(catalog([row(91, 'Obsolete timeout response')], null, 'unavailable'))));
    expect(screen.queryByText('Obsolete timeout response')).not.toBeInTheDocument();
    expect(screen.getByText('Recovered current')).toBeInTheDocument();
  });

  it('does not create an implicit first contact while initially hidden, but permits an explicit start after returning', async () => {
    vi.mocked(Object.getOwnPropertyDescriptor(document, 'visibilityState').get).mockReturnValue('hidden');
    let created = false;
    const s = session(async path => {
      if (path === '/v1/onboarding/bootstrap') { created = true; return response({}); }
      return response(created ? catalog([], contact(93, 'Explicit welcome')) : catalog([]));
    });
    renderRoute();
    expect(await screen.findByRole('button', { name: 'Start first contact' })).toBeInTheDocument();
    expect(posts(s)).toHaveLength(0);
    vi.mocked(Object.getOwnPropertyDescriptor(document, 'visibilityState').get).mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(posts(s)).toHaveLength(0);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Start first contact' }));
    expect(await screen.findByText('Explicit welcome')).toBeInTheDocument();
    expect(posts(s)).toHaveLength(1);
  });

  it('allows an actual first-use owner acquisition without running an old ownerless request', async () => {
    sessionStorage.clear();
    const s = session(async () => response(catalog([row(94, 'Acquired owner chat')], null, 'unavailable')));
    mocks.openCloudSession.mockImplementationOnce(async () => {
      owner('initial-owner');
      return s;
    });
    renderRoute();
    expect(await screen.findByText('Acquired owner chat')).toBeInTheDocument();
    expect(reads(s)).toHaveLength(1);
    expect(posts(s)).toHaveLength(0);
  });

  it('rejects a malformed authoritative page instead of rendering duplicate or unverified chat rows', async () => {
    const s = session(async () => response(catalog([row(95, 'Duplicate'), row(95, 'Duplicate other')], null, 'unavailable')));
    renderRoute();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Duplicate')).not.toBeInTheDocument();
    expect(posts(s)).toHaveLength(0);
  });

  it('does not render a legacy bootstrap receipt whose targeted membership is no longer active', async () => {
    const legacy = { id: id(96), type: 'direct', publicName: 'onboarding:internal', avatarAssetId: null,
      memberStatus: 'left', createdAt: instant, lastReadSequence: 0 };
    const s = session(async path => {
      if (path === '/v1/onboarding/bootstrap') return response({ conversationId: legacy.id, preview: 'Revoked receipt', unread: true });
      if (path.includes('ids=')) return response({ items: [legacy] });
      return response({ items: [{ ...legacy, id: id(97), publicName: 'Still active legacy', memberStatus: 'active' }] });
    });
    renderRoute();
    expect(await screen.findByText('Still active legacy')).toBeInTheDocument();
    await waitFor(() => expect(reads(s).some(([path]) => path.includes('ids=' + legacy.id))).toBe(true));
    expect(screen.queryByText('Revoked receipt')).not.toBeInTheDocument();
    expect(screen.queryByTestId('first-contact-mira')).not.toBeInTheDocument();
  });


  it('removes the catalog when stored credentials belong to a different backend, without using those credentials for a new bootstrap', async () => {
    const s = session(async () => response(catalog([row(101, 'Original server chat')], null, 'unavailable')));
    renderRoute();
    expect(await screen.findByText('Original server chat')).toBeInTheDocument();
    mocks.openCloudSession.mockRejectedValueOnce(Error('Sign in to the configured cloud server'));
    act(() => {
      sessionStorage.setItem('cb.session_base_url', 'https://different-backend.example');
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    expect(screen.queryByText('Original server chat')).not.toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('configured cloud server');
    expect(posts(s)).toHaveLength(0);
    const current = session(async () => response(catalog([row(102, 'Current server chat')], null, 'unavailable')));
    act(() => {
      sessionStorage.removeItem('cb.session_base_url');
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    expect(await screen.findByText('Current server chat')).toBeInTheDocument();
    expect(screen.queryByText('Original server chat')).not.toBeInTheDocument();
    expect(posts(current)).toHaveLength(0);
  });

  it('defensively masks a reserved onboarding title in a catalog response and rejects non-text previews', async () => {
    const s = session(async () => response(catalog([row(103, 'onboarding:{"facts":{"private":"Do not render"}}')], null, 'unavailable')));
    renderRoute();
    expect(await screen.findByRole('link', { name: 'Conversation' })).toBeInTheDocument();
    expect(screen.queryByText(/Do not render/)).not.toBeInTheDocument();
    const image = row(104, 'Invalid image', 'data:image/png;base64,AAAA');
    image.latest.kind = 'image';
    s.fetch.mockResolvedValueOnce(response(catalog([image], null, 'unavailable')));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh chats' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(/data:image/)).not.toBeInTheDocument();
  });

});
