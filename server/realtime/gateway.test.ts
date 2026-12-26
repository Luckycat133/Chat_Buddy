import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import { createTestDatabase, closeTestDatabase, type TestDatabase } from '../test/pglite.js';
import { seedSocialGraph } from '../test/fixtures.js';
import {
  actors,
  conversationMembers,
  conversations,
  moments,
} from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { attachRequestContext } from '../observability/request-context.js';
import {
  broadcastEvent,
  MAX_CHANNELS_PER_CLIENT,
  registerRealtimeGateway,
} from './gateway.js';
import { buildServer } from '../index.js';

function waitForMessage(ws: WebSocket, timeoutMs = 1500): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('timed out waiting for ws message'));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      clearTimeout(timer);
      resolve(JSON.parse(raw.toString()) as Record<string, unknown>);
    };
    ws.once('message', onMsg);
  });
}

function expectNoMessage(ws: WebSocket, waitMs = 200): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      resolve();
    }, waitMs);
    const onMsg = (raw: WebSocket.RawData) => {
      clearTimeout(timer);
      reject(new Error(`unexpected ws message: ${raw.toString()}`));
    };
    ws.once('message', onMsg);
  });
}

function openWs(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

describe('realtime gateway authorization & server security', () => {
  let pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'];
  let db: TestDatabase;
  let app: FastifyInstance;
  let baseUrl: string;
  let seeded: Awaited<ReturnType<typeof seedSocialGraph>>;
  let foreignGraph: Awaited<ReturnType<typeof seedSocialGraph>>;
  let otherActorId: string;
  let pendingActorId: string;
  let activeConvId: string;
  let pendingConvId: string;
  let hiddenAiConvId: string;
  let restrictedMomentId: string;
  let publicMomentId: string;

  beforeAll(async () => {
    const created = await createTestDatabase();
    pg = created.pg;
    db = created.db;
    seeded = await seedSocialGraph(db);
    foreignGraph = await seedSocialGraph(db);

    otherActorId = newId<string>();
    pendingActorId = newId<string>();
    await db.insert(actors).values([
      {
        id: otherActorId,
        socialGraphId: seeded.graphId,
        type: 'human',
        publicName: 'Other',
      },
      {
        id: pendingActorId,
        socialGraphId: seeded.graphId,
        type: 'human',
        publicName: 'Pending',
      },
    ]);

    activeConvId = newId<string>();
    pendingConvId = newId<string>();
    hiddenAiConvId = newId<string>();
    await db.insert(conversations).values([
      {
        id: activeConvId,
        socialGraphId: seeded.graphId,
        type: 'direct',
        createdByActorId: seeded.humanActorId,
        status: 'active',
      },
      {
        id: pendingConvId,
        socialGraphId: seeded.graphId,
        type: 'group',
        createdByActorId: seeded.humanActorId,
        status: 'active',
      },
      {
        id: hiddenAiConvId,
        socialGraphId: seeded.graphId,
        type: 'hidden_ai_direct',
        createdByActorId: seeded.characterActorId,
        status: 'active',
      },
    ]);

    await db.insert(conversationMembers).values([
      {
        conversationId: activeConvId,
        actorId: seeded.humanActorId,
        status: 'active',
        role: 'moderator',
      },
      {
        conversationId: pendingConvId,
        actorId: pendingActorId,
        status: 'invited',
        role: 'member',
      },
      {
        conversationId: hiddenAiConvId,
        actorId: seeded.humanActorId,
        status: 'active',
        role: 'member',
      },
    ]);

    restrictedMomentId = newId<string>();
    publicMomentId = newId<string>();
    await db.insert(moments).values([
      {
        id: restrictedMomentId,
        actorId: otherActorId,
        socialGraphId: seeded.graphId,
        content: 'secret',
        audiencePolicy: {
          class: 'restricted',
          allowedActorIds: [otherActorId],
        },
      },
      {
        id: publicMomentId,
        actorId: otherActorId,
        socialGraphId: seeded.graphId,
        content: 'public',
        audiencePolicy: {
          class: 'public_within_graph',
          allowedActorIds: [],
        },
      },
    ]);

    app = Fastify();
    app.decorate('db', db as unknown as FastifyInstance['db']);
    await app.register(websocket);
    app.addHook('onRequest', (req, reply, done) => {
      attachRequestContext(req, reply, () => {
        const actorHeader = req.headers['x-test-actor-id'];
        if (typeof actorHeader === 'string' && actorHeader.length > 0) {
          req.requestContext.accountId = seeded.accountId;
          req.requestContext.actorId = actorHeader;
        }
        done();
      });
    });
    registerRealtimeGateway(app);
    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    baseUrl = addr.replace('http://', 'ws://');
  });

  afterAll(async () => {
    await app.close();
    await closeTestDatabase(pg);
  });

  it('closes unauthenticated clients with 4401', async () => {
    const ws = new WebSocket(`${baseUrl}/v1/realtime`);
    const closeCode = await new Promise<number>((resolve) => {
      ws.once('close', (code) => resolve(code));
    });
    expect(closeCode).toBe(4401);
  });

  it('authorizes self, active conversation, and public moment broadcasts; rejects unauthorized channels', async () => {
    const ws = await openWs(`${baseUrl}/v1/realtime`, {
      'x-test-actor-id': seeded.humanActorId,
    });

    // Self channel works by default.
    const selfPromise = waitForMessage(ws);
    expect(broadcastEvent(`actor:${seeded.humanActorId}`, { hi: 1 })).toBe(1);
    expect((await selfPromise).channel).toBe(`actor:${seeded.humanActorId}`);

    // Cross-actor channel rejected.
    ws.send(JSON.stringify({ subscribe: `actor:${otherActorId}` }));
    await new Promise((r) => setTimeout(r, 80));
    expect(broadcastEvent(`actor:${otherActorId}`, { x: 1 })).toBe(0);

    // Active conversation allowed.
    ws.send(JSON.stringify({ subscribe: `conversation:${activeConvId}` }));
    await new Promise((r) => setTimeout(r, 80));
    const convPromise = waitForMessage(ws);
    expect(broadcastEvent(`conversation:${activeConvId}`, { msg: 'ok' })).toBe(1);
    expect((await convPromise).channel).toBe(`conversation:${activeConvId}`);

    // Unsubscribe removes conversation channel.
    ws.send(JSON.stringify({ unsubscribe: `conversation:${activeConvId}` }));
    await new Promise((r) => setTimeout(r, 50));
    expect(broadcastEvent(`conversation:${activeConvId}`, { msg: 'after' })).toBe(0);

    // Invited (non-active) member rejected.
    const pendingWs = await openWs(`${baseUrl}/v1/realtime`, {
      'x-test-actor-id': pendingActorId,
    });
    pendingWs.send(JSON.stringify({ subscribe: `conversation:${pendingConvId}` }));
    await new Promise((r) => setTimeout(r, 80));
    expect(broadcastEvent(`conversation:${pendingConvId}`, { msg: 'nope' })).toBe(0);
    pendingWs.close();

    // Hidden AI direct rejected.
    ws.send(JSON.stringify({ subscribe: `conversation:${hiddenAiConvId}` }));
    await new Promise((r) => setTimeout(r, 80));
    expect(broadcastEvent(`conversation:${hiddenAiConvId}`, { msg: 'nope' })).toBe(0);

    // Restricted moment rejected; public moment allowed.
    ws.send(JSON.stringify({ subscribe: `moment:${restrictedMomentId}` }));
    ws.send(JSON.stringify({ subscribe: `moment:${publicMomentId}` }));
    await new Promise((r) => setTimeout(r, 80));
    expect(broadcastEvent(`moment:${restrictedMomentId}`, { msg: 'secret' })).toBe(0);
    const momentPromise = waitForMessage(ws);
    expect(broadcastEvent(`moment:${publicMomentId}`, { msg: 'pub' })).toBe(1);
    expect((await momentPromise).channel).toBe(`moment:${publicMomentId}`);

    // Uppercase UUID subscription normalized to lowercase and receives lowercase broadcast.
    ws.send(JSON.stringify({ subscribe: `moment:${publicMomentId.toUpperCase()}` }));
    await new Promise((r) => setTimeout(r, 80));
    const upperMomentPromise = waitForMessage(ws);
    expect(broadcastEvent(`moment:${publicMomentId.toLowerCase()}`, { msg: 'upper-ok' })).toBe(1);
    expect((await upperMomentPromise).channel).toBe(`moment:${publicMomentId.toLowerCase()}`);

    // Cross-graph public_within_graph moment subscription MUST be rejected.
    const foreignWs = await openWs(`${baseUrl}/v1/realtime`, {
      'x-test-actor-id': foreignGraph.humanActorId,
    });
    foreignWs.send(JSON.stringify({ subscribe: `moment:${publicMomentId}` }));
    await new Promise((r) => setTimeout(r, 80));
    const ownGraphPromise = waitForMessage(ws);
    expect(broadcastEvent(`moment:${publicMomentId}`, { msg: 'graph-scoped' })).toBe(1);
    expect((await ownGraphPromise).channel).toBe(`moment:${publicMomentId}`);
    await expectNoMessage(foreignWs, 100);
    foreignWs.close();

    await expectNoMessage(ws, 100);
    ws.close();
  });

  it('enforces MAX_CHANNELS_PER_CLIENT across concurrent distinct subscription bursts', async () => {
    const ws = await openWs(`${baseUrl}/v1/realtime`, {
      'x-test-actor-id': seeded.humanActorId,
    });
    const momentIds: string[] = [];
    const rows = [];
    for (let i = 0; i < MAX_CHANNELS_PER_CLIENT + 8; i += 1) {
      const id = newId<string>();
      momentIds.push(id);
      rows.push({
        id,
        actorId: seeded.humanActorId,
        socialGraphId: seeded.graphId,
        content: `burst-${i}`,
        audiencePolicy: { class: 'public_within_graph', allowedActorIds: [] },
      });
    }
    await db.insert(moments).values(rows);

    for (const id of momentIds) {
      ws.send(JSON.stringify({ subscribe: `moment:${id}` }));
    }

    // authorizeChannel runs async DB lookups, so a channel only counts as delivered
    // once it has moved from pendingChannels to channels. Broadcast too early (e.g.
    // under CI coverage slowdown) under-counts. Poll until the delivered count is
    // stable across 3 consecutive rounds before asserting the cap.
    let lastCount = -1;
    let stableRounds = 0;
    let deliveredCount = 0;
    while (stableRounds < 3) {
      await new Promise((r) => setTimeout(r, 100));
      deliveredCount = 0;
      for (const id of momentIds) {
        deliveredCount += broadcastEvent(`moment:${id}`, { id });
      }
      if (deliveredCount === lastCount) {
        stableRounds += 1;
      } else {
        stableRounds = 0;
      }
      lastCount = deliveredCount;
    }
    // Self channel occupies 1 slot, so at most MAX_CHANNELS_PER_CLIENT - 1 moment channels may be subscribed.
    expect(deliveredCount).toBe(MAX_CHANNELS_PER_CLIENT - 1);
    ws.close();
  });

  it('validates x-request-id and rejects evil CORS origins', async () => {
    process.env.DATABASE_URL = 'postgres://localhost:5432/test';
    process.env.SESSION_SIGNING_KEY = 'test-session-signing-key-at-least-32-chars!!';
    const server = await buildServer({ db: db as unknown as FastifyInstance['db'], listen: false });
    const evilRes = await server.inject({
      method: 'GET',
      url: '/healthz',
      headers: {
        origin: 'https://evil.example',
        'x-request-id': 'bad\r\ninjection',
      },
    });
    expect(evilRes.headers['access-control-allow-origin']).toBeUndefined();
    const reqIdHeader = evilRes.headers['x-request-id'];
    if (typeof reqIdHeader === 'string') {
      expect(reqIdHeader).not.toContain('\r');
    }

    const nullOriginRes = await server.inject({
      method: 'GET',
      url: '/healthz',
      headers: {
        origin: 'null',
      },
    });
    expect(nullOriginRes.headers['access-control-allow-origin']).toBeUndefined();
    await server.close();
  });
});
