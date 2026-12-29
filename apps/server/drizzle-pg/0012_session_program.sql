ALTER TABLE "conversation_agent_settings" ADD COLUMN "program" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "conversation_agent_settings" ADD COLUMN "program_choices" jsonb;