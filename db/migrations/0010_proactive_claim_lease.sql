-- Preserve old intent rows and receipts. Unowned historical claims are
-- reconciled/fail closed by the new worker; the migration never resends them.
ALTER TABLE "proactive_intents" ADD COLUMN "claim_token" uuid;--> statement-breakpoint
ALTER TABLE "proactive_intents" ADD COLUMN "claim_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proactive_intents" ADD CONSTRAINT "proactive_intents_claim_pair" CHECK (("proactive_intents"."claim_token" IS NULL) = ("proactive_intents"."claim_expires_at" IS NULL));
