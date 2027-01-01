/**
 * useCloudMessages — cloud timeline wiring for /chats/:conversationId.
 * Covers: loading messages, sending messages with optimistic updates,
 * truthful send failures (role=alert + retry), and composer staying usable.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCloudMessages } from './useCloudMessages';

const cloudMocks = vi.hoisted(() => ({
  getCloud: vi.fn(),
  loadTokens: vi.fn(() => ({ actorId: 'actor-me' })),
}));

vi.mock('../../../api/cloud-adapter', () => ({
  getCloud: cloudMocks.getCloud,
  loadTokens: cloudMocks.loadTokens,
}));

let fixtureNumber = 0;
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, bad) => { resolve = ok; reject = bad; });
  return { promise, resolve, reject };
}
function row(key, id, sequence, content, senderActorId = 'actor-me', conversationId = 'c1') {
  return {
    id, conversationId, senderActorId, sequence, clientIdempotencyKey: key, kind: 'text',
    content, structuredPayload: null, replyToMessageId: null, burstId: null, status: 'accepted',
    createdAt: '2026-12-31T00:00:00Z', editedAt: null, deletedAt: null,
  };
}

function createMockCloud(overrides = {}) {
  return {
    getMessages: vi.fn().mockResolvedValue({ items: [] }),
    listActors: vi.fn().mockResolvedValue([]),
    sendMessage: vi.fn().mockResolvedValue({ id: 'msg-1', sequence: 1 }),
    ...overrides,
  };
}

describe('useCloudMessages', () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem('cb.account_id', 'account-fixture-' + ++fixtureNumber);
    sessionStorage.setItem('cb.actor_id', 'actor-me');
    sessionStorage.setItem('cb.access_token', 'synthetic-access');
    sessionStorage.setItem('cb.refresh_token', 'synthetic-refresh');
    cloudMocks.getCloud.mockReset();
    cloudMocks.loadTokens.mockReturnValue({ actorId: 'actor-me' });
  });

  it('test_when_loading_messages_should_expose_ready_state_with_server_items', async () => {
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
            content: 'hello',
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
    cloudMocks.getCloud.mockReturnValue(cloud);

    const { result } = renderHook(() => useCloudMessages('c1'));

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].content).toBe('hello');
    expect(result.current.actorMap.get('actor-1').publicName).toBe('Mira');
    expect(cloud.getMessages).toHaveBeenCalledWith('c1', expect.objectContaining({ limit: 100, window: 'latest', signal: expect.any(AbortSignal) }));
  });

  it('test_when_fetch_fails_should_surface_truthful_error_without_fake_data', async () => {
    const cloud = createMockCloud({
      getMessages: vi.fn().mockRejectedValue(new Error('Gateway timeout')),
    });
    cloudMocks.getCloud.mockReturnValue(cloud);

    const { result } = renderHook(() => useCloudMessages('c1'));

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.error).toBe('Gateway timeout');
    expect(result.current.messages).toEqual([]);
  });

  it('test_when_sending_message_should_add_optimistic_pending_message_then_replace_with_server_id', async () => {
    const cloud = createMockCloud({
      sendMessage: vi.fn().mockResolvedValue({ id: 'msg-server', sequence: 2 }),
    });
    cloudMocks.getCloud.mockReturnValue(cloud);

    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    // act() flushes the synchronous optimistic insert before we assert it.
    let sendPromise;
    act(() => {
      sendPromise = result.current.sendMessage('hi cloud');
    });
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].status).toBe('pending');

    await act(async () => {
      await sendPromise;
    });
    await waitFor(() => expect(result.current.messages[0].status).toBe('accepted'));
    expect(result.current.messages[0].id).toBe('msg-server');
    expect(result.current.messages[0].sequence).toBe(2);
    expect(result.current.sendStatus).toBe('idle');
  });

  it('test_when_send_fails_should_mark_message_failed_and_surface_error', async () => {
    const cloud = createMockCloud({
      sendMessage: vi.fn().mockRejectedValue(new Error('Network error')),
    });
    cloudMocks.getCloud.mockReturnValue(cloud);

    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    let sendResult;
    await act(async () => {
      sendResult = await result.current.sendMessage('oops');
    });
    expect(sendResult.success).toBe(false);
    expect(sendResult.error).toBe('Network error');
    expect(result.current.messages[0].status).toBe('failed');
    expect(result.current.sendError).toBe('Network error');
    expect(result.current.sendStatus).toBe('error');
  });

  it('test_when_another_send_is_in_progress_should_keep_composer_enabled', async () => {
    // DEMO_EXPERIENCE.md §7.1: the client sends individual messages
    // immediately — an in-flight send never locks out the next one.
    let resolveFirst;
    const cloud = createMockCloud({
      sendMessage: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValue({ id: 'msg-2', sequence: 2 }),
    });
    cloudMocks.getCloud.mockReturnValue(cloud);

    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    let firstPromise;
    act(() => {
      firstPromise = result.current.sendMessage('first');
    });
    await waitFor(() => expect(result.current.sendStatus).toBe('sending'));

    // Composer is never disabled: the second send goes out while the
    // first is still in flight.
    let secondResult;
    await act(async () => {
      secondResult = await result.current.sendMessage('second');
    });
    expect(secondResult.success).toBe(true);
    expect(cloud.sendMessage).toHaveBeenCalledTimes(2);
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[0].status).toBe('pending');
    expect(result.current.messages[1].status).toBe('accepted');

    // The first send still resolves and replaces its optimistic entry.
    await act(async () => {
      resolveFirst({ id: 'msg-1', sequence: 1 });
      await firstPromise;
    });
    expect(result.current.messages[0].status).toBe('accepted');
    expect(result.current.messages[0].id).toBe('msg-1');
  });

  it('keeps the other send pending and orders accepted messages by authoritative sequence, even when receipts reverse', async () => {
    const first = deferred(), second = deferred();
    const cloud = createMockCloud({ sendMessage: vi.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let a, b;
    act(() => { a = result.current.sendMessage('first'); b = result.current.sendMessage('second'); });
    await act(async () => { second.resolve({ id: 'second', sequence: 4 }); await b; });
    expect.soft(result.current.sendStatus).toBe('sending');
    await act(async () => { first.resolve({ id: 'first', sequence: 5 }); await a; });
    expect(result.current.messages.map(m => [m.id, m.sequence])).toEqual([['second', 4], ['first', 5]]);
    expect(result.current.sendStatus).toBe('idle');
  });

  it('keeps a pending operation during a reload and does not erase a receipt with an older snapshot', async () => {
    const post = deferred(), page = deferred();
    const cloud = createMockCloud({
      sendMessage: vi.fn(() => post.promise),
      getMessages: vi.fn().mockResolvedValueOnce({ items: [] }).mockImplementationOnce(() => page.promise),
    });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let send;
    act(() => { send = result.current.sendMessage('in flight'); result.current.refetch(); });
    await waitFor(() => expect(cloud.getMessages).toHaveBeenCalledTimes(2));
    await act(async () => { post.resolve({ id: 'accepted', sequence: 9 }); await send; });
    await act(async () => page.resolve({ items: [] }));
    expect(result.current.messages).toEqual([expect.objectContaining({ id: 'accepted', status: 'accepted', content: 'in flight' })]);
  });

  it('uses exact authoritative server proof instead of converting a committed row back into failure on a late lost receipt', async () => {
    const post = deferred();
    const cloud = createMockCloud({ sendMessage: vi.fn(() => post.promise) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let send;
    act(() => { send = result.current.sendMessage('committed'); });
    const key = cloud.sendMessage.mock.calls[0][1].clientIdempotencyKey;
    const committed = row(key, 'server-id', 3, 'committed');
    cloud.getMessages.mockResolvedValueOnce({ items: [committed] });
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.messages[0]?.id).toBe('server-id'));
    await act(async () => { post.reject(new Error('receipt lost')); expect.soft(await send).toEqual({ success: true }); });
    expect(result.current.messages).toEqual([committed]);
    expect(result.current.sendError).toBeNull();
    expect(result.current.sendStatus).toBe('idle');
  });

  it('never merges another sender with a reused key and does not overwrite the authoritative row', async () => {
    const post = deferred();
    const cloud = createMockCloud({ sendMessage: vi.fn(() => post.promise) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let send;
    act(() => { send = result.current.sendMessage('mine'); });
    const key = cloud.sendMessage.mock.calls[0][1].clientIdempotencyKey;
    const other = row(key, 'other-id', 1, 'other sender', 'actor-other');
    cloud.getMessages.mockResolvedValueOnce({ items: [other] });
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.messages.some(m => m.id === 'other-id')).toBe(true));
    await act(async () => { post.reject(new Error('conflict')); await send; });
    expect(result.current.messages.find(m => m.id === 'other-id')).toEqual(other);
    expect(result.current.messages.some(m => m.senderActorId === 'actor-me' && ['failed', 'conflicted'].includes(m.status))).toBe(true);
  });

  it('does not apply an old conversation rejection or dispatch a captured stale send into a newer view', async () => {
    const post = deferred();
    const cloud = createMockCloud({ sendMessage: vi.fn(() => post.promise) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const view = renderHook(({ id }) => useCloudMessages(id), { initialProps: { id: 'c1' } });
    await waitFor(() => expect(view.result.current.status).toBe('ready'));
    const staleSend = view.result.current.sendMessage;
    let first;
    act(() => { first = staleSend('old'); });
    view.rerender({ id: 'c2' });
    await waitFor(() => expect(cloud.getMessages).toHaveBeenLastCalledWith('c2', expect.objectContaining({ limit: 100, window: 'latest', signal: expect.any(AbortSignal) })));
    await act(async () => { post.reject(new Error('old failure')); await first; });
    expect.soft(view.result.current.sendError).toBeNull();
    expect.soft(view.result.current.sendStatus).toBe('idle');
    await act(async () => {
      // The previous promise is already settled, so a bad implementation
      // cannot make this regression hang.
      expect((await staleSend('do not dispatch')).success).toBe(false);
    });
    expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not permit sends from a read-only restored page', async () => {
    const cloud = createMockCloud();
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1', 15));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => { expect((await result.current.sendMessage('read-only')).success).toBe(false); });
    expect(cloud.sendMessage).not.toHaveBeenCalled();
    expect(result.current.messages).toEqual([]);
  });


  it('does not resurrect an acknowledged row after a newer authoritative page removes it', async () => {
    const cloud = createMockCloud({ sendMessage: vi.fn().mockResolvedValue({ id: 'accepted', sequence: 3 }) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => { await result.current.sendMessage('now removed'); });
    expect(result.current.messages).toHaveLength(1);
    cloud.getMessages.mockResolvedValueOnce({ items: [] });
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.messages).toEqual([]);
  });

  it('does not replace an existing server sequence or acknowledge mismatched history as successful', async () => {
    const post = deferred(), page = deferred();
    const cloud = createMockCloud({
      sendMessage: vi.fn(() => post.promise),
      getMessages: vi.fn().mockResolvedValueOnce({ items: [] }).mockImplementationOnce(() => page.promise),
    });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let send;
    act(() => { send = result.current.sendMessage('local'); result.current.refetch(); });
    await waitFor(() => expect(cloud.getMessages).toHaveBeenCalledTimes(2));
    await act(async () => { post.resolve({ id: 'local-id', sequence: 10 }); await send; });
    const authority = row('different-key', 'server-id', 10, 'server content', 'actor-other');
    await act(async () => page.resolve({ items: [authority] }));
    expect(result.current.messages).toEqual([authority]);
  });

  it('coalesces repeated explicit retry clicks with exactly the original request and preserves other failed rows', async () => {
    const retry = deferred();
    const cloud = createMockCloud({
      sendMessage: vi.fn().mockRejectedValueOnce(Error('first failure'))
        .mockRejectedValueOnce(Error('second failure')).mockImplementationOnce(() => retry.promise),
    });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => { await result.current.sendMessage('one'); await result.current.sendMessage('two'); });
    const original = cloud.sendMessage.mock.calls[0][1];
    let a, b;
    act(() => { a = result.current.retryMessage(original.clientIdempotencyKey); b = result.current.retryMessage(original.clientIdempotencyKey); });
    expect(cloud.sendMessage).toHaveBeenCalledTimes(3);
    expect(cloud.sendMessage.mock.calls[2][1]).toEqual(original);
    await act(async () => { retry.resolve({ id: 'one-accepted', sequence: 2 }); await Promise.all([a, b]); });
    expect(result.current.messages.map(m => [m.content, m.status])).toEqual([['one', 'accepted'], ['two', 'failed']]);
    expect(result.current.sendStatus).toBe('error');
    expect(result.current.sendError).toBe('second failure');
  });

  it('hides both old authoritative and local rows when a refresh loses access, with no retry dispatch', async () => {
    const cloud = createMockCloud({
      getMessages: vi.fn().mockResolvedValueOnce({ items: [row('old-key', 'old', 1, 'old visible', 'actor-other')] })
        .mockRejectedValueOnce(Object.assign(Error('Conversation unavailable'), { status: 403 })),
      sendMessage: vi.fn().mockRejectedValueOnce(Error('lost receipt')),
    });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => { await result.current.sendMessage('own pending retry'); });
    const key = cloud.sendMessage.mock.calls[0][1].clientIdempotencyKey;
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.messages).toEqual([]);
    await act(async () => { expect((await result.current.retryMessage(key)).success).toBe(false); });
    expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not retry an immutable rejected or conflicting operation', async () => {
    const cloud = createMockCloud({ sendMessage: vi.fn().mockRejectedValue(Object.assign(Error('invalid content'), { status: 422 })) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => { await result.current.sendMessage('invalid'); });
    const key = cloud.sendMessage.mock.calls[0][1].clientIdempotencyKey;
    expect(result.current.messages[0]).toMatchObject({ status: 'rejected', canRetry: false });
    await act(async () => { expect((await result.current.retryMessage(key)).success).toBe(false); });
    expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
  });


  it('retries a malformed receipt with the same immutable body instead of claiming success', async () => {
    const cloud = createMockCloud({ sendMessage: vi.fn().mockResolvedValueOnce({ id: '', sequence: -1 })
      .mockResolvedValueOnce({ id: 'confirmed', sequence: 7 }) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => { expect((await result.current.sendMessage('verify receipt')).success).toBe(false); });
    const original = cloud.sendMessage.mock.calls[0][1];
    expect(Object.isFrozen(original)).toBe(true);
    await act(async () => { expect((await result.current.retryMessage(original.clientIdempotencyKey)).success).toBe(true); });
    expect(cloud.sendMessage.mock.calls[1][1]).toEqual(original);
    expect(result.current.messages).toEqual([expect.objectContaining({ id: 'confirmed', sequence: 7, status: 'accepted' })]);
  });

  it('does not acknowledge an authoritative rejected row as successful or replay it as a new operation', async () => {
    const post = deferred();
    const cloud = createMockCloud({ sendMessage: vi.fn(() => post.promise) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const { result } = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let pending;
    act(() => { pending = result.current.sendMessage('not accepted'); });
    const key = cloud.sendMessage.mock.calls[0][1].clientIdempotencyKey;
    const rejected = { ...row(key, 'server-failed', 3, 'not accepted'), status: 'failed' };
    cloud.getMessages.mockResolvedValueOnce({ items: [rejected] });
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    await act(async () => { expect((await pending).success).toBe(false); });
    post.reject(Error('late failure'));
    await act(async () => { expect((await result.current.retryMessage(key)).success).toBe(false); });
    expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
    expect(result.current.messages).toEqual([rejected]);
  });

  it('keeps unresolved live operations out of the read-only restored view even when they share the same scope', async () => {
    const cloud = createMockCloud({ sendMessage: vi.fn().mockRejectedValue(Error('pending retry')) });
    cloudMocks.getCloud.mockReturnValue(cloud);
    const live = renderHook(() => useCloudMessages('c1'));
    await waitFor(() => expect(live.result.current.status).toBe('ready'));
    await act(async () => { await live.result.current.sendMessage('local only'); });
    expect(live.result.current.messages).toHaveLength(1);
    const restored = renderHook(() => useCloudMessages('c1', 15));
    await waitFor(() => expect(restored.result.current.status).toBe('ready'));
    expect(restored.result.current.messages).toEqual([]);
    expect(restored.result.current.sendStatus).toBe('idle');
    expect(restored.result.current.sendError).toBeNull();
  });

});
