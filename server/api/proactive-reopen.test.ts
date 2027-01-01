import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../../db/index.js';
import { devices, messages, proactiveIntents, pushDeliveryAttempts, worldEvents } from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import { buildServer } from '../index.js';
import { seedSocialGraph } from '../test/fixtures.js';
import { createNativeTestDatabase } from '../test/native-postgres.js';
import { closeTestDatabase, createTestDatabase, type TestDatabase } from '../test/pglite.js';
import { runProactiveTick } from '../workers/proactive.js';
import type { PushSendInput } from '../services/push.js';

let app: FastifyInstance;
let db: Database;
let closeFixture: (() => Promise<void>) | undefined;
const nativeUrl = process.env.CHAT_BUDDY_PROACTIVE_REOPEN_TEST_PG_URL;

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('DATABASE_URL', 'postgres://127.0.0.1:5432/test');
  vi.stubEnv('SESSION_SIGNING_KEY', '0'.repeat(32));
  vi.stubEnv('LOG_LEVEL', 'silent');
  resetServerEnvForTests();
  if (nativeUrl) {
    const fixture = await createNativeTestDatabase(nativeUrl);
    db = fixture.db;
    closeFixture = fixture.close;
  } else {
    const fixture = await createTestDatabase();
    db = fixture.db as unknown as Database;
    closeFixture = () => closeTestDatabase(fixture.pg);
  }
  app = await buildServer({ db, listen: false });
});

afterAll(async () => {
  await app?.close();
  await closeFixture?.();
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

async function human() {
  const graph = await seedSocialGraph(db as unknown as TestDatabase);
  const headers = { authorization: `Bearer ${(await issueTokens(db, graph.accountId)).accessToken}` };
  return { ...graph, actorId: graph.humanActorId, headers };
}
type Human = Awaited<ReturnType<typeof human>>;
function post(actor: Human, url: string, payload: object = {}) {
  return app.inject({ method: 'POST', url, headers: actor.headers, payload });
}
function get(actor: Human, url: string) {
  return app.inject({ method: 'GET', url, headers: actor.headers });
}

async function admittedDirect(sender: Human, recipient: Human) {
  const invite = await post(sender, '/v1/invites');
  expect(invite.statusCode).toBe(201);
  const redeemed = await post(recipient, '/v1/invites/redeem', { code: invite.json().code });
  expect(redeemed.statusCode).toBe(200);
  expect(redeemed.json().relationshipId).toBeTruthy();
  const direct = await post(sender, '/v1/conversations', { type: 'direct', inviteeActorIds: [recipient.actorId] });
  expect(direct.statusCode).toBe(201);
  const conversationId = direct.json<{ id: string }>().id;
  const history = '/v1/conversations/' + conversationId + '/messages';
  const important = await post(sender, history, { content: 'Synthetic important event', clientIdempotencyKey: newId<string>() });
  expect(important.statusCode).toBe(201);
  const messageId = important.json<{ id: string }>().id;
  const activity = await get(sender, '/v1/world-events?types=message_sent');
  expect(activity.statusCode).toBe(200);
  const event = activity.json<{ items: Array<{ id: string; conversationId: string; payload: { messageId?: string } }> }>().items.find(row =>
    row.conversationId === conversationId && row.payload.messageId === messageId);
  expect(event?.id).toBeTruthy();
  return { conversationId, history, messageId, eventId: event!.id };
}
function intentPayload(targetActorId: string, sourceEventId: string, now: Date, timing = {}) {
  return {
    targetActorId, sourceEventId, reason: 'Synthetic follow-up', desiredEffect: 'reopen',
    notBefore: new Date(now.getTime() - 60_000).toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    dedupeKey: newId<string>(), ...timing,
  };
}

describe('A19 contact admission to durable proactive reply', () => {
  it('persists one admitted cross-graph delivery before its synthetic push, then the recipient replies normally', async () => {
    const sender = await human(), recipient = await human(), stranger = await human();
    const scene = await admittedDirect(sender, recipient);
    expect(sender.graphId).not.toBe(recipient.graphId);
    const now = new Date();
    const payload = intentPayload(recipient.actorId, scene.eventId, now);
    const first = await post(sender, '/v1/proactive-intents', payload);
    expect(first.statusCode).toBe(201);
    const receipt = first.json<{ id: string; deduped: boolean }>();
    expect(receipt.deduped).toBe(false);
    const replay = await post(sender, '/v1/proactive-intents', payload);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ id: receipt.id, deduped: true });
    const [intent] = await db.select().from(proactiveIntents).where(eq(proactiveIntents.id, receipt.id));
    expect(intent).toMatchObject({
      sourceActorId: sender.actorId, targetActorId: recipient.actorId,
      sourceEventId: scene.eventId, dedupeKey: payload.dedupeKey, status: 'pending',
    });
    expect((await get(stranger, '/v1/proactive-intents/' + receipt.id)).statusCode).toBe(403);
    const due = await get(recipient, '/v1/proactive-intents/due');
    expect(due.statusCode).toBe(200);
    expect(due.json().items.map((row: { id: string }) => row.id)).toContain(receipt.id);

    await db.insert(devices).values({
      accountId: recipient.accountId, platform: 'ios', appVersion: 'synthetic',
      notificationPermission: 'granted', pushTokenEncrypted: 'synthetic-no-real-token',
    });
    const generated = vi.fn(async () => 'Synthetic delivered follow-up');
    const pushes: PushSendInput[] = [];
    let persistedBeforePush = false;
    const options = {
      now,
      generateMessage: generated,
      pushPort: {
        channel: 'apns' as const,
        async send(input: PushSendInput) {
          pushes.push(input);
          // Use another real PostgreSQL connection after the message write,
          // not an external push provider or a PGlite nested transaction.
          if (nativeUrl) {
            const [row] = await db.select().from(messages).where(eq(messages.id, input.messageId!));
            persistedBeforePush = row?.conversationId === scene.conversationId && row.content === 'Synthetic delivered follow-up';
          }
          return { ok: true, detail: 'synthetic recording port' };
        },
      },
    };
    expect(await runProactiveTick(db, options)).toMatchObject({ claimed: 1, sent: 1, failed: 0 });
    expect(await runProactiveTick(db, options)).toMatchObject({ claimed: 0, sent: 0 });
    expect(generated).toHaveBeenCalledTimes(1);
    expect(generated).toHaveBeenCalledWith(expect.objectContaining({ intentId: receipt.id, conversationId: scene.conversationId }));
    expect(pushes).toHaveLength(1);
    if (nativeUrl) expect(persistedBeforePush).toBe(true);
    const [recorded] = await db.select().from(messages).where(and(eq(messages.conversationId, scene.conversationId),
      eq(messages.clientIdempotencyKey, `proactive:${receipt.id}`)));
    expect(recorded?.content).toBe('Synthetic delivered follow-up');
    expect(pushes[0]).toMatchObject({ actorId: recipient.actorId, intentId: receipt.id,
      conversationId: scene.conversationId, messageId: recorded?.id });
    const events = await db.select().from(worldEvents).where(eq(worldEvents.idempotencyKey, `proactive_message_sent:${receipt.id}`));
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ intentId: receipt.id, messageId: recorded?.id });
    const attempts = await db.select().from(pushDeliveryAttempts).where(eq(pushDeliveryAttempts.intentId, receipt.id));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ ok: true, actorId: recipient.actorId });
    expect((await get(recipient, '/v1/proactive-intents/' + receipt.id)).json().status).toBe('sent');
    const reopened = await get(recipient, scene.history + '?window=latest');
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json().items.map((row: { id: string }) => row.id)).toEqual([scene.messageId, recorded?.id]);
    expect((await post(recipient, scene.history, { content: 'Synthetic ordinary reply', clientIdempotencyKey: newId<string>(),
      replyToMessageId: recorded!.id })).statusCode).toBe(201);
    expect((await get(sender, scene.history)).json().items.map((row: { content: string }) => row.content))
      .toEqual(['Synthetic important event', 'Synthetic delivered follow-up', 'Synthetic ordinary reply']);
    expect((await get(stranger, scene.history)).statusCode).toBe(403);
  });

  it('does not send self, unadmitted, expired or subsequently revoked contact, without replaying a cancelled receipt', async () => {
    const sender = await human(), recipient = await human();
    const now = new Date();
    const rejected = intentPayload(recipient.actorId, newId<string>(), now);
    expect((await post(sender, '/v1/proactive-intents', { ...rejected, targetActorId: sender.actorId })).statusCode).toBe(422);
    expect((await post(sender, '/v1/proactive-intents', rejected)).statusCode).toBe(403);
    const scene = await admittedDirect(sender, recipient);
    const expiredPayload = intentPayload(recipient.actorId, scene.eventId, now, {
      notBefore: new Date(now.getTime() - 120_000).toISOString(),
      expiresAt: new Date(now.getTime() - 60_000).toISOString(),
    });
    const expired = await post(sender, '/v1/proactive-intents', expiredPayload);
    expect(expired.statusCode).toBe(201);
    const expiredId = expired.json<{ id: string }>().id;
    const generateMessage = vi.fn(async () => 'must not generate');
    const push = vi.fn(async () => ({ ok: true, detail: 'must not push' }));
    const options = { now, generateMessage, pushPort: { channel: 'apns' as const, send: push } };
    expect(await runProactiveTick(db, options)).toMatchObject({ expired: 1, sent: 0 });
    expect((await get(sender, '/v1/proactive-intents/' + expiredId)).json().status).toBe('expired');
    const pending = intentPayload(recipient.actorId, scene.eventId, now);
    const created = await post(sender, '/v1/proactive-intents', pending);
    expect(created.statusCode).toBe(201);
    const id = created.json<{ id: string }>().id;
    expect((await post(recipient, '/v1/actors/' + sender.actorId + '/block')).statusCode).toBe(200);
    const tick = await runProactiveTick(db, options);
    expect(tick.sent).toBe(0);
    expect(generateMessage).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    const rows = await db.select().from(proactiveIntents);
    expect(rows.find(row => row.id === expiredId)?.status).toBe('expired');
    expect(rows.find(row => row.id === id)?.status).toBe('cancelled');
    expect((await post(sender, '/v1/proactive-intents', pending)).json()).toEqual({ id, deduped: true });
    expect((await post(sender, '/v1/proactive-intents', { ...pending, dedupeKey: newId<string>() })).statusCode).toBe(403);
    expect((await get(recipient, scene.history)).json().items).toHaveLength(1);
  });
});
