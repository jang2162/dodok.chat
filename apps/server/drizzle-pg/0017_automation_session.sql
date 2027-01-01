ALTER TABLE "automations" ADD COLUMN "session_json" jsonb DEFAULT '{"mode":"same"}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "automations" ADD COLUMN "session_since" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "proactive_sessions" ADD COLUMN "period" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "proactive_sessions" ADD COLUMN "since" timestamp (3) with time zone;