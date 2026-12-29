CREATE TABLE "board_projects" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"board_id" uuid NOT NULL,
	"runner_project_id" uuid NOT NULL,
	"include_prs" boolean DEFAULT false NOT NULL,
	"added_by" uuid NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "board_projects_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_snapshots" (
	"org_id" uuid NOT NULL,
	"runner_project_id" uuid NOT NULL,
	"status_json" jsonb,
	"prs_json" jsonb,
	"fetched_at" timestamp (3) with time zone,
	"prs_fetched_at" timestamp (3) with time zone,
	"error" text COLLATE "C",
	"pr_error" text COLLATE "C",
	"tried_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "project_snapshots_org_id_runner_project_id_pk" PRIMARY KEY("org_id","runner_project_id")
);
--> statement-breakpoint
ALTER TABLE "board_wakes" ALTER COLUMN "item_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "board_item_links" ADD COLUMN "state" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "board_item_links" ADD COLUMN "checked_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "board_items" ADD COLUMN "prior_result_md" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "board_items" ADD COLUMN "origin" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "board_items" ADD COLUMN "origin_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "board_items" ADD COLUMN "origin_run_id" uuid;--> statement-breakpoint
ALTER TABLE "board_items" ADD COLUMN "origin_message_id" uuid;--> statement-breakpoint
ALTER TABLE "board_wakes" ADD COLUMN "signals_json" jsonb;--> statement-breakpoint
ALTER TABLE "boards" ADD COLUMN "self_add" text COLLATE "C" DEFAULT 'suggest' NOT NULL;--> statement-breakpoint
ALTER TABLE "boards" ADD COLUMN "scan_schedule" text COLLATE "C" DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "boards" ADD COLUMN "next_scan_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "boards" ADD COLUMN "scan_seen_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "board_projects" ADD CONSTRAINT "board_projects_org_id_board_id_boards_org_id_id_fk" FOREIGN KEY ("org_id","board_id") REFERENCES "public"."boards"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_projects" ADD CONSTRAINT "board_projects_project_fk" FOREIGN KEY ("org_id","runner_project_id") REFERENCES "public"."runner_projects"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_projects" ADD CONSTRAINT "board_projects_org_id_added_by_users_org_id_id_fk" FOREIGN KEY ("org_id","added_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_snapshots" ADD CONSTRAINT "project_snapshots_project_fk" FOREIGN KEY ("org_id","runner_project_id") REFERENCES "public"."runner_projects"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "board_projects_project" ON "board_projects" USING btree ("org_id","board_id","runner_project_id");--> statement-breakpoint
ALTER TABLE "board_items" ADD CONSTRAINT "board_items_org_id_origin_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","origin_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_items" ADD CONSTRAINT "board_items_org_id_origin_run_id_runs_org_id_id_fk" FOREIGN KEY ("org_id","origin_run_id") REFERENCES "public"."runs"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_items" ADD CONSTRAINT "board_items_org_id_origin_message_id_messages_org_id_id_fk" FOREIGN KEY ("org_id","origin_message_id") REFERENCES "public"."messages"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_items_origin_run" ON "board_items" USING btree ("org_id","origin_run_id") WHERE origin_run_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "board_items_origin_message" ON "board_items" USING btree ("org_id","origin_message_id") WHERE origin_message_id IS NOT NULL;--> statement-breakpoint
SELECT core.enable_tenant_rls('public.board_projects'::regclass);
--> statement-breakpoint
SELECT core.enable_tenant_rls('public.project_snapshots'::regclass);
