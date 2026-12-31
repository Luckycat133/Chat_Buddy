CREATE TABLE "world_event_publication_state" (
	"id" integer PRIMARY KEY NOT NULL,
	"epoch" uuid DEFAULT gen_random_uuid() NOT NULL,
	"last_position" bigint NOT NULL,
	"legacy_cutover_position" bigint NOT NULL,
	CONSTRAINT "world_event_publication_state_singleton" CHECK ("world_event_publication_state"."id" = 1),
	CONSTRAINT "world_event_publication_state_range" CHECK (
    "world_event_publication_state"."legacy_cutover_position" >= 0 AND "world_event_publication_state"."last_position" >= "world_event_publication_state"."legacy_cutover_position")
);
--> statement-breakpoint
CREATE TABLE "world_event_publications" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"position" bigint,
	CONSTRAINT "world_event_publications_positive" CHECK ("world_event_publications"."position" > 0)
);
--> statement-breakpoint
ALTER TABLE "world_event_publications" ADD CONSTRAINT "world_event_publications_event_id_world_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."world_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "world_event_publications_position_idx" ON "world_event_publications" USING btree ("position");--> statement-breakpoint
CREATE INDEX "world_event_publications_pending_idx" ON "world_event_publications" USING btree ("occurred_at","event_id") WHERE "world_event_publications"."position" IS NULL;--> statement-breakpoint
CREATE INDEX "world_event_publications_legacy_order_idx" ON "world_event_publications" USING btree ("occurred_at","event_id");
--> statement-breakpoint
-- Keep the historical sort order for pre-upgrade time cursors. The lock
-- covers both the backfill and trigger installation so no concurrent
-- event writer can slip through between them.
LOCK TABLE public.world_events IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO public.world_event_publications (event_id, occurred_at, position)
SELECT id, occurred_at, row_number() OVER (ORDER BY occurred_at, id)
FROM public.world_events;
--> statement-breakpoint
INSERT INTO public.world_event_publication_state (id, last_position, legacy_cutover_position)
SELECT 1, coalesce(max(position), 0), coalesce(max(position), 0)
FROM public.world_event_publications;
--> statement-breakpoint
-- Enqueue atomically, but never allocate publication positions in event
-- writer transactions. Allocation order is not commit order.
CREATE FUNCTION public.enqueue_world_event_publication() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
BEGIN
    INSERT INTO public.world_event_publications (event_id, occurred_at)
    VALUES (NEW.id, NEW.occurred_at);
    RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE TRIGGER world_events_enqueue_publication
AFTER INSERT ON public.world_events
FOR EACH ROW EXECUTE FUNCTION public.enqueue_world_event_publication();
