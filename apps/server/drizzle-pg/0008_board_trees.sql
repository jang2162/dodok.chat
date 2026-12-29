ALTER TABLE "conversations" ADD COLUMN "worktree_project_id" uuid;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "origin" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "board_item_id" uuid;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "remove_requested_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "remove_ignored_key" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "tree_status_json" jsonb;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "tree_status_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "branch_deleted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "tree_ready" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "path_issue" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runner_projects" ADD COLUMN "path_checked_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_worktree_fk" FOREIGN KEY ("org_id","worktree_project_id") REFERENCES "public"."runner_projects"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_projects" ADD CONSTRAINT "runner_projects_board_item_fk" FOREIGN KEY ("org_id","board_item_id") REFERENCES "public"."board_items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversations_worktree" ON "conversations" USING btree ("org_id","worktree_project_id") WHERE worktree_project_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "runner_projects_board_item" ON "runner_projects" USING btree ("org_id","board_item_id") WHERE board_item_id IS NOT NULL;