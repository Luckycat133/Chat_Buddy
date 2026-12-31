import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyReply } from 'fastify';
import { registerAiRoutes } from './ai.js';
import type { Database } from '../../db/index.js';

vi.mock('../auth/middleware.js', () => ({
  requireAuth: async (request: { requestContext?: Record<string, unknown> }) => {
    request.requestContext = {
      ...(request.requestContext ?? {}),
      accountId: '00000000-0000-4000-8000-000000000001',
      actorId: '00000000-0000-4000-8000-000000000002',
    };
  },
}));

const SECRET_KEY = 'fixture_gateway_key_12345';

vi.mock('../config.js', () => ({
  serverEnv: () => ({
    MODEL_GATEWAY_URL: 'https://gateway.example.test/v1',
    MODEL_GATEWAY_KEY: SECRET_KEY,
    MODEL_GATEWAY_MODEL: 'openrouter/auto',
    PUBLIC_WEB_URL: 'http://localhost:5173',
  }),
}));

describe('AI completion proxy', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function buildApp() {
    const app = Fastify();
    app.decorate('db', {} as Database);
    registerAiRoutes(app);
    return app;
  }

  it('rejects oversized message content with 422', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/ai/complete',
      payload: {
        messages: [{ role: 'user', content: 'x'.repeat(200_001) }],
      },
    });
    expect(res.statusCode).toBe(422);
    await app.close();
  });

  it('bounds upstream response body reading to 4 MiB on 200', async () => {
    const chunkSize = 1024 * 1024;
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads <= 6) {
          controller.enqueue(new Uint8Array(chunkSize).fill(65));
        } else {
          controller.close();
        }
      },
    });

    globalThis.fetch = vi.fn(async () => {
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/ai/complete',
      payload: {
        messages: [{ role: 'user', content: 'hello' }],
      },
    });
    expect(res.statusCode).toBe(502);
    expect(reads).toBeLessThanOrEqual(6);
    await app.close();
  });

  it('scrubs MODEL_GATEWAY_KEY from non-2xx upstream error payloads', async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          error: { message: `Invalid key ${SECRET_KEY} for upstream` },
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        },
      );
    }) as unknown as typeof fetch;

    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/ai/complete',
      payload: {
        messages: [{ role: 'user', content: 'hello' }],
      },
    });
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain(SECRET_KEY);
    expect(res.body).toContain('[REDACTED]');
    await app.close();
  });

  it('keeps a faulty successful provider payload from echoing the server credential', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: `Echo ${SECRET_KEY}` } }],
    }), { status: 200 })) as typeof fetch;
    const app = buildApp();
    try {
      const result = await app.inject({
        method: 'POST', url: '/v1/ai/complete', payload: { messages: [{ role: 'user', content: 'fixture' }] },
      });
      expect(result.statusCode).toBe(200);
      expect(result.body).not.toContain(SECRET_KEY);
      expect(result.json().choices[0].message.content).toContain('[REDACTED]');
    } finally { await app.close(); }
  });

  it('aborts the actual upstream request when the downstream client closes before model headers', async () => {
    let downstream!: FastifyReply;
    let resolveUpstream!: (response: Response) => void;
    let sawRequest!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>(resolve => { sawRequest = resolve; });
    const upstream = new Promise<Response>(resolve => { resolveUpstream = resolve; });
    globalThis.fetch = vi.fn(async (_url, options) => {
      sawRequest(options!.signal!);
      return upstream;
    }) as typeof fetch;
    const app = buildApp();
    app.addHook('onRequest', async (_request, reply) => { downstream = reply; });
    const pending = app.inject({ method: 'POST', url: '/v1/ai/complete', payload: { messages: [{ role: 'user', content: 'fixture' }] } }).catch(() => undefined);
    const signal = await started;
    let lateBodyCancelled = false;
    try {
      // Light-my-request supplies the real Fastify reply lifecycle without
      // opening a live provider connection.
      downstream.raw.emit('close');
      expect(signal.aborted).toBe(true);
    } finally {
      let lateController!: ReadableStreamDefaultController;
      resolveUpstream(new Response(new ReadableStream({
        start(controller) { lateController = controller; },
        cancel() { lateBodyCancelled = true; },
      }), { status: 200 }));
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!lateBodyCancelled) lateController.close();
      await pending.catch(() => undefined);
      await app.close();
      if (signal.aborted) expect(lateBodyCancelled).toBe(true);
    }
  });

  it('cancels a stalled upstream body after the downstream reply closes', async () => {
    let downstream!: FastifyReply;
    let upstreamSignal!: AbortSignal;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let bodyStarted!: () => void;
    const reading = new Promise<void>(resolve => { bodyStarted = resolve; });
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { streamController = controller; },
      pull() { bodyStarted(); return new Promise<void>(() => {}); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }); // pull only when the actual reader asks
    globalThis.fetch = vi.fn(async (_url, options) => {
      upstreamSignal = options!.signal!;
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const app = buildApp();
    app.addHook('onRequest', async (_request, reply) => { downstream = reply; });
    const pending = app.inject({ method: 'POST', url: '/v1/ai/complete', payload: { messages: [{ role: 'user', content: 'fixture' }] } }).catch(() => undefined);
    await reading;
    // Wait for Fastify to capture the response and enter the body-read path.
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      downstream.raw.emit('close');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(upstreamSignal.aborted).toBe(true);
      expect(cancelled).toBe(true);
    } finally {
      if (!cancelled) streamController.close();
      await pending.catch(() => undefined);
      await app.close();
    }
  });

  it('preserves multi-byte UTF-8 characters split across upstream stream chunks', async () => {
    const payloadJson = JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '你好世界🌸星野米拉' } }],
    });
    const fullBytes = Buffer.from(payloadJson, 'utf8');
    // Split right inside a 3-byte/4-byte UTF-8 sequence
    const splitIndex = payloadJson.indexOf('你') + 1;
    const part1 = fullBytes.subarray(0, splitIndex);
    const part2 = fullBytes.subarray(splitIndex);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part1);
        controller.enqueue(part2);
        controller.close();
      },
    });

    globalThis.fetch = vi.fn(async () => {
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/ai/complete',
      payload: {
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().choices[0].message.content).toBe('你好世界🌸星野米拉');
    await app.close();
  });
});
