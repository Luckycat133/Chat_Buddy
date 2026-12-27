import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { buildServer } from '../index.js';
import { closeTestDatabase, createTestDatabase } from '../test/pglite.js';
import { seedSocialGraph } from '../test/fixtures.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import {
  accounts,
  actors,
  contactInvites,
  relationships,
  worldEvents,
} from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import { newId } from '../../shared/contracts/ids.js';

/**
 * P1 human friend completeness (WEB_IMPLEMENTATION §23 P1, DEMO_EXPERIENCE
 * §6): invite links, human DM, block/report distinct from unfriend, and
 * same-template identity links in shared groups.
 */
let app: FastifyInstance;
let pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'];
let db: Awaited<ReturnType<typeof createTestDatabase>>['db'];
let tokenA: string;
let tokenB: string;
let actorAId: string;
let actorBId: string;
let graphId: string;
let templateId: string;

function setBaseEnv(): void {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgres://localhost:5432/test';
  process.env.SESSION_SIGNING_KEY = '0'.repeat(32);
  process.env.PUBLIC_WEB_URL = 'http://localhost:5173';
}

/** Human account + actor in the current graph; returns session tokens. */
async function seedHuman(
  displayName: string,
): Promise<{ accountId: string; actorId: string; token: string }> {
  const accountId = newId<string>();
  await db.insert(accounts).values({ id: accountId, displayName });
  const actorId = newId<string>();
  await db.insert(actors).values({
    id: actorId,
    socialGraphId: graphId,
    accountId,
    type: 'human',
    publicName: displayName,
  });
  const tokens = await issueTokens(db as unknown as Database, accountId);
  return { accountId, actorId, token: tokens.accessToken };
}

/** Character actor with an owning account so it can hold a session. */
async function seedCharacter(
  publicName: string,
  opts: { createdAt?: Date } = {},
): Promise<{ actorId: string; token: string }> {
  const accountId = newId<string>();
  await db.insert(accounts).values({ id: accountId, displayName: publicName });
  const actorId = newId<string>();
  await db.insert(actors).values({
    id: actorId,
    socialGraphId: graphId,
    accountId,
    type: 'character',
    publicName,
    templateId,
    ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
  });
  const tokens = await issueTokens(db as unknown as Database, accountId);
  return { actorId, token: tokens.accessToken };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

beforeEach(async () => {
  const created = await createTestDatabase();
  db = created.db;
  pg = created.pg;
  setBaseEnv();
  resetServerEnvForTests();
  app = await buildServer({ db: db as unknown as Database, listen: false });

  const seed = await seedSocialGraph(db);
  graphId = seed.graphId;
  templateId = seed.templateId;
  actorAId = seed.humanActorId;
  const tokensA = await issueTokens(db as unknown as Database, seed.accountId);
  tokenA = tokensA.accessToken;
  const second = await seedHuman('人类乙');
  actorBId = second.actorId;
  tokenB = second.token;
});

afterEach(async () => {
  resetServerEnvForTests();
  await app.close();
  await closeTestDatabase(pg);
});

async function relationshipState(): Promise<string> {
  const [a, b] = [actorAId, actorBId].sort();
  const [row] = await db
    .select({ state: relationships.state })
    .from(relationships)
    .where(
      and(eq(relationships.actorAId, a!), eq(relationships.actorBId, b!)),
    )
    .limit(1);
  return row?.state ?? 'missing';
}

async function seedRelationship(state: string, initiatedBy = actorAId): Promise<string> {
  const id = newId<string>();
  await db.insert(relationships).values({
    id,
    socialGraphId: graphId,
    actorAId: [actorAId, actorBId].sort()[0]!,
    actorBId: [actorAId, actorBId].sort()[1]!,
    state: state as 'accepted',
    initiatedBy,
  });
  return id;
}

describe('invite links', () => {
  it('a human creates an invite, a second human redeems it, both become friends', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(tokenA),
      payload: {},
    });
    expect(created.statusCode).toBe(201);
    const { code } = created.json();

    const redeemed = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(redeemed.statusCode).toBe(200);
    expect(redeemed.json().relationshipId).toBeTruthy();
    expect(await relationshipState()).toBe('accepted');
  });

  it('redemption is idempotent for the same human and consumed for others', async () => {
    const { code } = (
      await app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA), payload: {} })
    ).json();
    const first = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(first.json().idempotent).toBe(false);
    const again = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(again.json().idempotent).toBe(true);

    const third = await seedHuman('人类丙');
    const stolen = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(third.token),
      payload: { code },
    });
    expect(stolen.statusCode).toBe(409);
    expect(stolen.json().error.code).toBe('CONFLICT');
  });

  it('unknown codes 404; revoked codes are rejected', async () => {
    const selfRedeem = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenA),
      payload: { code: 'SELF0000' },
    });
    expect(selfRedeem.statusCode).toBe(404);

    const created = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(tokenA),
      payload: {},
    });
    const { id, code } = created.json();
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/v1/invites/${id}`,
      headers: auth(tokenA),
    });
    expect(revoked.statusCode).toBe(200);
    const after = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(after.statusCode).toBe(409);

    const rows = await db.select({ status: contactInvites.status }).from(contactInvites);
    expect(rows[0]?.status).toBe('revoked');
  });

  it('a blocked human cannot redeem an invite', async () => {
    await seedRelationship('blocked');
    const { code } = (
      await app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA), payload: {} })
    ).json();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(res.statusCode).toBe(403);
  });

  it('expired invite codes are rejected and reported as expired on list', async () => {
    const inviteId = newId<string>();
    const code = 'EXPIRED1';
    await db.insert(contactInvites).values({
      id: inviteId,
      socialGraphId: graphId,
      code,
      createdByActorId: actorAId,
      status: 'pending',
      expiresAt: new Date(Date.now() - 60_000),
    });

    const listed = await app.inject({
      method: 'GET',
      url: '/v1/invites',
      headers: auth(tokenA),
    });
    expect(listed.statusCode).toBe(200);
    const listedRow = (listed.json().items as Array<{ id: string; expired: boolean }>).find(
      (row) => row.id === inviteId,
    );
    expect(listedRow?.expired).toBe(true);

    const redeem = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(redeem.statusCode).toBe(409);
    expect(redeem.json().error.code).toBe('CONFLICT');
  });

  it('non-human character actors cannot create or redeem invites or block peers', async () => {
    const charActor = await seedCharacter('机器人助手');

    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(charActor.token),
      payload: {},
    });
    expect(createRes.statusCode).toBe(403);

    const blockRes = await app.inject({
      method: 'POST',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(charActor.token),
      payload: {},
    });
    expect(blockRes.statusCode).toBe(403);
  });

  it('redeeming an invite reactivates a previously deleted relationship without duplicate error', async () => {
    const existingId = await seedRelationship('deleted');
    const created = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(tokenA),
      payload: {},
    });
    expect(created.statusCode).toBe(201);
    const { code } = created.json();

    const redeemed = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(redeemed.statusCode).toBe(200);
    expect(redeemed.json()).toEqual({ relationshipId: existingId, idempotent: false });
    expect(await relationshipState()).toBe('accepted');

    const rows = await db
      .select({ id: relationships.id })
      .from(relationships)
      .where(eq(relationships.id, existingId));
    expect(rows).toHaveLength(1);
  });

  it('concurrent redemption attempts on a pending invite resolve deterministically via CAS', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(tokenA),
      payload: {},
    });
    const { code } = created.json();
    const third = await seedHuman('人类丙');

    const [resB, resC] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/v1/invites/redeem',
        headers: auth(tokenB),
        payload: { code },
      }),
      app.inject({
        method: 'POST',
        url: '/v1/invites/redeem',
        headers: auth(third.token),
        payload: { code },
      }),
    ]);

    const statuses = [resB.statusCode, resC.statusCode].sort();
    expect(statuses).toEqual([200, 409]);
  });

  it('rejects self-redemption with 422 and does not mutate invite state', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(tokenA),
      payload: {},
    });
    expect(created.statusCode).toBe(201);
    const { id, code } = created.json();

    const selfRes = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenA),
      payload: { code },
    });
    expect(selfRes.statusCode).toBe(422);

    const [row] = await db
      .select({ status: contactInvites.status, acceptedByActorId: contactInvites.acceptedByActorId })
      .from(contactInvites)
      .where(eq(contactInvites.id, id));
    expect(row?.status).toBe('pending');
    expect(row?.acceptedByActorId).toBeNull();
  });

  it('enforces block-after-invite without mutating accepted invite rows', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(tokenA),
      payload: {},
    });
    const { id, code } = created.json();

    const redeemed = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(redeemed.statusCode).toBe(200);

    const blocked = await app.inject({
      method: 'POST',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(tokenA),
      payload: {},
    });
    expect(blocked.statusCode).toBe(200);

    // Deleting an already-accepted invite must not mutate it to revoked.
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/v1/invites/${id}`,
      headers: auth(tokenA),
    });
    expect(delRes.statusCode).toBe(404);

    const [inviteRow] = await db
      .select({ status: contactInvites.status })
      .from(contactInvites)
      .where(eq(contactInvites.id, id));
    expect(inviteRow?.status).toBe('accepted');
  });

  it('redeeming an invite against an already-accepted relationship emits idempotent audit events', async () => {
    const existingRelId = await seedRelationship('accepted');
    const created = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(tokenA),
      payload: {},
    });
    expect(created.statusCode).toBe(201);
    const { id: inviteId, code } = created.json();

    const first = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ relationshipId: existingRelId, idempotent: true });

    const eventsAfterFirst = await db
      .select({ type: worldEvents.type, idempotencyKey: worldEvents.idempotencyKey })
      .from(worldEvents)
      .where(eq(worldEvents.idempotencyKey, `friend_accepted:invite:${inviteId}`));
    expect(eventsAfterFirst).toHaveLength(1);
    expect(eventsAfterFirst[0]?.type).toBe('friendship_accepted');

    const reqEvents = await db
      .select({ type: worldEvents.type })
      .from(worldEvents)
      .where(eq(worldEvents.idempotencyKey, `friend_requested:invite:${inviteId}`));
    expect(reqEvents).toHaveLength(1);
    expect(reqEvents[0]?.type).toBe('friendship_requested');

    const second = await app.inject({
      method: 'POST',
      url: '/v1/invites/redeem',
      headers: auth(tokenB),
      payload: { code },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ relationshipId: existingRelId, idempotent: true });

    const eventsAfterSecond = await db
      .select({ id: worldEvents.id })
      .from(worldEvents)
      .where(eq(worldEvents.idempotencyKey, `friend_accepted:invite:${inviteId}`));
    expect(eventsAfterSecond).toHaveLength(1);
  });

  it('concurrent redemption against an already-accepted relationship leaves single invite claim and events', async () => {
    const existingRelId = await seedRelationship('accepted');
    const created = await app.inject({
      method: 'POST',
      url: '/v1/invites',
      headers: auth(tokenA),
      payload: {},
    });
    expect(created.statusCode).toBe(201);
    const { id: inviteId, code } = created.json();
    const third = await seedHuman('人类丙');

    const [resB, resC] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/v1/invites/redeem',
        headers: auth(tokenB),
        payload: { code },
      }),
      app.inject({
        method: 'POST',
        url: '/v1/invites/redeem',
        headers: auth(third.token),
        payload: { code },
      }),
    ]);

    const statuses = [resB.statusCode, resC.statusCode].sort();
    expect(statuses).toEqual([200, 409]);
    expect(resB.json().relationshipId).toBe(existingRelId);

    const acceptedEvents = await db
      .select({ id: worldEvents.id })
      .from(worldEvents)
      .where(eq(worldEvents.idempotencyKey, `friend_accepted:invite:${inviteId}`));
    expect(acceptedEvents).toHaveLength(1);
  });
});

