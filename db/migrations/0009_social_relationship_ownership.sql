CREATE TABLE "relationship_blocks" (
	"relationship_id" uuid NOT NULL,
	"owner_actor_id" uuid NOT NULL,
	CONSTRAINT "relationship_blocks_relationship_id_owner_actor_id_pk" PRIMARY KEY("relationship_id","owner_actor_id")
);
--> statement-breakpoint
ALTER TABLE "relationship_preferences" DROP CONSTRAINT "relationship_preferences_pkey";--> statement-breakpoint
ALTER TABLE "relationship_preferences" ADD CONSTRAINT "relationship_preferences_relationship_id_owner_actor_id_pk" PRIMARY KEY("relationship_id","owner_actor_id");--> statement-breakpoint
ALTER TABLE "relationship_blocks" ADD CONSTRAINT "relationship_blocks_relationship_id_relationships_id_fk" FOREIGN KEY ("relationship_id") REFERENCES "public"."relationships"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "relationship_blocks" ADD CONSTRAINT "relationship_blocks_owner_actor_id_actors_id_fk" FOREIGN KEY ("owner_actor_id") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Retain old relationships/preferences and reconstruct block ownership only
-- from a matching, current transition that was recorded by the old API.
-- If ownership cannot be proved, preserve the block for BOTH participants
-- (fail closed). No historical events, IDs, remarks or consent are rewritten.
WITH blocked_relationships AS (
  SELECT id, actor_a_id, actor_b_id, updated_at FROM relationships WHERE state = 'blocked'
), ownership_evidence AS (
  SELECT DISTINCT r.id AS relationship_id, w.actor_id AS owner_actor_id
  FROM blocked_relationships r
  JOIN world_events w ON w.type = 'actor_blocked'
    AND w.occurred_at >= r.updated_at
    AND (
      (w.actor_id = r.actor_a_id AND w.payload->>'blockedActorId' = r.actor_b_id::text)
      OR (w.actor_id = r.actor_b_id AND w.payload->>'blockedActorId' = r.actor_a_id::text)
    )
)
INSERT INTO relationship_blocks (relationship_id, owner_actor_id)
SELECT relationship_id, owner_actor_id FROM ownership_evidence
UNION
SELECT r.id, possible.owner_actor_id
FROM blocked_relationships r
CROSS JOIN LATERAL (VALUES (r.actor_a_id), (r.actor_b_id)) AS possible(owner_actor_id)
WHERE NOT EXISTS (SELECT 1 FROM ownership_evidence e WHERE e.relationship_id = r.id);
