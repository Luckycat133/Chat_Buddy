/**
 * CloudChatWindow — /chats/:conversationId route smoke test.
 * Verifies: loading state, message rendering, failure alert, and composer send.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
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

function renderRoute(cloud, entry = '/chats/c1') {
  cloudMocks.getCloud.mockReturnValue(cloud);
  return render(
    <LanguageProvider>
      <MemoryRouter initialEntries={[entry]}>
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
    localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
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

  it.each([['en', 'Read Aloud'], ['zh', '朗读']])('test_when_messages_load_should_render_timeline_bubbles (%s)', async (language, ttsLabel) => {
    localStorage.setItem('chat-buddy-lang', JSON.stringify(language));
    const cloud = createMockCloud({
      synthesizeSpeech: vi.fn(),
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
    expect(screen.getByRole('button', { name: ttsLabel, exact: true })).toBeInTheDocument();
    expect(cloud.synthesizeSpeech).not.toHaveBeenCalled();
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


  function quoteRow(sequence, content, overrides = {}) {
    return {
      id: '00000000-0000-4000-8000-' + String(sequence).padStart(12, '0'),
      conversationId: 'c1', senderActorId: 'actor-me', sequence, clientIdempotencyKey: 'quote-test-' + sequence,
      kind: 'text', content, structuredPayload: null, replyToMessageId: null, burstId: null, status: 'accepted',
      createdAt: '2026-12-31T00:00:00Z', editedAt: null, deletedAt: null, ...overrides,
    };
  }
  const quotePreview = row => ({ id: row.id, sequence: row.sequence, kind: row.kind,
    preview: row.kind === 'text' ? Array.from(row.content).slice(0, 160).join('') : null });
  const quoteButton = text => within(screen.getByText(text, { exact: true, selector: 'p' }).closest('[data-testid="cloud-message-bubble"]'))
    .getByRole('button', { name: 'Quote message' });
  const quoteDraft = () => screen.getByTestId('cloud-draft-quote');

  it('renders a bounded server-authorized cross-page quote and jumps to the exact original using a fresh anchored window', async () => {
    const user = userEvent.setup();
    const original = quoteRow(2, 'Old source message');
    const reply = quoteRow(150, 'A recent reply', { replyToMessageId: original.id });
    const current = [...Array.from({ length: 99 }, (_, i) => quoteRow(i + 51, 'Recent row ' + i)), reply];
    const cloud = createMockCloud({
      getMessages: vi.fn().mockResolvedValueOnce({ items: current,
        page: { window: 'latest', hasOlder: true, hasNewer: false }, replyPreviews: [quotePreview(original)] })
        .mockResolvedValueOnce({ items: [original], page: { window: 'through', anchor: 2, hasOlder: false, hasNewer: true }, replyPreviews: [] }),
    });
    renderRoute(cloud);
    expect(await screen.findByText('A recent reply')).toBeInTheDocument();
    const jump = screen.getByRole('button', { name: 'Open quoted message' });
    expect(jump).toHaveTextContent(original.content);
    expect(screen.getByTestId('cloud-message-timeline')).not.toHaveTextContent(original.id);
    await user.click(jump);
    await waitFor(() => expect(cloud.getMessages).toHaveBeenLastCalledWith('c1',
      expect.objectContaining({ window: 'through', anchor: 2, replyPreviews: true, signal: expect.any(AbortSignal) })));
    await waitFor(() => expect(screen.queryByText('A recent reply')).not.toBeInTheDocument());
    expect(screen.getByText(original.content)).toBeInTheDocument();
    expect(cloud.sendMessage).not.toHaveBeenCalled();
  });

  it('does not display the old quote when it disappears while a jump is being authorized', async () => {
    const user = userEvent.setup();
    const target = quoteRow(4, 'Withdrawn original');
    const reply = quoteRow(140, 'Later visible reply', { replyToMessageId: target.id });
    const other = quoteRow(3, 'Earlier visible neighbor');
    const current = [...Array.from({ length: 99 }, (_, i) => quoteRow(i + 41, 'Recent row ' + i)), reply];
    const cloud = createMockCloud({ getMessages: vi.fn()
      .mockResolvedValueOnce({ items: current, page: { window: 'latest', hasOlder: true, hasNewer: false }, replyPreviews: [quotePreview(target)] })
      .mockResolvedValueOnce({ items: [other], page: { window: 'through', anchor: 4, hasOlder: false, hasNewer: true }, replyPreviews: [] }) });
    renderRoute(cloud);
    await user.click(await screen.findByRole('button', { name: 'Open quoted message' }));
    expect(await screen.findByText('Quoted message is no longer visible.')).toBeInTheDocument();
    expect(screen.getByText(other.content)).toBeInTheDocument();
    expect(screen.queryByText(target.content)).not.toBeInTheDocument();
    expect(screen.getByTestId('cloud-message-timeline')).not.toHaveTextContent(target.id);
  });

  it('holds an immutable quoted POST across failures/retry, and changing only the quote creates a new independent draft revision', async () => {
    const user = userEvent.setup();
    const a = quoteRow(1, 'First target'), b = quoteRow(2, 'Second target');
    let acceptFirstRetry;
    const retryReceipt = new Promise(resolve => { acceptFirstRetry = resolve; });
    const cloud = createMockCloud({
      getMessages: vi.fn().mockResolvedValue({ items: [a, b], replyPreviews: [] }),
      sendMessage: vi.fn().mockRejectedValueOnce(Error('Ambiguous send')).mockImplementationOnce(() => retryReceipt)
        .mockResolvedValueOnce({ id: 'other-receipt', sequence: 4 }),
    });
    renderRoute(cloud);
    await screen.findByText(a.content);
    await user.click(quoteButton(a.content));
    expect(quoteDraft()).toHaveTextContent(a.content);
    await user.type(screen.getByRole('textbox'), 'identical body');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    const failed = await screen.findByTestId('cloud-message-error');
    const original = cloud.sendMessage.mock.calls[0][1];
    expect.soft(original).toMatchObject({ content: 'identical body', replyToMessageId: a.id });
    await user.click(quoteButton(b.content));
    expect(quoteDraft()).toHaveTextContent(b.content);
    expect(screen.getByRole('textbox')).toHaveValue('identical body');
    await user.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect.soft(cloud.sendMessage.mock.calls[1][1]).toEqual(original);
    await act(async () => acceptFirstRetry({ id: 'old-receipt', sequence: 3 }));
    expect(screen.getByRole('textbox')).toHaveValue('identical body');
    expect(quoteDraft()).toHaveTextContent(b.content);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(3));
    expect.soft(cloud.sendMessage.mock.calls[2][1]).toMatchObject({ content: 'identical body', replyToMessageId: b.id });
    expect(cloud.sendMessage.mock.calls[2][1].clientIdempotencyKey).not.toBe(original.clientIdempotencyKey);
    await waitFor(() => expect(screen.queryByTestId('cloud-draft-quote')).not.toBeInTheDocument());
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('restores only the scoped quote ID, reads a fresh selected-target projection across windows, and removes a withdrawn preview without clearing the text', async () => {
    const user = userEvent.setup();
    const selected = quoteRow(2, 'Fresh original caption'), tail = quoteRow(150, 'Latest visible row');
    const current = [...Array.from({ length: 99 }, (_, i) => quoteRow(i + 51, 'Latest row ' + i)), tail];
    let enabled = true;
    const cloud = createMockCloud({ getMessages: vi.fn(async (_id, options) => ({
      items: options.window === 'older' ? (enabled ? [selected] : []) : current,
      page: options.window === 'older' ? { window: 'older', anchor: 51, hasOlder: false, hasNewer: true }
        : { window: 'latest', hasOlder: enabled, hasNewer: false },
      replyPreviews: [],
      ...(options.quoteId ? { quoteTarget: enabled ? quotePreview(selected) : null } : {}),
    })) });
    // Seed only the existing, account+backend+actor+conversation-scoped draft record.
    const backend = (await import('../../api/cloud-session')).configuredCloudBaseUrl();
    const key = 'cloud:v1:' + JSON.stringify([backend, fixtureAccount, 'actor-me', 'c1']);
    localStorage.setItem('chat-buddy:message-drafts', JSON.stringify({
      [key]: { content: 'Unsaved body', quotedMessageId: selected.id, savedAt: new Date().toISOString() },
    }));
    renderRoute(cloud);
    await screen.findByText(tail.content);
    expect(quoteDraft()).toHaveTextContent('Fresh original caption');
    expect(screen.getByRole('textbox')).toHaveValue('Unsaved body');
    expect.soft(cloud.getMessages).toHaveBeenCalledWith('c1', expect.objectContaining({ quoteId: selected.id, replyPreviews: true }));
    await user.click(screen.getByRole('button', { name: 'Earlier messages' }));
    await waitFor(() => expect(screen.queryByText(tail.content)).not.toBeInTheDocument());
    expect(quoteDraft()).toHaveTextContent(selected.content);
    expect(cloud.getMessages).toHaveBeenLastCalledWith('c1', expect.objectContaining({ window: 'older', anchor: 51, quoteId: selected.id }));
    await user.click(screen.getByRole('button', { name: 'Latest messages' }));
    await screen.findByText(tail.content);
    enabled = false;
    await user.click(screen.getByRole('button', { name: 'Refresh messages' }));
    await waitFor(() => expect(quoteDraft()).toHaveTextContent('Quoted message unavailable.'));
    expect(quoteDraft()).not.toHaveTextContent(selected.id);
    expect(quoteDraft()).not.toHaveTextContent('Fresh original caption');
    // Changing ownership does not recover the other user's quote or draft.
    act(() => {
      sessionStorage.setItem('cb.account_id', 'quote-owner-b');
      sessionStorage.setItem('cb.actor_id', 'actor-b');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-b' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    await screen.findByRole('textbox');
    expect(screen.queryByTestId('cloud-draft-quote')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(cloud.getMessages.mock.calls.at(-1)[1]).not.toHaveProperty('quoteId');
    act(() => {
      sessionStorage.setItem('cb.account_id', fixtureAccount);
      sessionStorage.setItem('cb.actor_id', 'actor-me');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-me' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    await screen.findByTestId('cloud-draft-quote');
    await user.click(screen.getByRole('button', { name: 'Remove quote' }));
    expect(screen.queryByTestId('cloud-draft-quote')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Unsaved body');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(1));
    expect(cloud.sendMessage.mock.calls[0][1]).not.toHaveProperty('replyToMessageId');
  });

  it('keeps restored pages read-only while showing opt-in cross-page previews, without a cross-page live jump or sending', async () => {
    const target = quoteRow(1, 'Earlier restored original');
    const reply = quoteRow(101, 'Restored reply', { replyToMessageId: target.id });
    const cloud = createMockCloud({ getMessages: vi.fn().mockResolvedValue({ items: [reply], replyPreviews: [quotePreview(target)] }) });
    renderRoute(cloud, '/chats/c1?restoredFrom=101');
    expect(await screen.findByText(reply.content)).toBeInTheDocument();
    expect(screen.getByTestId('cloud-message-timeline')).toHaveTextContent(target.content);
    expect(screen.queryByRole('button', { name: 'Quote message' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open quoted message' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(cloud.getMessages).toHaveBeenCalledWith('c1', expect.objectContaining({ cursor: 101, replyPreviews: true }));
    expect(cloud.sendMessage).not.toHaveBeenCalled();
  });

  it('keeps a legacy server usable, labels an unknown cross-page target instead of exposing its UUID, and supports visible same-page quotes', async () => {
    const user = userEvent.setup();
    const target = quoteRow(2, 'Legacy visible original');
    const reply = quoteRow(3, 'Legacy known reply', { replyToMessageId: target.id });
    const missing = quoteRow(1, 'Missing original');
    const unknown = quoteRow(4, 'Legacy unavailable reply', { replyToMessageId: missing.id });
    const cloud = createMockCloud({ getMessages: vi.fn().mockResolvedValue({ items: [target, reply, unknown] }) });
    renderRoute(cloud);
    expect(await screen.findByText(unknown.content)).toBeInTheDocument();
    const timeline = screen.getByTestId('cloud-message-timeline');
    expect(timeline).not.toHaveTextContent(missing.id);
    expect(timeline).toHaveTextContent('Quoted message unavailable.');
    expect(screen.getByRole('button', { name: 'Open quoted message' })).toHaveTextContent(target.content);
    await user.click(quoteButton(target.content));
    await user.type(screen.getByRole('textbox'), 'Reply on old server');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(1));
    expect(cloud.sendMessage.mock.calls[0][1]).toMatchObject({ replyToMessageId: target.id, content: 'Reply on old server' });
  });

  it('does not replace a newly selected quote with a late projection for the former selection or another owner', async () => {
    const user = userEvent.setup();
    const a = quoteRow(1, 'Owner A old quote'), b = quoteRow(2, 'Owner A new quote'), tail = quoteRow(150, 'Current tail');
    const ownerB = quoteRow(160, 'Owner B timeline');
    let finishOld, finishCrossOwner;
    const oldRead = new Promise(resolve => { finishOld = resolve; });
    const crossOwnerRead = new Promise(resolve => { finishCrossOwner = resolve; });
    const cloud = createMockCloud({ getMessages: vi.fn()
      .mockResolvedValueOnce({ items: [a, b], replyPreviews: [] })
      .mockImplementationOnce(() => oldRead)
      .mockResolvedValueOnce({ items: [tail], replyPreviews: [], quoteTarget: quotePreview(b) })
      .mockImplementationOnce(() => crossOwnerRead)
      .mockResolvedValueOnce({ items: [ownerB], replyPreviews: [] }) });
    renderRoute(cloud);
    await screen.findByText(a.content);
    await user.click(quoteButton(a.content));
    await user.type(screen.getByRole('textbox'), 'Owner A private draft');
    await user.click(screen.getByRole('button', { name: 'Refresh messages' }));
    expect(cloud.getMessages).toHaveBeenLastCalledWith('c1', expect.objectContaining({ quoteId: a.id }));
    await user.click(quoteButton(b.content));
    await act(async () => finishOld({ items: [tail], replyPreviews: [], quoteTarget: quotePreview(a) }));
    expect(quoteDraft()).toHaveTextContent('Quoted message unavailable.');
    expect(quoteDraft()).not.toHaveTextContent(a.content);
    expect(screen.getByRole('textbox')).toHaveValue('Owner A private draft');
    await user.click(screen.getByRole('button', { name: 'Refresh messages' }));
    await waitFor(() => expect(quoteDraft()).toHaveTextContent(b.content));
    expect(cloud.getMessages).toHaveBeenLastCalledWith('c1', expect.objectContaining({ quoteId: b.id }));
    await user.click(screen.getByRole('button', { name: 'Refresh messages' }));
    const signal = cloud.getMessages.mock.calls.at(-1)[1].signal;
    act(() => {
      sessionStorage.setItem('cb.account_id', 'new-owner-with-quote-pending');
      sessionStorage.setItem('cb.actor_id', 'actor-b');
      cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-b' });
      globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    });
    await screen.findByText(ownerB.content);
    expect(signal.aborted).toBe(true);
    await act(async () => finishCrossOwner({ items: [tail], replyPreviews: [], quoteTarget: quotePreview(b) }));
    expect(screen.queryByTestId('cloud-draft-quote')).not.toBeInTheDocument();
    expect(screen.queryByText(b.content)).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(cloud.sendMessage).not.toHaveBeenCalled();
  });

  it('never silently converts an invalid persisted quote into a plain send; the user can explicitly remove it', async () => {
    const user = userEvent.setup();
    const backend = (await import('../../api/cloud-session')).configuredCloudBaseUrl();
    const key = 'cloud:v1:' + JSON.stringify([backend, fixtureAccount, 'actor-me', 'c1']);
    localStorage.setItem('chat-buddy:message-drafts', JSON.stringify({
      [key]: { content: 'Body with old invalid reference', quotedMessageId: 'old-local-id', savedAt: new Date().toISOString() },
    }));
    const cloud = createMockCloud();
    renderRoute(cloud);
    const input = await screen.findByRole('textbox');
    expect(input).toHaveValue('Body with old invalid reference');
    expect(quoteDraft()).toHaveTextContent('Quoted message unavailable.');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await user.type(input, '{enter}');
    expect(cloud.sendMessage).not.toHaveBeenCalled();
    expect(cloud.getMessages.mock.calls[0][1]).not.toHaveProperty('quoteId');
    await user.click(screen.getByRole('button', { name: 'Remove quote' }));
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(cloud.sendMessage).toHaveBeenCalledTimes(1));
    expect(cloud.sendMessage.mock.calls[0][1]).not.toHaveProperty('replyToMessageId');
  });

  it('does not turn a malformed restored link into a writable live conversation', async () => {
    for (const cursor of ['', 'NaN', '-1', '1e3', '2147483648', '1&restoredFrom=2']) {
      const cloud = createMockCloud();
      const view = renderRoute(cloud, '/chats/c1?restoredFrom=' + cursor);
      await act(async () => {});
      expect.soft(screen.queryByRole('alert')).toHaveTextContent('Invalid restored message link.');
      expect.soft(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect.soft(cloud.getMessages).not.toHaveBeenCalled();
      expect.soft(cloud.sendMessage).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it('uses a visible lookahead instead of a phantom next page when exactly one hundred restored rows remain', async () => {
    const all = Array.from({ length: 100 }, (_, i) => quoteRow(i, 'Restored exact row ' + i));
    const cloud = createMockCloud({ getMessages: vi.fn(async (_id, { cursor, limit }) => ({
      items: all.filter(row => row.sequence >= cursor).slice(0, limit), replyPreviews: [],
    })) });
    renderRoute(cloud, '/chats/c1?restoredFrom=0');
    expect(await screen.findByText('Restored exact row 0')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Restored messages (read-only)' })).toBeInTheDocument();
    expect(screen.getAllByTestId('cloud-message-bubble')).toHaveLength(100);
    expect(screen.queryByRole('link', { name: 'Next page' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(cloud.getMessages).toHaveBeenCalledWith('c1', expect.objectContaining({ cursor: 0, limit: 101 }));
  });

  it('walks sparse restored pages with one authorized lookahead and never renders its quote projection', async () => {
    const user = userEvent.setup();
    const all = Array.from({ length: 101 }, (_, i) => quoteRow(2 * i + 1, 'Sparse restored row ' + i));
    const sentinelTarget = quoteRow(0, 'Only referenced by the lookahead');
    all[100].replyToMessageId = sentinelTarget.id;
    const cloud = createMockCloud({ getMessages: vi.fn(async (_id, { cursor, limit }) => {
      const items = all.filter(row => row.sequence >= cursor).slice(0, limit);
      return { items, replyPreviews: items.includes(all[100]) ? [quotePreview(sentinelTarget)] : [] };
    }) });
    renderRoute(cloud, '/chats/c1?restoredFrom=1');
    expect(await screen.findByText(all[0].content)).toBeInTheDocument();
    expect(screen.getAllByTestId('cloud-message-bubble')).toHaveLength(100);
    expect(screen.queryByText(all[100].content)).not.toBeInTheDocument();
    expect(screen.getByTestId('cloud-message-timeline')).not.toHaveTextContent(sentinelTarget.content);
    expect(cloud.getMessages.mock.calls[0][1]).toMatchObject({ cursor: 1, limit: 101 });
    await user.click(screen.getByRole('link', { name: 'Next page' }));
    expect(await screen.findByText(all[100].content)).toBeInTheDocument();
    expect(screen.getAllByTestId('cloud-message-bubble')).toHaveLength(1);
    expect(screen.getByTestId('cloud-message-timeline')).toHaveTextContent(sentinelTarget.content);
    expect(cloud.getMessages.mock.calls.at(-1)[1]).toMatchObject({ cursor: 200, limit: 101 });
    expect(screen.queryByRole('link', { name: 'Next page' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(cloud.sendMessage).not.toHaveBeenCalled();
  });
});
