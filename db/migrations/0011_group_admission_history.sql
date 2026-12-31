-- No historical cutoffs are invented. Existing memberships remain NULL and
-- use the compatible timestamp rule, with actual conflicting receipts denied.
-- Deploy only once all conversation writers honor the shared admission lock.
ALTER TABLE "conversation_members" ADD COLUMN "history_after_sequence" integer;--> statement-breakpoint
CREATE INDEX "world_events_message_receipt_idx" ON "world_events" USING btree ("conversation_id","actor_id",left("payload"->>'messageId', 36),"occurred_at") WHERE "world_events"."type" IN ('message_sent', 'proactive_message_sent');--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_history_boundary" CHECK ("conversation_members"."history_after_sequence" >= -1);
