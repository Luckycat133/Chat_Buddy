import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { buildServer } from '../index.js';
import { closeTestDatabase, createTestDatabase } from '../test/pglite.js';
import { seedSocialGraph, type SeededGraph } from '../test/fixtures.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import type { Database } from '../../db/index.js';
import {
  accounts,
  actors,
  conversationMembers,
  conversations,
  messages,
  personaTemplates,
  relationships,
  worldEvents,
} from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';

const ONBOARDING_STARTED = 'onboarding_conversation_created';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let app: FastifyInstance;
let pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'];
let db: Awaited<ReturnType<typeof createTestDatabase>>['db'];
let seed: SeededGraph;
let ownerToken: string;
let strangerToken: string;

function setBaseEnv(): void {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgres://localhost:5432/test';
  process.env.SESSION_SIGNING_KEY = '0'.repeat(32);
  process.env.PUBLIC_WEB_URL = 'http://localhost:5173';
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function issueActorToken(accountId: string): Promise<string> {
  return (await issueTokens(db as unknown as Database, accountId)).accessToken;
}

beforeEach(async () => {
  const created = await createTestDatabase();
  db = created.db;
  pg = created.pg;
  setBaseEnv();
  resetServerEnvForTests();
  app = await buildServer({ db: db as unknown as Database, listen: false });
  seed = await seedSocialGraph(db);

  await db
    .update(personaTemplates)
    .set({ slug: 'mira', publicName: 'Mira' })
    .where(eq(personaTemplates.id, seed.templateId));
  await db
    .update(actors)
    .set({ publicName: 'Mira' })
    .where(eq(actors.id, seed.characterActorId));
  ownerToken = await issueActorToken(seed.accountId);

  const strangerAccountId = newId<string>();
  await db.insert(accounts).values({
    id: strangerAccountId,
    displayName: 'Unrelated Human',
  });
  await db.insert(actors).values({
    id: newId<string>(),
    socialGraphId: seed.graphId,
    accountId: strangerAccountId,
    type: 'human',
    publicName: 'Unrelated Actor',
  });
  strangerToken = await issueActorToken(strangerAccountId);
});

afterEach(async () => {
  resetServerEnvForTests();
  await app.close();
  await closeTestDatabase(pg);
});

describe('onboarding initial world-event snapshot', () => {
  it('bootstraps exactly one private Mira message and persists its receipt', async () => {
    const bootstrap = () => app.inject({
      method: 'POST', url: '/v1/onboarding/bootstrap', headers: bearer(ownerToken),
    });
    const [first, repeat] = await Promise.all([bootstrap(), bootstrap()]);
    expect(first.statusCode).toBe(200);
    expect(repeat.statusCode).toBe(200);
    const initial = first.json() as { conversationId: string; unread: boolean };
    expect(initial.unread).toBe(true);
    expect(repeat.json()).toEqual(initial);
    const [a, b] = [seed.humanActorId, seed.characterActorId].sort();
    const [contact] = await db.select({ state: relationships.state }).from(relationships)
      .where(and(eq(relationships.actorAId, a!), eq(relationships.actorBId, b!)));
    expect(contact?.state).toBe('accepted');

    const timelineUrl = '/v1/conversations/' + initial.conversationId + '/messages';
    const mine = await app.inject({ method: 'GET', url: timelineUrl, headers: bearer(ownerToken) });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().items).toEqual([expect.objectContaining({
      sequence: 1, senderActorId: seed.characterActorId,
    })]);
    const other = await app.inject({ method: 'GET', url: timelineUrl, headers: bearer(strangerToken) });
    expect(other.statusCode).toBe(403);

    const [welcome] = mine.json().items as Array<{ id: string }>;
    const wrong = await app.inject({
      method: 'POST', url: '/v1/onboarding/read', headers: bearer(ownerToken),
      payload: { conversationId: initial.conversationId, messageId: newId<string>() },
    });
    expect(wrong.statusCode).toBe(404);
    expect((await bootstrap()).json()).toEqual(initial);

    const read = await app.inject({
      method: 'POST', url: '/v1/onboarding/read', headers: bearer(ownerToken),
      payload: { conversationId: initial.conversationId, messageId: welcome!.id },
    });
    expect(read.statusCode).toBe(200);
    expect((await bootstrap()).json()).toEqual({ ...initial, unread: false });
  });

  it('does not create a first contact or welcome after Mira was blocked, including a reversed retained pair', async () => {
    const id = newId<string>();
    const [a, b] = [seed.humanActorId, seed.characterActorId].sort();
    await db.insert(relationships).values({
      id, socialGraphId: seed.graphId, actorAId: b!, actorBId: a!,
      state: 'blocked', initiatedBy: seed.humanActorId,
    });
    const bootstrap = await app.inject({ method: 'POST', url: '/v1/onboarding/bootstrap', headers: bearer(ownerToken) });
    expect(bootstrap.statusCode).toBe(403);
    expect(bootstrap.json().error.code).toBe('ACTOR_BLOCKED');
    expect(await db.select().from(conversations)).toHaveLength(0);
    expect(await db.select().from(messages)).toHaveLength(0);
    expect(await db.select().from(worldEvents)).toHaveLength(0);
    expect(await db.select().from(relationships)).toMatchObject([{ id, state: 'blocked' }]);
  });

  it('retained deleted first-contact history is not replaced by a new accepted relationship or welcome', async () => {
    const id = newId<string>();
    const [a, b] = [seed.humanActorId, seed.characterActorId].sort();
    await db.insert(relationships).values({
      id, socialGraphId: seed.graphId, actorAId: a!, actorBId: b!, state: 'deleted', initiatedBy: seed.humanActorId,
    });
    const response = await app.inject({ method: 'POST', url: '/v1/onboarding/bootstrap', headers: bearer(ownerToken) });
    expect(response.statusCode).toBe(409);
    expect(await db.select().from(relationships)).toMatchObject([{ id, state: 'deleted' }]);
    expect(await db.select().from(conversations)).toHaveLength(0);
    expect(await db.select().from(messages)).toHaveLength(0);
  });

  it('one graph initializes one Mira under simultaneous first-contact bootstraps from different humans', async () => {
    await db.delete(actors).where(eq(actors.id, seed.characterActorId));
    await pg.exec(`CREATE FUNCTION slow_mira_creation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.15); RETURN NEW; END $$;
      CREATE TRIGGER slow_mira_creation BEFORE INSERT ON actors FOR EACH ROW EXECUTE FUNCTION slow_mira_creation();`);
    const bootstrap = (token: string) => app.inject({ method: 'POST', url: '/v1/onboarding/bootstrap', headers: bearer(token) });
    const both = await Promise.all([bootstrap(ownerToken), bootstrap(strangerToken)]);
    expect(both.map(r => r.statusCode)).toEqual([200, 200]);
    const miras = await db.select().from(actors)
      .where(and(eq(actors.socialGraphId, seed.graphId), eq(actors.templateId, seed.templateId)));
    expect(miras).toHaveLength(1);
    expect(await db.select().from(relationships)).toHaveLength(2);
    expect(await db.select().from(messages)).toMatchObject([
      { senderActorId: miras[0]?.id }, { senderActorId: miras[0]?.id },
    ]);
  });

  it('concurrent advances merge committed facts instead of losing the other device’s facts', async () => {
    const boot = await app.inject({ method: 'POST', url: '/v1/onboarding/bootstrap', headers: bearer(ownerToken) });
    expect(boot.statusCode).toBe(200);
    await pg.exec(`CREATE FUNCTION slow_snapshot_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.15); RETURN NEW; END $$;
      CREATE TRIGGER slow_snapshot_update BEFORE UPDATE OF public_name ON conversations FOR EACH ROW EXECUTE FUNCTION slow_snapshot_update();`);
    const advance = (facts: Record<string, string>) => app.inject({
      method: 'POST', url: '/v1/onboarding/advance', headers: bearer(ownerToken),
      payload: { to: 'learn_need', facts },
    });
    const responses = await Promise.all([advance({ name: 'Mina' }), advance({ preference: 'Quiet' })]);
    expect(responses.map(r => r.statusCode)).toEqual([200, 200]);
    const final = await app.inject({ method: 'GET', url: '/v1/onboarding', headers: bearer(ownerToken) });
    expect(final.json().facts).toEqual({ name: 'Mina', preference: 'Quiet' });
  });

  it('retains a historical receipt after blocking, but rejects new onboarding writes and withdrawn membership', async () => {
    const bootstrap = () => app.inject({ method: 'POST', url: '/v1/onboarding/bootstrap', headers: bearer(ownerToken) });
    const first = await bootstrap();
    expect(first.statusCode).toBe(200);
    const conversationId = first.json().conversationId;
    const [welcome] = await db.select().from(messages).where(eq(messages.conversationId, conversationId));
    const blocked = await app.inject({
      method: 'POST', url: `/v1/actors/${seed.characterActorId}/block`, headers: bearer(ownerToken), payload: {},
    });
    expect(blocked.statusCode).toBe(200);
    expect((await bootstrap()).json()).toEqual(first.json());
    const advance = await app.inject({
      method: 'POST', url: '/v1/onboarding/advance', headers: bearer(ownerToken),
      payload: { to: 'learn_name', facts: { name: 'should not be recorded' } },
    });
    expect(advance.statusCode).toBe(403);
    await db.update(conversationMembers).set({ status: 'removed' }).where(and(
      eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.actorId, seed.humanActorId),
    ));
    expect((await bootstrap()).statusCode).toBe(404);
    const read = await app.inject({
      method: 'POST', url: '/v1/onboarding/read', headers: bearer(ownerToken),
      payload: { conversationId, messageId: welcome!.id },
    });
    expect(read.statusCode).toBe(404);
    expect(await db.select().from(messages)).toHaveLength(1);
    const [record] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
    expect(record?.publicName).not.toContain('should not be recorded');
  });

  it('creates the conversation and private event in one successful transaction', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/onboarding/advance',
      headers: bearer(ownerToken),
      payload: { to: 'learn_name', facts: { name: '幸喵' } },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      state: 'learn_name',
      facts: { name: '幸喵' },
    });

    const convoRows = await db
      .select({ convo: conversations })
      .from(conversationMembers)
      .innerJoin(
        conversations,
        eq(conversationMembers.conversationId, conversations.id),
      )
      .where(
        and(
          eq(conversationMembers.actorId, seed.humanActorId),
          sql`${conversations.publicName} LIKE 'onboarding:%'`,
        ),
      );
    expect(convoRows).toHaveLength(1);
    const convo = convoRows[0]!.convo;

    const events = await db
      .select()
      .from(worldEvents)
      .where(
        and(
          eq(worldEvents.type, ONBOARDING_STARTED),
          eq(worldEvents.conversationId, convo.id),
        ),
      );
    expect(events).toHaveLength(1);
    const event = events[0]!;

    expect(event.id).toMatch(UUID_RE);
    expect(event.socialGraphId).toBe(seed.graphId);
    expect(event.actorId).toBe(seed.humanActorId);
    expect(event.subjectActorIds).toEqual([seed.humanActorId]);
    expect(event.conversationId).toBe(convo.id);
    expect(event.type).toBe(ONBOARDING_STARTED);
    expect(event.payload).toEqual({ initialState: 'welcome' });
    expect(event.visibilityPolicy).toEqual({
      participants: [seed.humanActorId],
    });
    expect(event.occurredAt).toBeInstanceOf(Date);
    expect(Number.isNaN(event.occurredAt.getTime())).toBe(false);
    expect(event.idempotencyKey).toBe(
      `${ONBOARDING_STARTED}:${convo.id}`,
    );
  });

  it('rolls the conversation back when its world event cannot commit', async () => {
    await db.execute(sql.raw('ALTER TABLE world_events RENAME TO world_events_dropped_for_test'));

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/onboarding/advance',
        headers: bearer(ownerToken),
        payload: { to: 'learn_name' },
      });
      expect(response.statusCode).toBe(500);

      const convoRows = await db
        .select({ id: conversations.id })
        .from(conversationMembers)
        .innerJoin(
          conversations,
          eq(conversationMembers.conversationId, conversations.id),
        )
        .where(
          and(
            eq(conversationMembers.actorId, seed.humanActorId),
            sql`${conversations.publicName} LIKE 'onboarding:%'`,
          ),
        );
      expect(convoRows).toHaveLength(0);
    } finally {
      await db.execute(sql.raw('ALTER TABLE world_events_dropped_for_test RENAME TO world_events'));
    }
  });

  it('does not duplicate the event on repeated advance or expose it to another actor', async () => {
    const payload = { to: 'learn_name', facts: { name: '幸喵' } };
    const first = await app.inject({
      method: 'POST',
      url: '/v1/onboarding/advance',
      headers: bearer(ownerToken),
      payload,
    });
    const second = await app.inject({
      method: 'POST',
      url: '/v1/onboarding/advance',
      headers: bearer(ownerToken),
      payload,
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());

    const allEvents = await db
      .select()
      .from(worldEvents)
      .where(eq(worldEvents.type, ONBOARDING_STARTED));
    expect(allEvents).toHaveLength(1);

    const ownerWorldEvents = await app.inject({
      method: 'GET',
      url: `/v1/world-events?types=${ONBOARDING_STARTED}`,
      headers: bearer(ownerToken),
    });
    expect(ownerWorldEvents.statusCode).toBe(200);
    expect(ownerWorldEvents.json().items).toHaveLength(1);

    const ownerSync = await app.inject({
      method: 'GET',
      url: '/v1/sync',
      headers: bearer(ownerToken),
    });
    expect(ownerSync.statusCode).toBe(200);
    const ownerSyncBody = ownerSync.json() as {
      upserts: Array<{ payload: { id: string } }>;
    };
    expect(ownerSyncBody.upserts).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({ id: allEvents[0]!.id }),
      }),
    );

    const strangerWorldEvents = await app.inject({
      method: 'GET',
      url: `/v1/world-events?types=${ONBOARDING_STARTED}`,
      headers: bearer(strangerToken),
    });
    expect(strangerWorldEvents.statusCode).toBe(200);
    expect(strangerWorldEvents.json().items).toEqual([]);

    const strangerSync = await app.inject({
      method: 'GET',
      url: '/v1/sync',
      headers: bearer(strangerToken),
    });
    expect(strangerSync.statusCode).toBe(200);
    const syncBody = strangerSync.json() as {
      upserts: Array<{ payload: { id: string } }>;
    };
    expect(syncBody.upserts).not.toContainEqual(
      expect.objectContaining({ payload: expect.objectContaining({ id: allEvents[0]!.id }) }),
    );
  });
});
