import { and, asc, eq, inArray, or } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { actorIdentityLinks, actors, relationships, worldEvents } from '../../db/schema.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { newId } from '../../shared/contracts/ids.js';

export async function requireHumanActor(
  db: Database,
  actorId: string | null,
): Promise<{ actorId: string; socialGraphId: string }> {
  if (!actorId) {
    throw new ApiError(ApiErrorCodes.Forbidden, 'No actor bound to session');
  }
  const [actor] = await db
    .select()
    .from(actors)
    .where(eq(actors.id, actorId))
    .limit(1);
  if (!actor || actor.type !== 'human') {
    throw new ApiError(ApiErrorCodes.Forbidden, 'Only human actors may do this');
  }
  return { actorId: actor.id, socialGraphId: actor.socialGraphId };
}

/** Canonical actor-pair ordering (DOMAIN_ARCHITECTURE §4.7). */
export function orderedPair(
  a: string,
  b: string,
): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export async function findRelationship(
  db: Pick<Database, 'select'>,
  a: string,
  b: string,
): Promise<{ id: string; state: string } | null> {
  // actor_a/actor_b layout is not canonical on write, so match either order.
  const [row] = await db
    .select({ id: relationships.id, state: relationships.state })
    .from(relationships)
    .where(
      or(
        and(eq(relationships.actorAId, a), eq(relationships.actorBId, b)),
        and(eq(relationships.actorAId, b), eq(relationships.actorBId, a)),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Same-template identity link lookup: returns the canonical actor id for
 * `actorId` when an active link exists, else `actorId` itself. Public
 * projections (shared groups, listings) resolve through this so one
 * public identity is shown (DOMAIN_ARCHITECTURE §4.6).
 */
export async function resolveCanonicalActorId(
  db: Database,
  actorId: string,
): Promise<string> {
  const [link] = await db
    .select({ canonicalActorId: actorIdentityLinks.canonicalActorId })
    .from(actorIdentityLinks)
    .where(
      and(
        eq(actorIdentityLinks.linkedActorId, actorId),
        eq(actorIdentityLinks.status, 'active'),
      ),
    )
    .limit(1);
  return link?.canonicalActorId ?? actorId;
}

/**
 * Create the same-template identity link for two character actors when a
 * shared group contains both. Idempotent; emits one `identity_linked`
 * world event. Private relationships are never copied or merged.
 */
export async function ensureSameTemplateIdentityLink(
  db: Database,
  socialGraphId: string,
  actorAId: string,
  actorBId: string,
): Promise<{ linked: boolean; canonicalActorId: string; linkedActorId: string }> {
  if (actorAId === actorBId) {
    return { linked: false, canonicalActorId: actorAId, linkedActorId: actorBId };
  }
  // The same actor pair can be reached from multiple groups. Acquire the
  // two stable actor rows in database UUID order, then check and write in
  // one transaction. NO KEY UPDATE serializes link resolution without
  // blocking unrelated foreign-key references to these actors.
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: actors.id,
        templateId: actors.templateId,
        createdAt: actors.createdAt,
      })
      .from(actors)
      .where(inArray(actors.id, [actorAId, actorBId]))
      .orderBy(asc(actors.id))
      .for('no key update');
    const a = rows.find((r) => r.id === actorAId);
    const b = rows.find((r) => r.id === actorBId);
    if (!a || !b || !a.templateId || !b.templateId || a.templateId !== b.templateId) {
      return { linked: false, canonicalActorId: actorAId, linkedActorId: actorBId };
    }
    // Deterministic canonical: earliest created actor wins; tie-break by id.
    const [canonical, linked] =
      a.createdAt < b.createdAt || (a.createdAt.getTime() === b.createdAt.getTime() && a.id < b.id)
        ? [a, b]
        : [b, a];

    const [existing] = await tx
      .select({ id: actorIdentityLinks.id })
      .from(actorIdentityLinks)
      .where(
        and(
          eq(actorIdentityLinks.canonicalActorId, canonical.id),
          eq(actorIdentityLinks.linkedActorId, linked.id),
          eq(actorIdentityLinks.templateId, a.templateId),
          eq(actorIdentityLinks.status, 'active'),
        ),
      )
      .limit(1);
    if (existing) {
      return { linked: false, canonicalActorId: canonical.id, linkedActorId: linked.id };
    }

    const eventId = newId<string>();
    await tx.insert(actorIdentityLinks).values({
      id: newId<string>(),
      canonicalActorId: canonical.id,
      linkedActorId: linked.id,
      templateId: a.templateId!,
      createdByEventId: eventId,
      status: 'active',
      mergePolicyVersion: 'demo-v1',
    });
    await tx.insert(worldEvents).values({
      id: eventId,
      socialGraphId,
      type: 'identity_linked',
      actorId: canonical.id,
      subjectActorIds: [canonical.id, linked.id],
      payload: {
        templateId: a.templateId,
        mergePolicyVersion: 'demo-v1',
      },
      visibilityPolicy: { graph: socialGraphId },
      idempotencyKey: `identity_linked:${canonical.id}:${linked.id}`,
    });
    return { linked: true, canonicalActorId: canonical.id, linkedActorId: linked.id };
  }, { isolationLevel: 'read committed' });
}
