ALTER TABLE "push_devices" ALTER COLUMN "session_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ALTER COLUMN "session_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "push_devices" ADD COLUMN "login_session_id" uuid;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD COLUMN "login_session_id" uuid;--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_login_session_id_session_id_fk" FOREIGN KEY ("login_session_id") REFERENCES "core"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_login_session_id_session_id_fk" FOREIGN KEY ("login_session_id") REFERENCES "core"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "push_devices_login_session" ON "push_devices" USING btree ("login_session_id");--> statement-breakpoint
CREATE INDEX "push_subscriptions_login_session" ON "push_subscriptions" USING btree ("login_session_id");