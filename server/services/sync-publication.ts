import { eq, isNull, sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { worldEventPublications, worldEventPublicationState, worldEvents } from '../../db/schema.js';
import { contactEventParticipant, conversationEventVisible, eventParticipantsVisible, proactiveIntentEventParticipant } from './conversation-event-visibility.js';

/** Keep authorization identical for candidate scheduling and projection.
 * A global publication position is never itself a disclosure. */
export function syncEventScope(actorId: string, graphId: string) {
  return sql`(
    ${conversationEventVisible(actorId)}
    AND ${eventParticipantsVisible(actorId)}
    AND (${worldEvents.conversationId} IS NOT NULL OR ${worldEvents.socialGraphId} = ${graphId}
      OR ${contactEventParticipant(actorId)} OR ${proactiveIntentEventParticipant(actorId)})
  )`;
}

// Bound per-poll writes even after a long idle period. An additional
// caller-visible page prevents unrelated global backlog from stalling that
// reader, and cannot change the authorization of the later projection.
export const SYNC_PUBLICATION_BATCH = 1024;

export async function publishSyncEvents(db: Database, actorId: string, graphId: string, limit: number) {
  // Avoid a global writer lock on the normal caught-up polling path. A
  // concurrent writer committing after this check is eligible next time;
  // it can never be published below an already delivered position.
  const [pending] = await db.select({ id: worldEventPublications.eventId })
    .from(worldEventPublications).where(isNull(worldEventPublications.position)).limit(1);
  if (!pending) return;

  await db.transaction(async tx => {
    // Only publishers acquire this lock. Writers enqueue NULL positions via
    // a transactional trigger and remain independent of sync/other writers.
    const [state] = await tx.select().from(worldEventPublicationState)
      .where(eq(worldEventPublicationState.id, 1)).for('update');
    if (!state) throw new Error('Sync publication state unavailable');

    const oldHighWater = state.lastPosition.toString();
    await tx.execute(sql`
      WITH global_pending AS MATERIALIZED (
        SELECT publication.event_id, publication.occurred_at
        FROM world_event_publications publication
        WHERE publication.position IS NULL
        ORDER BY publication.occurred_at, publication.event_id
        LIMIT ${SYNC_PUBLICATION_BATCH}
      ), visible_pending AS MATERIALIZED (
        SELECT publication.event_id, publication.occurred_at
        FROM world_event_publications publication
        JOIN world_events ON world_events.id = publication.event_id
        WHERE publication.position IS NULL
          AND (SELECT count(*) FROM global_pending) = ${SYNC_PUBLICATION_BATCH}
          AND NOT EXISTS (SELECT 1 FROM global_pending earlier WHERE earlier.event_id = publication.event_id)
          AND ${syncEventScope(actorId, graphId)}
        ORDER BY publication.occurred_at, publication.event_id
        LIMIT ${limit + 1}
      ), ordered AS MATERIALIZED (
        SELECT event_id, row_number() OVER (ORDER BY occurred_at, event_id) AS ordinal
        FROM (
          SELECT * FROM global_pending
          UNION ALL SELECT * FROM visible_pending
        ) chosen
      ), published AS (
        UPDATE world_event_publications publication
        SET position = ${oldHighWater}::bigint + ordered.ordinal
        FROM ordered
        WHERE publication.event_id = ordered.event_id AND publication.position IS NULL
        RETURNING publication.position
      )
      UPDATE world_event_publication_state
      SET last_position = (SELECT max(position) FROM published)
      WHERE id = 1 AND EXISTS (SELECT 1 FROM published)
    `);
  }, { isolationLevel: 'read committed' });
}
