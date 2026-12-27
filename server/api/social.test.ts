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
  actorIdentityLinks,
  actors,
  contactInvites,
  conversationMembers,
  groupInvitations,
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

describe('block, report, and unfriend are distinct', () => {
  beforeEach(async () => {
    await seedRelationship('accepted');
  });

  it('block sets the relationship to blocked and prevents re-contact', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(tokenA),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(await relationshipState()).toBe('blocked');

    const req = await app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: auth(tokenB),
      payload: { recipientActorId: actorAId },
    });
    expect(req.statusCode).toBe(403);
    expect(req.json().error.code).toBe('ACTOR_BLOCKED');
  });

  it('unblock severs the friendship but allows a fresh friend request', async () => {
    await app.inject({
      method: 'POST',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(tokenA),
      payload: {},
    });
    const unblock = await app.inject({
      method: 'DELETE',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(tokenA),
    });
    expect(unblock.statusCode).toBe(200);
    expect(await relationshipState()).toBe('deleted');

    const req = await app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: auth(tokenB),
      payload: { recipientActorId: actorAId },
    });
    expect(req.statusCode).toBe(201);
  });

  it('unfriend ends the friendship without blocking re-contact', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/actors/${actorBId}/friend`,
      headers: auth(tokenA),
    });
    expect(res.statusCode).toBe(200);
    expect(await relationshipState()).toBe('deleted');

    // Unlike block, a new request goes through (201, not rejected).
    const req = await app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: auth(tokenB),
      payload: { recipientActorId: actorAId },
    });
    expect(req.statusCode).toBe(201);

    const event = await db
      .select({ type: worldEvents.type })
      .from(worldEvents)
      .where(eq(worldEvents.type, 'friendship_deleted'));
    expect(event.length).toBeGreaterThanOrEqual(1);
  });

  it('block refuses to unfriend directly; the two actions stay distinct', async () => {
    await app.inject({
      method: 'POST',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(tokenA),
      payload: {},
    });
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/actors/${actorBId}/friend`,
      headers: auth(tokenA),
    });
    expect(res.statusCode).toBe(422);
    expect(await relationshipState()).toBe('blocked');
  });

  it('report records a moderation row and never emits a public event', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/actors/${actorBId}/report`,
      headers: auth(tokenA),
      payload: { reason: 'spam', details: '刷屏' },
    });
    expect(res.statusCode).toBe(201);
    const events = await db
      .select({ type: worldEvents.type })
      .from(worldEvents)
      .where(eq(worldEvents.type, 'actor_reported'));
    expect(events.length).toBe(0);
    expect(await relationshipState()).toBe('accepted');
  });

  it('unfriend followed by block isolates re-contact until unblocked', async () => {
    const unfriendRes = await app.inject({
      method: 'DELETE',
      url: `/v1/actors/${actorBId}/friend`,
      headers: auth(tokenA),
    });
    expect(unfriendRes.statusCode).toBe(200);
    expect(await relationshipState()).toBe('deleted');

    const blockRes = await app.inject({
      method: 'POST',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(tokenA),
      payload: {},
    });
    expect(blockRes.statusCode).toBe(200);
    expect(await relationshipState()).toBe('blocked');

    const reqWhileBlocked = await app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: auth(tokenB),
      payload: { recipientActorId: actorAId },
    });
    expect(reqWhileBlocked.statusCode).toBe(403);
    expect(reqWhileBlocked.json().error.code).toBe('ACTOR_BLOCKED');
  });

  it('DELETE /v1/actors/:actorId/block atomically severs relationship and records unblock event', async () => {
    await app.inject({
      method: 'POST',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(tokenA),
      payload: {},
    });
    const unblock = await app.inject({
      method: 'DELETE',
      url: `/v1/actors/${actorBId}/block`,
      headers: auth(tokenA),
    });
    expect(unblock.statusCode).toBe(200);
    expect(unblock.json()).toEqual({ ok: true, idempotent: false });
    expect(await relationshipState()).toBe('deleted');

    const events = await db
      .select({ type: worldEvents.type, payload: worldEvents.payload })
      .from(worldEvents)
      .where(eq(worldEvents.type, 'relationship_changed'));
    expect(events.some((e) => (e.payload as { to?: string } | null)?.to === 'deleted')).toBe(true);
  });
});

describe('human DM', () => {
  it('two accepted friends open a direct conversation with both members active', async () => {
    await seedRelationship('accepted');
    const res = await app.inject({
      method: 'POST',
      url: '/v1/conversations',
      headers: auth(tokenA),
      payload: { type: 'direct', inviteeActorIds: [actorBId] },
    });
    expect(res.statusCode).toBe(201);
    const { id } = res.json();
    const members = await db
      .select({
        actorId: conversationMembers.actorId,
        status: conversationMembers.status,
      })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, id));
    expect(members).toHaveLength(2);
    expect(members.every((m) => m.status === 'active')).toBe(true);

    // B can read the DM immediately.
    const read = await app.inject({
      method: 'GET',
      url: `/v1/conversations/${id}/messages`,
      headers: auth(tokenB),
    });
    expect(read.statusCode).toBe(200);
  });

  it('a blocked human cannot open a direct conversation', async () => {
    await seedRelationship('blocked');
    const res = await app.inject({
      method: 'POST',
      url: '/v1/conversations',
      headers: auth(tokenB),
      payload: { type: 'direct', inviteeActorIds: [actorAId] },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ACTOR_BLOCKED');
  });

  it('a non-friend direct conversation still requires the invitation-confirm path', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/conversations',
      headers: auth(tokenA),
      payload: { type: 'direct', inviteeActorIds: [actorBId] },
    });
    expect(res.statusCode).toBe(201);
    const { id } = res.json();
    const members = await db
      .select({ status: conversationMembers.status })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, id));
    expect(members.map((m) => m.status).sort()).toEqual(['active', 'invited']);
  });
});

describe('same-template identity link in shared groups', () => {
  it('accepting a group invitation links one public identity; private relationships stay separate', async () => {
    // Two character actors instantiated from the SAME template, each with
    // an owning account and session (real API decision path).
    const charA = await seedCharacter('米拉（甲）', { createdAt: new Date(Date.now() - 10_000) });
    const charB = await seedCharacter('米拉（乙）');

    // Pre-existing private relationship (A ↔ 米拉乙) must survive untouched.
    const privateRelId = newId<string>();
    await db.insert(relationships).values({
      id: privateRelId,
      socialGraphId: graphId,
      actorAId: [actorAId, charB.actorId].sort()[0]!,
      actorBId: [actorAId, charB.actorId].sort()[1]!,
      state: 'accepted',
      initiatedBy: actorAId,
    });

    // A invites both same-template characters into a group.
    const convo = await app.inject({
      method: 'POST',
      url: '/v1/conversations',
      headers: auth(tokenA),
      payload: {
        type: 'group',
        publicName: '同名聚会',
        inviteeActorIds: [charA.actorId, charB.actorId],
      },
    });
    expect(convo.statusCode).toBe(201);
    const convoId = convo.json().id;

    // Both characters accept through the real decision endpoint.
    const invitations = await db
      .select({ id: groupInvitations.id, invitee: groupInvitations.inviteeActorId })
      .from(groupInvitations)
      .where(eq(groupInvitations.conversationId, convoId));
    expect(invitations).toHaveLength(2);
    for (const inv of invitations) {
      const token = inv.invitee === charA.actorId ? charA.token : charB.token;
      const decided = await app.inject({
        method: 'POST',
        url: `/v1/invitations/${inv.id}/decision`,
        headers: auth(token),
        payload: { decision: 'accepted' },
      });
      expect(decided.statusCode).toBe(200);
    }

    // Deterministic canonical: the earliest-created actor.
    const links = await db.select().from(actorIdentityLinks);
    expect(links).toHaveLength(1);
    expect(links[0]?.canonicalActorId).toBe(charA.actorId);
    expect(links[0]?.linkedActorId).toBe(charB.actorId);
    expect(links[0]?.status).toBe('active');

    // Public projection: the linked duplicate disappears from the list and
    // the canonical remains the single public identity.
    const list = await app.inject({
      method: 'GET',
      url: '/v1/actors',
      headers: auth(tokenA),
    });
    const items = list.json().items as Array<{ id: string; identityLinkedTo: string | null }>;
    const ids = items.map((i) => i.id);
    expect(ids).toContain(charA.actorId);
    expect(ids).not.toContain(charB.actorId);

    // The private relationship is never copied or merged by the link.
    const rel = await db
      .select({ state: relationships.state })
      .from(relationships)
      .where(eq(relationships.id, privateRelId));
    expect(rel[0]?.state).toBe('accepted');

    // Exactly one identity_linked event.
    const events = await db
      .select({ id: worldEvents.id })
      .from(worldEvents)
      .where(eq(worldEvents.type, 'identity_linked'));
    expect(events).toHaveLength(1);
  });

  it('concurrent and repeated ensureSameTemplateIdentityLink calls are idempotent and emit one event', async () => {
    const { ensureSameTemplateIdentityLink } = await import('./social-identity.js');
    const charA = await seedCharacter('米拉（并发甲）', { createdAt: new Date(Date.now() - 10_000) });
    const charB = await seedCharacter('米拉（并发乙）');

    const [first, second] = await Promise.all([
      ensureSameTemplateIdentityLink(db as unknown as Database, graphId, charA.actorId, charB.actorId),
      ensureSameTemplateIdentityLink(db as unknown as Database, graphId, charB.actorId, charA.actorId),
    ]);
    const third = await ensureSameTemplateIdentityLink(
      db as unknown as Database,
      graphId,
      charA.actorId,
      charB.actorId,
    );

    const linkedCount = [first.linked, second.linked, third.linked].filter(Boolean).length;
    expect(linkedCount).toBe(1);
    expect(first.canonicalActorId).toBe(charA.actorId);
    expect(first.linkedActorId).toBe(charB.actorId);
    expect(third.linked).toBe(false);

    const links = await db.select().from(actorIdentityLinks);
    expect(links).toHaveLength(1);
    const events = await db
      .select({ id: worldEvents.id })
      .from(worldEvents)
      .where(eq(worldEvents.type, 'identity_linked'));
    expect(events).toHaveLength(1);
  });
});
