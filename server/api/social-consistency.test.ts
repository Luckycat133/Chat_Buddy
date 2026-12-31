import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { buildServer } from '../index.js';
import { closeTestDatabase, createTestDatabase } from '../test/pglite.js';
import { seedFriendRequest, seedSocialGraph } from '../test/fixtures.js';
import { issueTokens } from '../auth/session.js';
import { resetServerEnvForTests } from '../config.js';
import { runCharacterInvitationTick } from '../workers/character-invitations.js';
import {
  accounts, actors, contactInvites, friendRequests, proactiveIntents, relationships,
  relationshipPreferences, worldEvents,
} from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import { newId } from '../../shared/contracts/ids.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof createTestDatabase>>['db'];
let pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'];
type User = { actorId: string; token: string; graphId: string };
let a: User;
let b: User;
let characterId: string;

const auth = (user: User) => ({ authorization: `Bearer ${user.token}` });
async function createHuman(graphId: string): Promise<User> {
  const accountId = newId<string>();
  const actorId = newId<string>();
  await db.insert(accounts).values({ id: accountId, displayName: 'Human' });
  await db.insert(actors).values({ id: actorId, accountId, type: 'human', publicName: 'Human', socialGraphId: graphId });
  const token = (await issueTokens(db as unknown as Database, accountId)).accessToken;
  return { actorId, token, graphId };
}
beforeEach(async () => {
  ({ db, pg } = await createTestDatabase());
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgres://localhost:5432/test';
  process.env.SESSION_SIGNING_KEY = '0'.repeat(32);
  process.env.PUBLIC_WEB_URL = 'http://localhost:5173';
  resetServerEnvForTests();
  app = await buildServer({ db: db as unknown as Database, listen: false });
  const seed = await seedSocialGraph(db);
  characterId = seed.characterActorId;
  a = { actorId: seed.humanActorId, graphId: seed.graphId, token: (await issueTokens(db as unknown as Database, seed.accountId)).accessToken };
  b = await createHuman(a.graphId);
});
afterEach(async () => {
  resetServerEnvForTests();
  await app.close();
  await closeTestDatabase(pg);
});

async function invite(user = a) {
  const response = await app.inject({ method: 'POST', url: '/v1/invites', headers: auth(user), payload: {} });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string; code: string }>();
}
const redeem = (user: User, code: string) => app.inject({ method: 'POST', url: '/v1/invites/redeem', headers: auth(user), payload: { code } });
const requestFriend = (sender: User, recipientActorId: string, note?: string) => app.inject({
  method: 'POST', url: '/v1/friend-requests', headers: auth(sender), payload: { recipientActorId, note },
});
const decide = (user: User, id: string, decision: string) => app.inject({
  method: 'POST', url: `/v1/friend-requests/${id}/decision`, headers: auth(user), payload: { decision },
});
const block = (user: User, peer: User) => app.inject({
  method: 'POST', url: `/v1/actors/${peer.actorId}/block`, headers: auth(user), payload: {},
});
const unblock = (user: User, peer: User) => app.inject({
  method: 'DELETE', url: `/v1/actors/${peer.actorId}/block`, headers: auth(user),
});
async function seedRelationship(state: 'accepted' | 'blocked' | 'deleted', peer = b, reverse = false) {
  const [actorAId, actorBId] = [a.actorId, peer.actorId].sort();
  const id = newId<string>();
  await db.insert(relationships).values({
    id, actorAId: reverse ? actorBId! : actorAId!, actorBId: reverse ? actorAId! : actorBId!,
    socialGraphId: a.graphId, initiatedBy: a.actorId, state,
  });
  return id;
}
async function readStatus(id: string) {
  const [row] = await db.select().from(friendRequests).where(eq(friendRequests.id, id));
  return row?.status;
}
async function eventsOf(type: string) {
  return db.select().from(worldEvents).where(eq(worldEvents.type, type));
}

/** Open a real overlapping write window on PostgreSQL; PGlite serializes it. */
async function delayWrites(table: 'relationships' | 'contact_invites' | 'friend_requests') {
  await pg.exec(`
    CREATE FUNCTION delay_social_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.15); RETURN NEW; END $$;
    CREATE TRIGGER delay_social_write BEFORE INSERT OR UPDATE ON ${table}
    FOR EACH ROW EXECUTE FUNCTION delay_social_write();
  `);
}

describe('contact consistency through the registered production routes', () => {
  it('consumes one invite with exactly one redeemer under contention, including retries', async () => {
    const c = await createHuman(a.graphId);
    const { id, code } = await invite();
    await delayWrites('contact_invites');
    const [first, second] = await Promise.all([redeem(b, code), redeem(c, code)]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    const winner = first.statusCode === 200 ? b : c;
    const loser = winner === b ? c : b;
    const [row] = await db.select().from(contactInvites).where(eq(contactInvites.id, id));
    expect(row).toMatchObject({ status: 'accepted', acceptedByActorId: winner.actorId });
    const rels = await db.select().from(relationships);
    expect(rels).toHaveLength(1);
    expect(rels[0]?.id).toBe(row?.relationshipId);
    expect((await redeem(winner, code)).json()).toEqual({ relationshipId: row?.relationshipId, idempotent: true });
    expect((await redeem(loser, code)).statusCode).toBe(409);
    expect(await eventsOf('friendship_requested')).toHaveLength(1);
    expect(await eventsOf('friendship_accepted')).toHaveLength(1);
  });

  it('concurrent same-user redemption and a revoke race produce stable receipts', async () => {
    const same = await invite();
    await delayWrites('contact_invites');
    const duplicate = await Promise.all([redeem(b, same.code), redeem(b, same.code)]);
    expect(duplicate.map(r => r.statusCode)).toEqual([200, 200]);
    expect(duplicate.map(r => r.json().idempotent).sort()).toEqual([false, true]);
    expect(duplicate[0]?.json().relationshipId).toBe(duplicate[1]?.json().relationshipId);

    const c = await createHuman(a.graphId);
    const next = await invite();
    const [redeemed, revoked] = await Promise.all([
      redeem(c, next.code),
      app.inject({ method: 'DELETE', url: `/v1/invites/${next.id}`, headers: auth(a) }),
    ]);
    const [row] = await db.select().from(contactInvites).where(eq(contactInvites.id, next.id));
    if (redeemed.statusCode === 200) {
      expect(revoked.statusCode).toBe(404);
      expect(row).toMatchObject({ status: 'accepted', acceptedByActorId: c.actorId, relationshipId: redeemed.json().relationshipId });
    } else {
      expect([redeemed.statusCode, revoked.statusCode]).toEqual([409, 200]);
      expect(row).toMatchObject({ status: 'revoked', acceptedByActorId: null, relationshipId: null });
    }
    expect(await db.select().from(relationships)).toHaveLength(redeemed.statusCode === 200 ? 2 : 1);
  });

  it('two independent invite codes for the same pair resolve a single relationship', async () => {
    const first = await invite();
    const second = await invite(b);
    await delayWrites('relationships');
    const results = await Promise.all([redeem(b, first.code), redeem(a, second.code)]);
    expect(results.map(r => r.statusCode)).toEqual([200, 200]);
    const ids = results.map(r => r.json().relationshipId);
    expect(ids[0]).toBe(ids[1]);
    expect(await db.select().from(relationships)).toHaveLength(1);
    expect((await db.select().from(contactInvites)).every(row => row.status === 'accepted' && row.relationshipId === ids[0])).toBe(true);
  });

  it('redeeming a fresh invite revives the retained relationship, including a legacy reversed pair', async () => {
    const relationshipId = await seedRelationship('deleted', b, true);
    const { code } = await invite();
    const result = await redeem(b, code);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ relationshipId, idempotent: false });
    expect(await db.select().from(relationships)).toMatchObject([{ id: relationshipId, state: 'accepted' }]);
  });

  it('cross-graph invite creates a relationship usable by either participant and syncs only to them', async () => {
    const other = await seedSocialGraph(db);
    const cross: User = { actorId: other.humanActorId, graphId: other.graphId, token: (await issueTokens(db as unknown as Database, other.accountId)).accessToken };
    const { code } = await invite();
    const result = await redeem(cross, code);
    expect(result.statusCode).toBe(200);
    const relationshipId = result.json().relationshipId;
    const list = await app.inject({ method: 'GET', url: '/v1/relationships', headers: auth(cross) });
    expect(list.json().items).toMatchObject([{ id: relationshipId, state: 'accepted' }]);
    const delta = await app.inject({ method: 'GET', url: '/v1/sync', headers: auth(cross) });
    expect(delta.json().upserts.map((entry: { payload: { type: string } }) => entry.payload.type)).toEqual(expect.arrayContaining(['friendship_requested', 'friendship_accepted']));
    const outsider = await app.inject({ method: 'GET', url: '/v1/sync', headers: auth(b) });
    expect(outsider.json().upserts).toHaveLength(0);
    const deleted = await app.inject({ method: 'POST', url: `/v1/relationships/${relationshipId.toUpperCase()}/decision`, headers: auth(cross), payload: { action: 'delete' } });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().state).toBe('deleted');
  });

  it('concurrent opposing requests create one pending row, and terminal history never suppresses a new request', async () => {
    const [first, second] = await Promise.all([requestFriend(a, b.actorId), requestFriend(b, a.actorId)]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 201]);
    const id = first.json().id;
    expect(second.json().id).toBe(id);
    const [row] = await db.select().from(friendRequests);
    expect(await db.select().from(friendRequests)).toHaveLength(1);
    const recipient = row?.recipientActorId === a.actorId ? a : b;
    expect((await decide(recipient, id, 'declined')).statusCode).toBe(200);
    const fresh = await requestFriend(a, b.actorId);
    expect(fresh.statusCode).toBe(201);
    expect(fresh.json().id).not.toBe(id);
    expect(await readStatus(id)).toBe('declined');
    expect(await readStatus(fresh.json().id)).toBe('pending');
  });

  it('accept and decline are first-writer-wins; both responses describe one persisted decision', async () => {
    const id = await seedFriendRequest(db, a.actorId, b.actorId);
    await delayWrites('friend_requests');
    const responses = await Promise.all([decide(b, id, 'accepted'), decide(b, id, 'declined')]);
    expect(responses.map(r => r.statusCode)).toEqual([200, 200]);
    const status = await readStatus(id);
    expect(responses.every(r => r.json().status === status)).toBe(true);
    const decisions = (await db.select().from(worldEvents)).filter(row => ['friendship_accepted', 'friendship_declined'].includes(row.type));
    expect(decisions).toHaveLength(1);
    const rels = await db.select().from(relationships);
    expect(rels.length).toBe(status === 'accepted' ? 1 : 0);
  });

  it('expired request cannot become an accepted relationship; the next request gets a new receipt', async () => {
    const expired = await seedFriendRequest(db, a.actorId, b.actorId, { expiresAt: new Date(Date.now() - 60_000) });
    const decision = await decide(b, expired, 'accepted');
    expect(decision.statusCode).toBe(200);
    expect(decision.json().status).toBe('expired');
    expect(await readStatus(expired)).toBe('expired');
    expect(await db.select().from(relationships)).toHaveLength(0);
    const fresh = await requestFriend(a, b.actorId);
    expect(fresh.statusCode).toBe(201);
    expect(fresh.json().id).not.toBe(expired);
  });

  it('re-friending retires legacy unsent proactive work, without rewriting a prior sent receipt', async () => {
    await seedRelationship('deleted');
    const [legacyId, sentId] = [newId<string>(), newId<string>()];
    await db.insert(proactiveIntents).values([legacyId, sentId].map((id, index) => ({
      id, sourceActorId: a.actorId, targetActorId: b.actorId, sourceEventId: newId<string>(),
      notBefore: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 60_000),
      reason: 'legacy queued before renewed consent', desiredEffect: 'fixture',
      dedupeKey: `legacy-${id}`, status: index === 0 ? 'pending' as const : 'sent' as const,
    })));
    const fresh = await requestFriend(a, b.actorId);
    expect(fresh.statusCode).toBe(201);
    expect((await decide(b, fresh.json().id, 'accepted')).json().status).toBe('accepted');
    const rows = await db.select().from(proactiveIntents);
    expect(rows.find(row => row.id === legacyId)).toMatchObject({ status: 'cancelled', claimToken: null });
    expect(rows.find(row => row.id === sentId)).toMatchObject({ status: 'sent' });
  });

  it('manual acceptance restores a retained deleted friendship instead of returning a false receipt', async () => {
    const relationshipId = await seedRelationship('deleted');
    const requestId = await seedFriendRequest(db, b.actorId, a.actorId);
    expect((await decide(a, requestId, 'accepted')).json().status).toBe('accepted');
    expect(await db.select().from(relationships)).toMatchObject([{ id: relationshipId, state: 'accepted' }]);
  });

  it('a blocked peer cannot unblock the blocker, even via the alternate decision route', async () => {
    const relationshipId = await seedRelationship('accepted');
    expect((await block(a, b)).statusCode).toBe(200);
    expect((await unblock(b, a)).statusCode).toBe(200);
    const alternate = await app.inject({ method: 'POST', url: `/v1/relationships/${relationshipId}/decision`, headers: auth(b), payload: { action: 'unblock' } });
    expect(alternate.statusCode).toBe(200);
    expect(alternate.json().state).toBe('blocked');
    expect(await db.select().from(relationships)).toMatchObject([{ state: 'blocked' }]);
    // Both may independently block; the last outstanding block wins.
    expect((await block(b, a)).statusCode).toBe(200);
    expect((await unblock(a, b)).statusCode).toBe(200);
    expect(await db.select().from(relationships)).toMatchObject([{ state: 'blocked' }]);
    expect((await unblock(b, a)).statusCode).toBe(200);
    expect(await db.select().from(relationships)).toMatchObject([{ state: 'deleted' }]);
    expect(await eventsOf('actor_blocked')).toHaveLength(2);
  });

  it('simultaneous blocking and request acceptance serialize; independent blocks survive repeated cycles', async () => {
    const requestId = await seedFriendRequest(db, a.actorId, b.actorId);
    await delayWrites('relationships');
    const [decision, blocked] = await Promise.all([decide(b, requestId, 'accepted'), block(a, b)]);
    expect([decision.statusCode, blocked.statusCode]).toEqual([200, 200]);
    expect(['accepted', 'cancelled']).toContain(decision.json().status);
    expect(await db.select().from(relationships)).toMatchObject([{ state: 'blocked' }]);
    expect((await requestFriend(b, a.actorId)).statusCode).toBe(403);

    expect((await unblock(a, b)).json()).toMatchObject({ idempotent: false });
    expect((await block(a, b)).statusCode).toBe(200);
    expect((await unblock(a, b)).json()).toMatchObject({ idempotent: false });
    expect(await db.select().from(relationships)).toMatchObject([{ state: 'deleted' }]);
    expect(await eventsOf('actor_blocked')).toHaveLength(2);
    expect(await eventsOf('relationship_changed')).toHaveLength(2);
    expect((await unblock(a, b)).json()).toMatchObject({ idempotent: true });
  });

  it('a block prevents acceptance of an outstanding request and subsequent DM writes while preserving prior history', async () => {
    const relationshipId = await seedRelationship('accepted');
    const conversation = await app.inject({ method: 'POST', url: '/v1/conversations', headers: auth(a), payload: { type: 'direct', inviteeActorIds: [b.actorId] } });
    expect(conversation.statusCode).toBe(201);
    const url = `/v1/conversations/${conversation.json().id}/messages`;
    const send = (user: User, clientIdempotencyKey: string) => app.inject({ method: 'POST', url, headers: auth(user), payload: { content: 'hello', clientIdempotencyKey } });
    const first = await send(a, 'before-block-1');
    expect(first.statusCode).toBe(201);
    const pending = await seedFriendRequest(db, b.actorId, a.actorId);
    expect((await block(a, b)).statusCode).toBe(200);
    const decision = await decide(a, pending, 'accepted');
    expect(decision.json().status).not.toBe('accepted');
    expect(await readStatus(pending)).not.toBe('accepted');
    expect((await send(b, 'after-block-1')).statusCode).toBe(403);
    expect((await send(a, 'after-block-2')).statusCode).toBe(403);
    const replay = await send(a, 'before-block-1');
    expect(replay.json()).toEqual(first.json());
    const history = await app.inject({ method: 'GET', url, headers: auth(a) });
    expect(history.json().items).toHaveLength(1);
    expect(await db.select().from(relationships)).toMatchObject([{ id: relationshipId, state: 'blocked' }]);
  });

  it('account exports preserve both participants and never expose the peer’s private contact controls', async () => {
    const relationshipId = await seedRelationship('accepted');
    const requestId = await seedFriendRequest(db, b.actorId, a.actorId, { note: 'addressed introduction' });
    const outsider = await createHuman(a.graphId);
    await seedFriendRequest(db, outsider.actorId, characterId, { note: 'unrelated private introduction' });
    await db.insert(relationshipPreferences).values([
      { relationshipId, ownerActorId: a.actorId, privateRemark: 'A private contact note', allowProactiveMessage: false },
      { relationshipId, ownerActorId: b.actorId, privateRemark: 'B private contact note', allowDirectMessage: false },
    ]);
    expect((await block(b, a)).statusCode).toBe(200);

    for (const user of [a, b]) {
      const exported = await app.inject({ method: 'GET', url: '/v1/account/export', headers: auth(user) });
      expect(exported.statusCode).toBe(200);
      expect(exported.json().relationships).toMatchObject([{ id: relationshipId, state: 'blocked' }]);
      expect(exported.json().friendRequests).toMatchObject([{ id: requestId, note: 'addressed introduction' }]);
      expect(exported.json()).not.toHaveProperty('relationshipBlocks');
      expect(exported.json()).not.toHaveProperty('relationshipPreferences');
      expect(exported.body).not.toContain('private contact note');
      expect(exported.body).not.toContain('ownerActorId');
      expect(exported.body).not.toContain('unrelated private introduction');
    }
    const unrelated = await app.inject({ method: 'GET', url: '/v1/account/export', headers: auth(outsider) });
    expect(unrelated.statusCode).toBe(200);
    expect(unrelated.json().relationships).toHaveLength(0);
    expect(unrelated.body).not.toContain(relationshipId);
    expect(unrelated.body).not.toContain(requestId);
  });

  it('private remarks and existing directional consent never overwrite the other participant', async () => {
    const relationshipId = await seedRelationship('accepted');
    await db.insert(relationshipPreferences).values({ relationshipId, ownerActorId: a.actorId, privateRemark: 'A', allowProactiveMessage: false });
    const update = await app.inject({ method: 'PATCH', url: `/v1/relationships/${relationshipId}/preference`, headers: auth(b), payload: { privateRemark: 'B' } });
    expect(update.statusCode).toBe(200);
    const prefs = await db.select().from(relationshipPreferences);
    expect(prefs).toHaveLength(2);
    expect(prefs.find(row => row.ownerActorId === a.actorId)).toMatchObject({ privateRemark: 'A', allowProactiveMessage: false });
    expect(prefs.find(row => row.ownerActorId === b.actorId)).toMatchObject({ privateRemark: 'B', allowProactiveMessage: true });
  });

  it('new and legacy direct-request notes are not visible to unrelated members of the same graph', async () => {
    const c = await createHuman(a.graphId);
    const sent = await requestFriend(a, b.actorId, 'private request note');
    expect(sent.statusCode).toBe(201);
    const legacyId = newId<string>();
    await db.insert(worldEvents).values({
      id: legacyId, socialGraphId: a.graphId, actorId: a.actorId,
      type: 'friendship_requested', subjectActorIds: [b.actorId],
      payload: { note: 'legacy private note' },
      visibilityPolicy: { sender: a.actorId, recipient: b.actorId },
      idempotencyKey: `legacy-friend-request:${legacyId}`,
    });
    const delta = async (u: User) => (await app.inject({ method: 'GET', url: '/v1/sync', headers: auth(u) })).json().upserts;
    expect(await delta(c)).toHaveLength(0);
    expect(await delta(b)).toHaveLength(2);
    expect(await delta(a)).toHaveLength(2);
  });

  it('manual cancellation wins over an in-flight model and deadline expiry never creates friendship', async () => {
    const first = await seedFriendRequest(db, a.actorId, characterId);
    const result = await runCharacterInvitationTick(db as unknown as Database, new Date(), async () => {
      expect((await decide(a, first, 'cancelled')).json().status).toBe('cancelled');
      return { decision: 'accepted', reasonCode: 'stale_model', source: 'model' };
    });
    expect(result.skipped).toBe(1);
    expect(await readStatus(first)).toBe('cancelled');

    const expired = await seedFriendRequest(db, a.actorId, characterId, { expiresAt: new Date(Date.now() - 60_000) });
    const inFlight = await seedFriendRequest(db, a.actorId, characterId, { expiresAt: new Date(Date.now() + 60_000) });
    await runCharacterInvitationTick(db as unknown as Database, new Date(), async () => {
      await db.update(friendRequests).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(friendRequests.id, inFlight));
      return { decision: 'accepted', reasonCode: 'obsolete', source: 'model' };
    });
    expect(await readStatus(expired)).toBe('expired');
    expect(await readStatus(inFlight)).toBe('expired');
    expect(await db.select().from(relationships)).toHaveLength(0);
    expect(await eventsOf('friendship_accepted')).toHaveLength(0);
  });

  it('worker revalidates after the model returns and does not accept cancelled or blocked requests', async () => {
    const id = await seedFriendRequest(db, a.actorId, characterId);
    const result = await runCharacterInvitationTick(db as unknown as Database, new Date(), async () => {
      const response = await block(a, { actorId: characterId, token: '', graphId: a.graphId });
      expect(response.statusCode).toBe(200);
      return { decision: 'accepted', reasonCode: 'stale_model', source: 'model' };
    });
    expect(result.considered).toBe(1);
    expect(await readStatus(id)).not.toBe('accepted');
    expect(await db.select().from(relationships)).toMatchObject([{ state: 'blocked' }]);
    expect(await eventsOf('friendship_accepted')).toHaveLength(0);
  });
});
