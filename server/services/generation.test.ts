import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { closeTestDatabase, createTestDatabase } from '../test/pglite.js';
import { seedSocialGraph } from '../test/fixtures.js';
import { resetServerEnvForTests } from '../config.js';
import {
  actorCapabilitySettings,
  conversationMembers,
  conversations,
  messageBursts,
  messages,
  relationshipNarratives,
  relationships,
  socialGraphs,
  toolExecutions,
  worldEvents,
} from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import type { Database } from '../../db/index.js';

/**
 * The weather tool round (WEB_IMPLEMENTATION §19 + DOMAIN_ARCHITECTURE
 * §11): a model `tool_requests` entry for weather must be executed
 * server-side ONLY when the human user enabled the capability, the real
 * provider result must be fed back for the final answer, and every
 * attempt is audited as a tool_executions row. Fail-closed: no consent →
 * no provider call, and the model answers with guidance instead.
 */

const gatewayMocks = vi.hoisted(() => ({
  createChatCompletion: vi.fn(),
}));

vi.mock('./model-gateway.js', () => ({
  createChatCompletion: gatewayMocks.createChatCompletion,
  DEFAULT_GATEWAY_MODEL: 'test-model',
  ModelGatewayError: class ModelGatewayError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  ModelGatewayErrorCode: {
    BadResponse: 'model_gateway_bad_response',
    EmptyResponse: 'model_gateway_empty_response',
  },
}));

const capabilityMocks = vi.hoisted(() => ({
  fetchWeather: vi.fn(),
}));

vi.mock('../capabilities/index.js', () => ({
  fetchWeather: capabilityMocks.fetchWeather,
}));

const { generateRepliesForConversation, extractToolRequests } = await import(
  './generation.js'
);
const gatewayModule = await import('./model-gateway.js');

function _emptyResponseError(): Error {
  return new gatewayModule.ModelGatewayError(
    gatewayModule.ModelGatewayErrorCode.EmptyResponse,
    'model gateway returned no content',
  );
}

let db: Awaited<ReturnType<typeof createTestDatabase>>['db'];
let pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'];
/** The generation service accepts the production postgres-js Database. */
let sdb: Database;

/** The runtime hardcodes this audit graph id for its world events. */
const RUNTIME_GRAPH_ID = '00000000-0000-0000-0000-000000000001';

function envelopeReply(texts: string[], toolRequests?: unknown[]): string {
  return JSON.stringify({
    messages: texts.map((text) => ({ target: 'current_conversation', text })),
    ...(toolRequests ? { tool_requests: toolRequests } : {}),
  });
}

async function seedConversation(): Promise<{
  graphId: string;
  conversationId: string;
  burstId: string;
  humanActorId: string;
  characterActorId: string;
}> {
  const seed = await seedSocialGraph(db);
  // The runtime writes its world events against the well-known graph.
  await db
    .insert(socialGraphs)
    .values({ id: RUNTIME_GRAPH_ID })
    .onConflictDoNothing();

  const conversationId = newId<string>();
  await db.insert(conversations).values({
    id: conversationId,
    socialGraphId: seed.graphId,
    type: 'direct',
    createdByActorId: seed.humanActorId,
  });
  await db.insert(conversationMembers).values(
    [seed.humanActorId, seed.characterActorId].map((actorId) => ({
      conversationId,
      actorId,
      status: 'active' as const,
      joinedAt: new Date(),
    })),
  );

  const burstId = newId<string>();
  await db.insert(messageBursts).values({
    id: burstId,
    conversationId,
    senderActorId: seed.humanActorId,
    firstMessageSequence: 1,
    lastMessageSequence: 1,
    openedAt: new Date(),
    closedAt: new Date(),
    closedReason: 'manual',
  });
  await db.insert(messages).values({
    id: newId<string>(),
    conversationId,
    senderActorId: seed.humanActorId,
    sequence: 1,
    clientIdempotencyKey: `test:${newId<string>()}`,
    kind: 'text',
    content: '北京今天天气怎么样？',
    burstId,
    status: 'accepted',
  });

  return {
    graphId: seed.graphId,
    conversationId,
    burstId,
    humanActorId: seed.humanActorId,
    characterActorId: seed.characterActorId,
  };
}

async function _authorizeMemorySource(scene: Awaited<ReturnType<typeof seedConversation>>) {
  const [message] = await db.select().from(messages).where(eq(messages.burstId, scene.burstId));
  const { id: messageId, sequence } = message!;
  const relationshipId = newId<string>();
  await db.insert(relationships).values({
    id: relationshipId,
    socialGraphId: scene.graphId,
    actorAId: scene.humanActorId,
    actorBId: scene.characterActorId,
    state: 'accepted',
    initiatedBy: scene.humanActorId,
  });
  const eventId = newId<string>();
  await db.insert(worldEvents).values({
    id: eventId,
    socialGraphId: scene.graphId,
    actorId: scene.humanActorId,
    type: 'message_sent',
    conversationId: scene.conversationId,
    payload: { messageId, sequence, burstId: scene.burstId },
    visibilityPolicy: { conversation: scene.conversationId },
    idempotencyKey: `message_sent:${messageId}`,
  });
  return { eventId, messageId, relationshipId };
}

function _memoryReply(fact: string) {
  return {
    content: JSON.stringify({
      messages: [{ target: 'current_conversation', text: '记住啦！' }],
      memory_patches: [{ type: 'public', objectiveFact: fact, subjectiveInterpretation: '', confidence: 'reported' }],
    }),
    model: 'test-model',
  };
}

async function grantWeatherConsent(humanActorId: string, city: string) {
  await db.insert(actorCapabilitySettings).values({
    actorId: humanActorId,
    weatherCity: city,
    weatherConsentAt: new Date(),
  });
}

async function insertedReplyTexts(conversationId: string): Promise<string[]> {
  const rows = await db
    .select({ content: messages.content, sequence: messages.sequence })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.sequence));
  // The seeded user message is sequence 1; replies follow it.
  return rows.filter((r) => r.sequence > 1).map((r) => r.content);
}

async function insertedReplyRows(conversationId: string) {
  const rows = await db
    .select({
      content: messages.content,
      sequence: messages.sequence,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.sequence));
  // The seeded user message is sequence 1; replies follow it.
  return rows.filter((r) => r.sequence > 1);
}

beforeEach(async () => {
  const created = await createTestDatabase();
  db = created.db;
  pg = created.pg;
  sdb = created.db as unknown as Database;
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgres://localhost:5432/test';
  process.env.SESSION_SIGNING_KEY = '0'.repeat(32);
  delete process.env.MODEL_GATEWAY_MODEL;
  resetServerEnvForTests();
  gatewayMocks.createChatCompletion.mockReset();
  capabilityMocks.fetchWeather.mockReset();
});

afterEach(async () => {
  resetServerEnvForTests();
  await closeTestDatabase(pg);
});

describe('extractToolRequests', () => {
  it('reads tool_requests out of a JSON envelope, tolerates plain text', () => {
    const envelope = envelopeReply(['hi'], [
      { toolName: 'weather', arguments: { city: '北京' } },
    ]);
    expect(extractToolRequests(envelope)).toEqual([
      { toolName: 'weather', arguments: { city: '北京' } },
    ]);
    expect(extractToolRequests('今天天气不错')).toEqual([]);
    expect(extractToolRequests('```json\n{"broken": true}\n```')).toEqual([]);
  });
});

describe('generation prompt audience', () => {
  it('sends only the exact counterpart narrative to the model gateway', async () => {
    const scene = await seedConversation();
    const other = await seedSocialGraph(db);
    const currentRelationship = newId<string>();
    const unrelatedRelationship = newId<string>();
    await db.insert(relationships).values([
      {
        id: currentRelationship, socialGraphId: scene.graphId,
        actorAId: scene.humanActorId, actorBId: scene.characterActorId,
        state: 'accepted', initiatedBy: scene.humanActorId,
      },
      {
        id: unrelatedRelationship, socialGraphId: other.graphId,
        actorAId: other.humanActorId, actorBId: scene.characterActorId,
        state: 'accepted', initiatedBy: other.humanActorId,
      },
    ]);
    const relevant = '相同双人关系中的虚构叙事';
    const unrelated = '不同双人关系中的合成私密事实';
    await db.insert(relationshipNarratives).values([
      { relationshipId: currentRelationship, version: 1, currentDynamic: relevant },
      { relationshipId: unrelatedRelationship, version: 1, currentDynamic: unrelated },
    ]);
    gatewayMocks.createChatCompletion.mockResolvedValueOnce({
      content: envelopeReply(['我们慢慢聊。']), model: 'test-model',
    });

    await generateRepliesForConversation(sdb, scene.conversationId, scene.burstId);

    expect(gatewayMocks.createChatCompletion).toHaveBeenCalledTimes(1);
    const { system, prompt } = gatewayMocks.createChatCompletion.mock.calls[0]![0]!;
    expect(system).toContain(relevant);
    expect(`${system}\n${prompt}`).not.toContain(unrelated);
    expect(await insertedReplyTexts(scene.conversationId)).toEqual(['我们慢慢聊。']);
  });
});

describe('weather tool round in generation', () => {
  it('executes the weather tool when authorized and answers from the real result', async () => {
    const scene = await seedConversation();
    await grantWeatherConsent(scene.humanActorId, '北京');
    capabilityMocks.fetchWeather.mockResolvedValue({
      city: '上海',
      temperatureC: 22,
      condition: '多云',
      observedAt: '2026-09-25T01:00:00Z',
      source: 'stub',
    });
    gatewayMocks.createChatCompletion
      .mockResolvedValueOnce({
        content: envelopeReply(['让我看看天气。'], [
          { toolName: 'weather', arguments: { city: '上海' } },
        ]),
        model: 'test-model',
      })
      .mockResolvedValueOnce({
        content: envelopeReply(['上海现在多云，22°C。']),
        model: 'test-model',
      });

    await generateRepliesForConversation(
      sdb,
      scene.conversationId,
      scene.burstId,
    );

    // The requested city wins over the stored default.
    expect(capabilityMocks.fetchWeather).toHaveBeenCalledTimes(1);
    expect(capabilityMocks.fetchWeather).toHaveBeenCalledWith({
      city: '上海',
    }, expect.any(AbortSignal));

    // The real tool result was fed back into the follow-up prompt.
    expect(gatewayMocks.createChatCompletion).toHaveBeenCalledTimes(2);
    const followUpPrompt =
      gatewayMocks.createChatCompletion.mock.calls[1]![0]!.prompt;
    expect(followUpPrompt).toContain('# Tool result (weather)');
    expect(followUpPrompt).toContain('"temperatureC":22');

    // The final reply comes from the follow-up, not the pre-tool text.
    expect(await insertedReplyTexts(scene.conversationId)).toEqual([
      '上海现在多云，22°C。',
    ]);

    // The execution is audited as a succeeded server-side tool run.
    const [row] = await db.select().from(toolExecutions);
    expect(row?.toolName).toBe('weather');
    expect(row?.permissionState).toBe('succeeded');
    expect(row?.completedAt).toBeTruthy();
    expect(row?.result).toMatchObject({ city: '上海' });
  });

  it('falls back to the stored default city when the model names none', async () => {
    const scene = await seedConversation();
    await grantWeatherConsent(scene.humanActorId, '北京');
    capabilityMocks.fetchWeather.mockResolvedValue({
      city: '北京',
      temperatureC: 18,
      condition: '晴',
      observedAt: '2026-09-25T01:00:00Z',
      source: 'stub',
    });
    gatewayMocks.createChatCompletion
      .mockResolvedValueOnce({
        content: envelopeReply([], [{ toolName: 'weather', arguments: {} }]),
        model: 'test-model',
      })
      .mockResolvedValueOnce({
        content: envelopeReply(['北京今天晴，18°C。']),
        model: 'test-model',
      });

    await generateRepliesForConversation(
      sdb,
      scene.conversationId,
      scene.burstId,
    );

    expect(capabilityMocks.fetchWeather).toHaveBeenCalledWith({ city: '北京' }, expect.any(AbortSignal));
    expect(await insertedReplyTexts(scene.conversationId)).toEqual([
      '北京今天晴，18°C。',
    ]);
  });

  it('stays fail-closed when unauthorized: no provider call, guidance reply', async () => {
    const scene = await seedConversation();
    capabilityMocks.fetchWeather.mockResolvedValue({
      city: '北京',
      temperatureC: 18,
      condition: '晴',
      observedAt: '2026-09-25T01:00:00Z',
      source: 'stub',
    });
    gatewayMocks.createChatCompletion
      .mockResolvedValueOnce({
        content: envelopeReply(['自己看天气软件吧。'], [
          { toolName: 'weather', arguments: { city: '北京' } },
        ]),
        model: 'test-model',
      })
      .mockResolvedValueOnce({
        content: envelopeReply([
          '我暂时还查不了实时天气。你可以在应用的设置里开启天气能力，我就能帮你查啦。',
        ]),
        model: 'test-model',
      });

    await generateRepliesForConversation(
      sdb,
      scene.conversationId,
      scene.burstId,
    );

    // Never touches the provider without the user's consent.
    expect(capabilityMocks.fetchWeather).not.toHaveBeenCalled();

    // The refusal status was fed back so the model guides instead of
    // deflecting to a system weather app.
    const followUpPrompt =
      gatewayMocks.createChatCompletion.mock.calls[1]![0]!.prompt;
    expect(followUpPrompt).toContain('"status":"not_enabled"');

    // The guidance reply replaces the pre-tool text.
    expect(await insertedReplyTexts(scene.conversationId)).toEqual([
      '我暂时还查不了实时天气。你可以在应用的设置里开启天气能力，我就能帮你查啦。',
    ]);

    const [row] = await db.select().from(toolExecutions);
    expect(row?.permissionState).toBe('requested');
    expect(row?.completedAt).toBeNull();
  });

  it('surfaces provider failure truthfully instead of inventing data', async () => {
    const scene = await seedConversation();
    await grantWeatherConsent(scene.humanActorId, '北京');
    capabilityMocks.fetchWeather.mockRejectedValue(
      new Error('weather provider returned 502'),
    );
    gatewayMocks.createChatCompletion
      .mockResolvedValueOnce({
        content: envelopeReply([], [
          { toolName: 'weather', arguments: { city: '北京' } },
        ]),
        model: 'test-model',
      })
      .mockResolvedValueOnce({
        content: envelopeReply(['我这边的天气服务暂时出了点问题，晚点再问我一次吧。']),
        model: 'test-model',
      });

    await generateRepliesForConversation(
      sdb,
      scene.conversationId,
      scene.burstId,
    );

    const followUpPrompt =
      gatewayMocks.createChatCompletion.mock.calls[1]![0]!.prompt;
    expect(followUpPrompt).toContain('"status":"error"');
    expect(followUpPrompt).toContain('weather provider returned 502');
    expect(await insertedReplyTexts(scene.conversationId)).toEqual([
      '我这边的天气服务暂时出了点问题，晚点再问我一次吧。',
    ]);

    const [row] = await db.select().from(toolExecutions);
    expect(row?.permissionState).toBe('failed');
    expect(row?.result).toMatchObject({ error: 'weather provider returned 502' });
  });

  it('keeps the single-call path when the model requests no tool', async () => {
    const scene = await seedConversation();
    gatewayMocks.createChatCompletion.mockResolvedValueOnce({
      content: envelopeReply(['今天想聊点什么？']),
      model: 'test-model',
    });

    await generateRepliesForConversation(
      sdb,
      scene.conversationId,
      scene.burstId,
    );

    expect(gatewayMocks.createChatCompletion).toHaveBeenCalledTimes(1);
    expect(capabilityMocks.fetchWeather).not.toHaveBeenCalled();
    expect(await insertedReplyTexts(scene.conversationId)).toEqual([
      '今天想聊点什么？',
    ]);
    const rows = await db.select().from(toolExecutions);
    expect(rows).toHaveLength(0);
  });
});

describe('send_message tool path in generation', () => {
  it('turns native send_message tool calls into bubbles with typed rhythm', async () => {
    const scene = await seedConversation();
    gatewayMocks.createChatCompletion.mockResolvedValueOnce({
      content: '',
      model: 'test-model',
      toolCalls: [
        {
          id: 'c1',
          name: 'send_message',
          arguments: JSON.stringify({ text: '嘿，晚上好！', send_delay_ms: 1200 }),
        },
        {
          id: 'c2',
          name: 'send_message',
          arguments: JSON.stringify({ text: '今天过得怎么样？' }),
        },
      ],
    });

    await generateRepliesForConversation(sdb, scene.conversationId, scene.burstId);

    // The send_message definition is advertised with the request.
    const firstCall = gatewayMocks.createChatCompletion.mock.calls[0]![0]!;
    expect(firstCall.tools).toHaveLength(1);
    expect(firstCall.tools[0].function.name).toBe('send_message');
    expect(firstCall.tools[0].function.parameters.required).toEqual(['text']);

    const rows = await insertedReplyRows(scene.conversationId);
    expect(rows.map((r) => r.content)).toEqual(['嘿，晚上好！', '今天过得怎么样？']);
    // send_delay_ms 1200 must show up as a timestamp stagger only — the
    // transaction itself never sleeps.
    const gap = rows[1]!.createdAt.getTime() - rows[0]!.createdAt.getTime();
    expect(Math.abs(gap - 1200)).toBeLessThan(500);

    const [event] = await db
      .select()
      .from(worldEvents)
      .where(eq(worldEvents.type, 'message_sent'));
    expect(event?.payload).toMatchObject({ model: 'test-model' });
  });

  it('clamps oversized text and delays server-side and skips malformed calls', async () => {
    const scene = await seedConversation();
    gatewayMocks.createChatCompletion.mockResolvedValueOnce({
      content: '',
      model: 'test-model',
      toolCalls: [
        {
          name: 'send_message',
          arguments: JSON.stringify({
            text: '长'.repeat(2500),
            send_delay_ms: 9999,
          }),
        },
        { name: 'send_message', arguments: 'not-json' },
        { name: 'send_message', arguments: JSON.stringify({ text: '   ' }) },
        { name: 'other_tool', arguments: JSON.stringify({ text: 'nope' }) },
      ],
    });

    await generateRepliesForConversation(sdb, scene.conversationId, scene.burstId);

    const rows = await insertedReplyRows(scene.conversationId);
    expect(rows).toHaveLength(1);
    expect(Array.from(rows[0]!.content)).toHaveLength(2000);
    expect(rows[0]!.content.endsWith('…')).toBe(true);
    // 9999 → clamped to 3000.
    const [event] = await db
      .select()
      .from(worldEvents)
      .where(eq(worldEvents.type, 'message_sent'));
    expect(event?.payload).toMatchObject({ sendDelayMs: 3000 });
  });

  it('still honors the legacy messages envelope when no tool calls arrive', async () => {
    const scene = await seedConversation();
    gatewayMocks.createChatCompletion.mockResolvedValueOnce({
      content: envelopeReply(['第一条。', '第二条。']),
      model: 'test-model',
    });

    await generateRepliesForConversation(sdb, scene.conversationId, scene.burstId);

    expect(await insertedReplyTexts(scene.conversationId)).toEqual([
      '第一条。',
      '第二条。',
    ]);
    // Envelope bubbles carry no rhythm hint.
    const [event] = await db
      .select()
      .from(worldEvents)
      .where(eq(worldEvents.type, 'message_sent'));
    expect(event?.payload).not.toHaveProperty('sendDelayMs');
  });
});

