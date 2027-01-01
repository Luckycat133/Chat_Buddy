/**
 * CloudChatWindow — /chats/:conversationId route smoke test.
 * Verifies: loading state, message rendering, failure alert, and composer send.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import CloudChatWindow from './CloudChatWindow';
import { LanguageProvider } from '../../context/LanguageContext';

let fixtureNumber = 0;
let fixtureAccount;
const cloudMocks = vi.hoisted(() => ({
  getCloud: vi.fn(),
  authedCloudFetch: vi.fn(),
  loadTokens: vi.fn(() => ({ actorId: 'actor-me' })),
  cloudEnabled: vi.fn(() => true),
}));

vi.mock('../../api/cloud-adapter', () => ({
  getCloud: cloudMocks.getCloud,
  authedCloudFetch: cloudMocks.authedCloudFetch,
  loadTokens: cloudMocks.loadTokens,
  cloudEnabled: cloudMocks.cloudEnabled,
}));

function createMockCloud(overrides = {}) {
  return {
    getMessages: vi.fn().mockResolvedValue({ items: [] }),
    listActors: vi.fn().mockResolvedValue([]),
    sendMessage: vi.fn().mockResolvedValue({ id: 'msg-1', sequence: 1 }),
    ...overrides,
  };
}

function renderRoute(cloud) {
  cloudMocks.getCloud.mockReturnValue(cloud);
  return render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/chats/c1']}>
        <Routes>
          <Route path="chats/:conversationId" element={<CloudChatWindow />} />
        </Routes>
      </MemoryRouter>
    </LanguageProvider>,
  );
}

describe('CloudChatWindow', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    fixtureAccount = 'account-me-' + ++fixtureNumber;
    sessionStorage.setItem('cb.account_id', fixtureAccount);
    sessionStorage.setItem('cb.actor_id', 'actor-me');
    sessionStorage.setItem('cb.access_token', 'synthetic-fixture-access');
    sessionStorage.setItem('cb.refresh_token', 'synthetic-fixture-refresh');
    cloudMocks.getCloud.mockReset();
    cloudMocks.authedCloudFetch.mockReset().mockResolvedValue({ ok: true });
    cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-me' });
    cloudMocks.cloudEnabled.mockReturnValue(true);
  });

  it('test_when_messages_load_should_render_timeline_bubbles', async () => {
    const cloud = createMockCloud({
      getMessages: vi.fn().mockResolvedValue({
        items: [
          {
            id: 'm1',
            conversationId: 'c1',
            senderActorId: 'actor-1',
            sequence: 1,
            clientIdempotencyKey: 'k1',
            kind: 'text',
            content: 'Hello from cloud',
            structuredPayload: null,
            replyToMessageId: null,
            burstId: null,
            status: 'accepted',
            createdAt: '2026-09-24T00:00:00.000Z',
            editedAt: null,
            deletedAt: null,
          },
        ],
      }),
      listActors: vi.fn().mockResolvedValue([{ id: 'actor-1', publicName: 'Mira' }]),
    });
    renderRoute(cloud);

    await waitFor(() => expect(screen.getByTestId('cloud-message-timeline')).toBeInTheDocument());
    expect(screen.getByText('Hello from cloud')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '朗读' })).toBeInTheDocument();
    expect(cloudMocks.authedCloudFetch).not.toHaveBeenCalled();
  });

  it('test_when_load_fails_should_show_alert_with_retry_button', async () => {
    const cloud = createMockCloud({
      getMessages: vi.fn().mockRejectedValue(new Error('Boom')),
    });
    renderRoute(cloud);

    await waitFor(() => expect(screen.getByTestId('cloud-chat-error')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/Boom/);
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('saves the Mira receipt only after a failed timeline successfully retries and renders', async () => {
    const user = userEvent.setup();
    const welcome = {
      id: 'mira-welcome',
      conversationId: 'c1',
      senderActorId: 'actor-mira',
      sequence: 1,
      clientIdempotencyKey: 'mira-first-contact-v1',
      kind: 'text',
      content: 'Hi from Mira',
      status: 'accepted',
      createdAt: '2026-09-24T00:00:00.000Z',
    };
    let renderedWhenPosted;
    cloudMocks.authedCloudFetch.mockImplementation(async () => {
      renderedWhenPosted = screen.queryByText(welcome.content);
      return { ok: true };
    });
    const cloud = createMockCloud({
      getMessages: vi.fn()
        .mockRejectedValueOnce(new Error('Timeline offline'))
        .mockResolvedValue({ items: [welcome] }),
      listActors: vi.fn().mockResolvedValue([{ id: 'actor-mira', publicName: 'Mira' }]),
    });

    renderRoute(cloud);
    expect(await screen.findByTestId('cloud-chat-error')).toBeInTheDocument();
    expect(cloudMocks.authedCloudFetch).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(welcome.content)).toBeInTheDocument();
    await waitFor(() => expect(cloudMocks.authedCloudFetch).toHaveBeenCalledExactlyOnceWith(
      '/v1/onboarding/read',
      { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: 'c1', messageId: welcome.id }) },
    ));
    expect(renderedWhenPosted).toBeInTheDocument();
  });

  it('test_when_user_sends_message_should_call_cloud_send', async () => {
    const user = userEvent.setup();
    const cloud = createMockCloud();
    renderRoute(cloud);

    await waitFor(() => expect(screen.getByTestId('cloud-message-timeline')).toBeInTheDocument());
    const input = screen.getByPlaceholderText(/type a message/i);
    await user.type(input, 'hi');
    await user.click(screen.getByLabelText(/send/i));

    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(1));
    expect(cloud.sendMessage).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ content: 'hi', kind: 'text' }),
    );
  });

  it('test_when_send_fails_should_show_role_alert_with_retry', async () => {
    const user = userEvent.setup();
    const cloud = createMockCloud({
      sendMessage: vi.fn().mockRejectedValue(new Error('Send failed')),
    });
    renderRoute(cloud);

    await waitFor(() => expect(screen.getByTestId('cloud-message-timeline')).toBeInTheDocument());
    const input = screen.getByPlaceholderText(/type a message/i);
    await user.type(input, 'oops');
    await user.click(screen.getByLabelText(/send/i));

    await waitFor(() => expect(screen.getByTestId('cloud-message-error')).toBeInTheDocument());
    expect(screen.getByTestId('cloud-message-error')).toHaveAttribute('role', 'alert');
  });

  it('replaces the rendered conversation and editor when another owner opens the same conversation ID', async () => {
    const user = userEvent.setup();
    const message = content => ({
      id: 'same-conversation-message', conversationId: 'c1', senderActorId: 'actor-other', sequence: 1,
      clientIdempotencyKey: 'fixture-message', kind: 'text', content, structuredPayload: null,
      replyToMessageId: null, burstId: null, status: 'accepted',
      createdAt: '2026-12-31T00:00:00Z', editedAt: null, deletedAt: null,
    });
    const cloud = createMockCloud({
      getMessages: vi.fn(async () => ({
        items: [message(sessionStorage.getItem('cb.account_id') === fixtureAccount ? 'Owner A message' : 'Owner B message')],
      })),
    });
    renderRoute(cloud);
    expect(await screen.findByText('Owner A message')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox'), 'Owner A unsent');
    act(() => {
      sessionStorage.setItem('cb.account_id', 'account-b');
      sessionStorage.setItem('cb.actor_id', 'actor-b');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-b' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    expect(await screen.findByText('Owner B message')).toBeInTheDocument();
    expect(screen.queryByText('Owner A message')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    await user.type(screen.getByRole('textbox'), 'Owner B unsent');
    act(() => {
      sessionStorage.setItem('cb.account_id', fixtureAccount);
      sessionStorage.setItem('cb.actor_id', 'actor-me');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-me' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    expect(await screen.findByText('Owner A message')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Owner A unsent');
    expect(screen.queryByText('Owner B message')).not.toBeInTheDocument();
  });


  it('retries one unconfirmed bubble with its original operation key and clears only the acknowledged draft', async () => {
    const user = userEvent.setup();
    const cloud = createMockCloud({
      sendMessage: vi.fn().mockRejectedValueOnce(new Error('receipt lost')).mockResolvedValueOnce({ id: 'only-one', sequence: 3 }),
    });
    renderRoute(cloud);
    const input = await screen.findByRole('textbox');
    await user.type(input, 'one uncertain send');
    await user.click(screen.getByLabelText(/send/i));
    const failed = await screen.findByTestId('cloud-message-error');
    const original = cloud.sendMessage.mock.calls[0][1];
    await user.click(failed.querySelector('button'));
    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(2));
    expect.soft(cloud.sendMessage.mock.calls[1][1]).toEqual(original);
    await waitFor(() => expect(screen.queryByTestId('cloud-message-error')).not.toBeInTheDocument());
    expect(screen.getAllByTestId('cloud-message-bubble')).toHaveLength(1);
    expect(input).toHaveValue('');
  });

  it('resubmitting the unchanged failed composer draft uses the same operation, but new typing remains untouched by an old bubble retry', async () => {
    const user = userEvent.setup();
    const cloud = createMockCloud({
      sendMessage: vi.fn().mockRejectedValueOnce(new Error('first failure'))
        .mockRejectedValueOnce(new Error('second failure'))
        .mockResolvedValueOnce({ id: 'only-one', sequence: 3 }),
    });
    renderRoute(cloud);
    const input = await screen.findByRole('textbox');
    await user.type(input, 'same draft');
    await user.click(screen.getByLabelText(/send/i));
    await screen.findByTestId('cloud-message-error');
    const key = cloud.sendMessage.mock.calls[0][1].clientIdempotencyKey;
    await user.click(screen.getByLabelText(/send/i));
    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(2));
    expect.soft(cloud.sendMessage.mock.calls[1][1].clientIdempotencyKey).toBe(key);
    await user.clear(input);
    await user.type(input, 'new unsent draft');
    const failures = screen.getAllByTestId('cloud-message-error');
    expect.soft(failures).toHaveLength(1);
    await user.click(failures[0].querySelector('button'));
    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(3));
    expect.soft(cloud.sendMessage.mock.calls[2][1].clientIdempotencyKey).toBe(key);
    await waitFor(() => expect(screen.queryByTestId('cloud-message-error')).not.toBeInTheDocument());
    expect(input).toHaveValue('new unsent draft');
    expect(screen.getAllByTestId('cloud-message-bubble')).toHaveLength(1);
  });


  it('reopens an unresolved draft and pending operation in the same scope without automatic dispatch', async () => {
    const user = userEvent.setup();
    const cloud = createMockCloud({
      sendMessage: vi.fn().mockRejectedValueOnce(Error('ambiguous receipt')).mockResolvedValueOnce({ id: 'resolved', sequence: 6 }),
    });
    const first = renderRoute(cloud);
    await user.type(await screen.findByRole('textbox'), 'leave and return');
    await user.click(screen.getByLabelText(/send/i));
    await screen.findByTestId('cloud-message-error');
    const original = cloud.sendMessage.mock.calls[0][1];
    first.unmount();
    renderRoute(cloud);
    const failed = await screen.findByTestId('cloud-message-error');
    expect(failed).toHaveTextContent('leave and return');
    expect(screen.getByRole('textbox')).toHaveValue('leave and return');
    expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
    await user.click(failed.querySelector('button'));
    await waitFor(() => expect(screen.queryByTestId('cloud-message-error')).not.toBeInTheDocument());
    expect(cloud.sendMessage.mock.calls[1][1]).toEqual(original);
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('does not carry an outgoing operation to another owner of the same conversation', async () => {
    const user = userEvent.setup();
    const cloud = createMockCloud({ sendMessage: vi.fn().mockRejectedValueOnce(Error('owner A ambiguous')).mockResolvedValueOnce({ id: 'confirmed-a', sequence: 7 }) });
    renderRoute(cloud);
    await user.type(await screen.findByRole('textbox'), 'private A operation');
    await user.click(screen.getByLabelText(/send/i));
    await screen.findByTestId('cloud-message-error');
    const original = cloud.sendMessage.mock.calls[0][1];

    act(() => {
      sessionStorage.setItem('cb.account_id', 'other-owner');
      sessionStorage.setItem('cb.actor_id', 'actor-other');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-other' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    await screen.findByRole('textbox');
    expect(screen.queryByText('private A operation')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    await user.type(screen.getByRole('textbox'), 'private B unsent');

    act(() => {
      sessionStorage.setItem('cb.account_id', fixtureAccount);
      sessionStorage.setItem('cb.actor_id', 'actor-me');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-me' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    const failed = await screen.findByTestId('cloud-message-error');
    expect(failed).toHaveTextContent('private A operation');
    expect(screen.getByRole('textbox')).toHaveValue('private A operation');
    expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
    await user.click(failed.querySelector('button'));
    await waitFor(() => expect(screen.queryByTestId('cloud-message-error')).not.toBeInTheDocument());
    expect(cloud.sendMessage.mock.calls[1][1]).toEqual(original);
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('reconciles an exact server row on explicit refresh without another POST and acknowledges the matching draft', async () => {
    const user = userEvent.setup();
    const cloud = createMockCloud({ sendMessage: vi.fn().mockRejectedValue(Error('receipt lost')) });
    renderRoute(cloud);
    await user.type(await screen.findByRole('textbox'), 'committed but lost');
    await user.click(screen.getByLabelText(/send/i));
    await screen.findByTestId('cloud-message-error');
    const original = cloud.sendMessage.mock.calls[0][1];
    cloud.getMessages.mockResolvedValueOnce({ items: [{
      id: 'confirmed-by-history', conversationId: 'c1', senderActorId: 'actor-me',
      sequence: 9, clientIdempotencyKey: original.clientIdempotencyKey, kind: 'text',
      content: original.content, status: 'accepted', createdAt: '2026-12-31T00:00:00Z',
      structuredPayload: null, replyToMessageId: null, editedAt: null, deletedAt: null,
    }] });
    await user.click(screen.getByRole('button', { name: /refresh messages/i }));
    await waitFor(() => expect(screen.queryByTestId('cloud-message-error')).not.toBeInTheDocument());
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.getAllByTestId('cloud-message-bubble')).toHaveLength(1);
    expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
  });


  it('does not let a late owner-A receipt erase the newer owner-B view or draft', async () => {
    const user = userEvent.setup();
    let rejectOld;
    const post = new Promise((_, reject) => { rejectOld = reject; });
    const cloud = createMockCloud({
      sendMessage: vi.fn().mockImplementationOnce(() => post).mockResolvedValueOnce({ id: 'b-sent', sequence: 2 }),
    });
    renderRoute(cloud);
    await user.type(await screen.findByRole('textbox'), 'owner A pending');
    await user.click(screen.getByLabelText(/send/i));
    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(1));
    const aRequest = cloud.sendMessage.mock.calls[0][1];

    act(() => {
      sessionStorage.setItem('cb.account_id', 'owner-b-pending');
      sessionStorage.setItem('cb.actor_id', 'actor-b');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-b' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    await user.type(await screen.findByRole('textbox'), 'owner B sent');
    await user.click(screen.getByLabelText(/send/i));
    await waitFor(() => expect(screen.getByText('owner B sent')).toBeInTheDocument());
    await user.type(screen.getByRole('textbox'), 'owner B unsent');
    await act(async () => rejectOld(Error('old owner lost response')));
    expect(screen.queryByText('owner A pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cloud-message-error')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('owner B unsent');

    act(() => {
      sessionStorage.setItem('cb.account_id', fixtureAccount);
      sessionStorage.setItem('cb.actor_id', 'actor-me');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-me' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    const failed = await screen.findByTestId('cloud-message-error');
    expect(failed).toHaveTextContent('owner A pending');
    expect(screen.getByRole('textbox')).toHaveValue('owner A pending');
    expect(cloud.sendMessage.mock.calls[1][1].clientIdempotencyKey).not.toBe(aRequest.clientIdempotencyKey);
    expect(cloud.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('allows an initial owner acquisition to mount the authorized view without ever posting draft content', async () => {
    sessionStorage.clear();
    cloudMocks.loadTokens.mockReturnValue({ actorId: null });
    const cloud = createMockCloud({
      getMessages: vi.fn(async () => {
        if (!sessionStorage.getItem('cb.account_id')) {
          sessionStorage.setItem('cb.account_id', fixtureAccount);
          sessionStorage.setItem('cb.actor_id', 'actor-me');
          sessionStorage.setItem('cb.access_token', 'synthetic-access');
          cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-me' });
          globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
        }
        return { items: [] };
      }),
    });
    renderRoute(cloud);
    expect(await screen.findByTestId('cloud-message-timeline')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeEnabled();
    expect(cloud.sendMessage).not.toHaveBeenCalled();
  });

  it('shows earlier/newer/latest navigation and replaces rather than retaining a now-empty history page', async () => {
    const user = userEvent.setup();
    const row = (sequence) => ({
      id: 'page-row-' + sequence, conversationId: 'c1', senderActorId: 'actor-me',
      sequence, clientIdempotencyKey: 'page-key-' + sequence, kind: 'text',
      content: 'Window line ' + sequence, structuredPayload: null, replyToMessageId: null,
      burstId: null, status: 'accepted', deletedAt: null, editedAt: null, createdAt: '2026-12-31T00:00:00Z',
    });
    const latest = { items: Array.from({ length: 100 }, (_, i) => row(i + 21)),
      page: { window: 'latest', hasOlder: true, hasNewer: false } };
    const cloud = createMockCloud({ getMessages: vi.fn().mockResolvedValueOnce(latest)
      .mockResolvedValueOnce({ items: [row(20)], page: { window: 'older', anchor: 21, hasOlder: false, hasNewer: true } })
      .mockResolvedValueOnce({ items: [], page: { window: 'older', anchor: 21, hasOlder: false, hasNewer: true } })
      .mockResolvedValueOnce(latest) });
    renderRoute(cloud);
    expect(await screen.findByText('Window line 120')).toBeInTheDocument();
    expect(screen.queryByText('Window line 20')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Earlier messages' }));
    expect(await screen.findByText('Window line 20')).toBeInTheDocument();
    expect(screen.queryByText('Window line 120')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Newer messages' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Latest messages' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Refresh messages' }));
    expect(await screen.findByText('No messages in this history window.')).toBeInTheDocument();
    expect(screen.queryByText('Window line 20')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Latest messages' }));
    expect(await screen.findByText('Window line 120')).toBeInTheDocument();
    expect(cloud.sendMessage).not.toHaveBeenCalled();
  });

  it('labels the legacy server fallback instead of claiming its first page is latest', async () => {
    renderRoute(createMockCloud());
    expect(await screen.findByText('This server does not support latest-history paging. Update the server to see recent messages.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Latest messages' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeEnabled();
  });

  it('does not create an onboarding read receipt for a window that finishes while hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      const welcome = {
        id: 'mira-welcome', conversationId: 'c1', senderActorId: 'actor-mira',
        sequence: 1, clientIdempotencyKey: 'mira-first-contact-v1', kind: 'text',
        content: 'Visually read welcome', status: 'accepted', createdAt: '2026-09-24T00:00:00Z',
      };
      const cloud = createMockCloud({
        getMessages: vi.fn().mockResolvedValue({
          items: [welcome], page: { window: 'latest', hasOlder: false, hasNewer: false },
        }),
      });
      renderRoute(cloud);
      expect(await screen.findByText(welcome.content)).toBeInTheDocument();
      expect(cloudMocks.authedCloudFetch).not.toHaveBeenCalled();
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(cloudMocks.authedCloudFetch).toHaveBeenCalledTimes(1);
      expect(cloud.sendMessage).not.toHaveBeenCalled();
    } finally {
      visibility.mockRestore();
    }
  });

});
