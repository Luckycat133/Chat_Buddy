import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import APIClient from './APIClient.js';

describe('APIClient', () => {
  let fetchMock;
  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds the actual request and returns the untouched response', async () => {
    const response = new Response('raw upstream error', { status: 401 });
    fetchMock.mockResolvedValue(response);
    const client = new APIClient({ baseURL: 'https://example.test/v1/chat/completions/' });
    client.setAuthToken('test-token');
    expect(await client.post('/chat/completions', { stream: true })).toBe(response);
    expect(fetchMock).toHaveBeenCalledWith('https://example.test/v1/chat/completions', expect.objectContaining({
      method: 'POST', body: '{"stream":true}', headers: {
        'Content-Type': 'application/json', Authorization: 'Bearer test-token',
      },
    }));
    expect(await response.text()).toBe('raw upstream error');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start a request with an already cancelled signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(new APIClient().get('/chat', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([429, 503, 'network'])('cancels the %s retry wait without issuing another request', async status => {
    if (status === 'network') fetchMock.mockRejectedValue(new TypeError('offline'));
    else fetchMock.mockResolvedValue(new Response('retry', { status }));
    const controller = new AbortController();
    const request = new APIClient({ maxRetries: 2 }).get('/chat', { signal: controller.signal });
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the per-request retry budget and discards only intermediate bodies', async () => {
    const retryBody = new Response('busy', { status: 429 });
    const cancel = vi.spyOn(retryBody.body, 'cancel');
    const final = new Response('ok');
    fetchMock.mockResolvedValueOnce(retryBody).mockResolvedValueOnce(final);
    const request = new APIClient().get('/chat', { retries: 1 });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await request).toBe(final);
    expect(cancel).toHaveBeenCalledOnce();
    expect(final.bodyUsed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries even when discarding an intermediate body fails', async () => {
    const body = new ReadableStream({ start(controller) { controller.error(new Error('broken body')); } });
    const final = new Response('ok');
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 503 })).mockResolvedValueOnce(final);
    const request = new APIClient({ maxRetries: 1 }).get('/chat');
    await vi.runAllTimersAsync();
    expect(await request).toBe(final);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns the final server error after exhausting retries', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response('busy', { status: 503 })));
    const request = new APIClient({ maxRetries: 2 }).get('/chat');
    await vi.runAllTimersAsync();
    expect((await request).status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry a timed out request', async () => {
    fetchMock.mockImplementation((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const request = new APIClient({ timeout: 50, maxRetries: 2 }).get('/chat');
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves custom external cancellation reasons without retrying', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const reason = new Error('cancelled by caller');
    const request = new APIClient({ maxRetries: 2 }).get('/chat', { signal: controller.signal });
    const rejected = expect(request).rejects.toBe(reason);
    controller.abort(reason);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
