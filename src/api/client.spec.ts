import { describe, expect, it, vi } from 'vitest';
import { CloudClient } from './client.js';

const CONVERSATION_ID = '00000000-0000-4000-8000-000000000001';
const MESSAGE_ID = '00000000-0000-4000-8000-000000000002';

function messageEnvelope() {
  return {
    items: [
      {
        id: MESSAGE_ID,
        conversationId: CONVERSATION_ID,
        senderActorId: '00000000-0000-4000-8000-000000000003',
        sequence: 1,
        clientIdempotencyKey: 'client-key-1',
        kind: 'text',
        content: 'hello',
        structuredPayload: null,
        replyToMessageId: null,
        burstId: null,
        status: 'accepted',
        createdAt: '2026-09-25T06:00:00.000Z',
        editedAt: null,
        deletedAt: null,
      },
    ],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('CloudClient conversation and media methods', () => {
  it('uses caller-owned sync cursors and preserves the server pagination flag', async () => {
    const page = { cursor: 'page-2', upserts: [], tombstones: [], serverTime: '2026-09-25T06:00:00.000Z', hasMore: true };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(page))
      .mockResolvedValueOnce(jsonResponse({ ...page, cursor: 'page-3', hasMore: false }));
    const client = new CloudClient({ baseUrl: 'https://cloud.example', getAccessToken: () => 'token', fetchImpl });
    const first = await client.deltaSync(null);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://cloud.example/v1/sync');
    expect(first).toEqual(page);
    const second = await client.deltaSync(first.cursor);
    expect(fetchImpl.mock.calls[1]?.[0]).toBe('https://cloud.example/v1/sync?cursor=page-2');
    expect(second.hasMore).toBe(false);
  });

  it('passes versioned publication cursors through the unchanged opaque sync contract', async () => {
    const opaque = 'eyJldmVudElkIjoiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIiwib2NjdXJyZWRBdCI6IjIwMjYtMDktMjVUMDY6MDA6MDAuMDAwMDAxWiIsInZlcnNpb24iOjIsInB1YmxpY2F0aW9uIjoiQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBIn0';
    const page = { cursor: opaque, upserts: [], tombstones: [], serverTime: '2026-09-25T06:00:00.000Z', hasMore: false };
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(page)).mockResolvedValueOnce(jsonResponse(page));
    const client = new CloudClient({ baseUrl: 'https://cloud.example', getAccessToken: () => 'token', fetchImpl });
    const first = await client.deltaSync(null);
    expect(first.cursor).toBe(opaque);
    expect(await client.deltaSync(first.cursor)).toEqual(page);
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(`https://cloud.example/v1/sync?cursor=${encodeURIComponent(opaque)}`);
  });

  it('loads and sends conversation messages through the authenticated API', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(messageEnvelope()))
      .mockResolvedValueOnce(jsonResponse({ id: MESSAGE_ID, sequence: 1 }));
    const client = new CloudClient({
      baseUrl: 'https://cloud.example/',
      getAccessToken: () => 'access-token',
      fetchImpl,
    });

    const messages = await client.getMessages(CONVERSATION_ID, { limit: 100 });
    const sent = await client.sendMessage(CONVERSATION_ID, {
      clientIdempotencyKey: 'client-key-1',
      kind: 'text',
      content: 'hello',
    });

    expect(messages.items[0]?.content).toBe('hello');
    expect(sent).toEqual({ id: MESSAGE_ID, sequence: 1 });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      `https://cloud.example/v1/conversations/${CONVERSATION_ID}/messages?limit=100`,
    );
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      'Bearer access-token',
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({
      clientIdempotencyKey: 'client-key-1',
      kind: 'text',
      content: 'hello',
    });
  });

  it('preserves opt-in message-window metadata and abort signal without changing the legacy request', async () => {
    const envelope = { ...messageEnvelope(), page: {
      window: 'through', anchor: 5, hasOlder: false, hasNewer: true,
    } };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(envelope))
      .mockResolvedValueOnce(jsonResponse(messageEnvelope()));
    const client = new CloudClient({ baseUrl: 'https://cloud.example', getAccessToken: () => 'token', fetchImpl });
    const controller = new AbortController();
    const result = await client.getMessages(CONVERSATION_ID, { limit: 100, window: 'through', anchor: 5, signal: controller.signal });
    expect(result).toEqual(envelope);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`https://cloud.example/v1/conversations/${CONVERSATION_ID}/messages?limit=100&window=through&anchor=5`);
    expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    // Older deployments omit page entirely; the client must not invent it.
    expect(await client.getMessages(CONVERSATION_ID, { limit: 100, window: 'latest' })).toEqual(messageEnvelope());
  });

  it('opts in to bounded quote projections and preserves the immutable reply ID on POST', async () => {
    const target = { id: '00000000-0000-4000-8000-000000000004', sequence: 0, kind: 'text', preview: 'Earlier text' };
    const legacy = messageEnvelope();
    const upgraded = { ...legacy, items: [{ ...legacy.items[0]!, replyToMessageId: target.id }],
      replyPreviews: [target], quoteTarget: target };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(upgraded))
      .mockResolvedValueOnce(jsonResponse({ id: MESSAGE_ID, sequence: 1 }))
      .mockResolvedValueOnce(jsonResponse({ ...upgraded, replyPreviews: [{ ...target, kind: 'image', preview: 'unexpected payload' }] }));
    const client = new CloudClient({ baseUrl: 'https://cloud.example', getAccessToken: () => 'token', fetchImpl });
    const projection = await client.getMessages(CONVERSATION_ID, { window: 'latest', replyPreviews: true, quoteId: target.id });
    expect(projection).toEqual(upgraded);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      `https://cloud.example/v1/conversations/${CONVERSATION_ID}/messages?window=latest&replyPreviews=1&quoteId=${target.id}`);
    await client.sendMessage(CONVERSATION_ID, { clientIdempotencyKey: 'quote-key', kind: 'text', content: 'hello', replyToMessageId: target.id });
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({
      clientIdempotencyKey: 'quote-key', kind: 'text', content: 'hello', replyToMessageId: target.id,
    });
    await expect(client.getMessages(CONVERSATION_ID, { replyPreviews: true })).rejects.toThrow();
  });

  it('calls the server-owned image and TTS capability endpoints', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ images: ['data:image/png;base64,abc'], model: 'image-01' }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          audioBase64: 'QUJD',
          format: 'mp3',
          model: 'speech-2.8-hd',
          durationMs: 900,
        }),
      );
    const client = new CloudClient({
      baseUrl: 'https://cloud.example',
      getAccessToken: () => 'access-token',
      fetchImpl,
    });

    await expect(
      client.generateImage({ prompt: 'a cat', aspectRatio: '4:3' }),
    ).resolves.toEqual({ images: ['data:image/png;base64,abc'], model: 'image-01' });
    const speechSignal = new AbortController().signal;
    await expect(client.synthesizeSpeech({ text: '你好' }, { signal: speechSignal })).resolves.toEqual({
      audioBase64: 'QUJD',
      format: 'mp3',
      model: 'speech-2.8-hd',
      durationMs: 900,
    });

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://cloud.example/v1/capabilities/media/image',
      'https://cloud.example/v1/capabilities/media/tts',
    ]);
    expect(fetchImpl).toHaveBeenLastCalledWith('https://cloud.example/v1/capabilities/media/tts',
      expect.objectContaining({ signal: speechSignal, body: JSON.stringify({ text: '你好' }) }));
  });
});
