ALTER TABLE "gateways" ADD COLUMN "update_queued_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "gateways" ADD COLUMN "update_queued_by" uuid;--> statement-breakpoint
ALTER TABLE "gateways" ADD COLUMN "update_sent_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "gateways" ADD COLUMN "update_target" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runner_tokens" ADD COLUMN "update_sent_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "runner_tokens" ADD COLUMN "update_target" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "gateways" ADD CONSTRAINT "gateways_org_id_update_queued_by_users_org_id_id_fk" FOREIGN KEY ("org_id","update_queued_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;