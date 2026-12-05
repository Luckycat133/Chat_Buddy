import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { buildServer } from '../index.js';
import { closeTestDatabase, createTestDatabase } from '../test/pglite.js';
import { seedSocialGraph, type SeededGraph } from '../test/fixtures.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import type { Database } from '../../db/index.js';
import {
  accounts,
  actors,
  relationshipPreferences,
  relationships,
  worldEvents,
} from '../../db/schema.js';
import { WorldEventSchema } from '../../shared/contracts/event.js';
import { newId } from '../../shared/contracts/ids.js';

let app: FastifyInstance;
let pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'];
let db: Awaited<ReturnType<typeof createTestDatabase>>['db'];
let seed: SeededGraph;
let tokenA: string;
let tokenB: string;
let actorBId: string;

function setBaseEnv(): void {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgres://localhost:5432/test';
  process.env.SESSION_SIGNING_KEY = '0'.repeat(32);
  process.env.PUBLIC_WEB_URL = 'http://localhost:5173';
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeEach(async () => {
  const created = await createTestDatabase();
  db = created.db;
  pg = created.pg;
  setBaseEnv();
  resetServerEnvForTests();
  app = await buildServer({ db: db as unknown as Database, listen: false });
  seed = await seedSocialGraph(db);
  tokenA = (await issueTokens(db as unknown as Database, seed.accountId)).accessToken;

  const accountBId = newId<string>();
  actorBId = newId<string>();
  await db.insert(accounts).values({ id: accountBId, displayName: 'Peer Human' });
  await db.insert(actors).values({
    id: actorBId,
    socialGraphId: seed.graphId,
    accountId: accountBId,
    type: 'human',
    publicName: 'Peer Human',
  });
  tokenB = (await issueTokens(db as unknown as Database, accountBId)).accessToken;
});

afterEach(async () => {
  resetServerEnvForTests();
  await app.close();
  await closeTestDatabase(pg);
});

describe('Web <-> iOS contract parity', () => {
  it('GET /v1/sync includes socialGraphId and conforms to WorldEventSchema', async () => {
    const eventId = newId<string>();
    await db.insert(worldEvents).values({
      id: eventId,
      socialGraphId: seed.graphId,
      type: 'native_world_event',
      actorId: seed.humanActorId,
      subjectActorIds: [seed.humanActorId],
      payload: { tag: 'parity' },
      visibilityPolicy: {},
      idempotencyKey: `parity:${eventId}`,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/sync',
      headers: bearer(tokenA),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      upserts: Array<{ table: string; id: string; payload: unknown }>;
    };
    const hit = body.upserts.find((u) => u.id === eventId);
    expect(hit).toBeDefined();
    const parsed = WorldEventSchema.safeParse(hit!.payload);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.socialGraphId).toBe(seed.graphId);
    }
  });

  it('DELETE /v1/moments/:id soft-deletes own post and rejects non-authors', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/moments',
      headers: bearer(tokenA),
      payload: {
        content: '傍晚的云很好看',
        audiencePolicy: { class: 'public_within_graph', allowedActorIds: [] },
      },
    });
    expect(created.statusCode).toBe(201);
    const momentId = created.json().moment.id as string;

    const forbidden = await app.inject({
      method: 'DELETE',
      url: `/v1/moments/${momentId}`,
      headers: bearer(tokenB),
    });
    expect(forbidden.statusCode).toBe(403);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/v1/moments/${momentId}`,
      headers: bearer(tokenA),
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true, id: momentId });

    const feed = await app.inject({
      method: 'GET',
      url: '/v1/moments',
      headers: bearer(tokenA),
    });
    expect(feed.json().items).toHaveLength(0);
  });

  it('supports /v1/relationships list, decision, and preference routes used by iOS ContactsRepository', async () => {
    const relId = newId<string>();
    const [a, b] = [seed.humanActorId, actorBId].sort();
    await db.insert(relationships).values({
      id: relId,
      socialGraphId: seed.graphId,
      actorAId: a!,
      actorBId: b!,
      state: 'accepted',
      initiatedBy: seed.humanActorId,
    });

    const list = await app.inject({
      method: 'GET',
      url: '/v1/relationships',
      headers: bearer(tokenA),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);

    const remark = await app.inject({
      method: 'PATCH',
      url: `/v1/relationships/${relId}/preference`,
      headers: bearer(tokenA),
      payload: { privateRemark: '老同学' },
    });
    expect(remark.statusCode).toBe(200);
    const [pref] = await db
      .select()
      .from(relationshipPreferences)
      .where(eq(relationshipPreferences.relationshipId, relId));
    expect(pref?.privateRemark).toBe('老同学');

    const blocked = await app.inject({
      method: 'POST',
      url: `/v1/relationships/${relId}/decision`,
      headers: bearer(tokenA),
      payload: { action: 'block' },
    });
    expect(blocked.statusCode).toBe(200);
    expect(blocked.json().state).toBe('blocked');

    const invalidDelete = await app.inject({
      method: 'POST',
      url: `/v1/relationships/${relId}/decision`,
      headers: bearer(tokenA),
      payload: { action: 'delete' },
    });
    expect(invalidDelete.statusCode).toBe(422);

    const unblocked = await app.inject({
      method: 'POST',
      url: `/v1/relationships/${relId}/decision`,
      headers: bearer(tokenA),
      payload: { action: 'unblock' },
    });
    expect(unblocked.statusCode).toBe(200);
    expect(unblocked.json().state).toBe('deleted');
  });

  it('POST /v1/conversations/:conversationId/invitations invites post-creation members idempotently', async () => {
    const thirdAccount = newId<string>();
    const thirdActor = newId<string>();
    await db.insert(accounts).values({ id: thirdAccount, displayName: 'Third Human' });
    await db.insert(actors).values({
      id: thirdActor,
      socialGraphId: seed.graphId,
      accountId: thirdAccount,
      type: 'human',
      publicName: 'Third Human',
    });
    const tokenC = (await issueTokens(db as unknown as Database, thirdAccount)).accessToken;

    const group = await app.inject({
      method: 'POST',
      url: '/v1/conversations',
      headers: bearer(tokenA),
      payload: {
        type: 'group',
        publicName: '周末读书会',
        inviteeActorIds: [actorBId],
      },
    });
    expect(group.statusCode).toBe(201);
    const convId = group.json().id as string;

    const invited = await app.inject({
      method: 'POST',
      url: `/v1/conversations/${convId}/invitations`,
      headers: bearer(tokenA),
      payload: { inviteeActorId: thirdActor },
    });
    expect(invited.statusCode).toBe(201);
    const invitationId = invited.json().id as string;

    const replay = await app.inject({
      method: 'POST',
      url: `/v1/conversations/${convId}/invitations`,
      headers: bearer(tokenA),
      payload: { inviteeActorId: thirdActor },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ id: invitationId, idempotent: true });

    const accepted = await app.inject({
      method: 'POST',
      url: `/v1/invitations/${invitationId}/decision`,
      headers: bearer(tokenC),
      payload: { decision: 'accepted' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().status).toBe('accepted');
  });
});
