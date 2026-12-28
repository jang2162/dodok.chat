CREATE TABLE "board_item_reads" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"last_read_activity_seq" integer NOT NULL,
	CONSTRAINT "board_item_reads_org_id_user_id_item_id_pk" PRIMARY KEY("org_id","user_id","item_id")
);
--> statement-breakpoint
CREATE TABLE "board_questions" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"item_id" uuid NOT NULL,
	"questions_json" jsonb NOT NULL,
	"answers_json" jsonb,
	"asked_to_json" jsonb NOT NULL,
	"asked_by_agent_id" uuid NOT NULL,
	"asked_by_run_id" uuid NOT NULL,
	"status" text COLLATE "C" NOT NULL,
	"answered_by" uuid,
	"answered_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "board_questions_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "board_wakes" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"board_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"status" text COLLATE "C" NOT NULL,
	"due_at" timestamp (3) with time zone NOT NULL,
	"conversation_id" uuid,
	"question_id" uuid,
	"message_id" uuid,
	"run_id" uuid,
	"started_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "board_item_links" ADD COLUMN "seen_closed_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "board_items" ADD COLUMN "waiting_on" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "board_items" ADD COLUMN "wake_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "boards" ADD COLUMN "manager_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "boards" ADD COLUMN "max_wakes_per_day" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "boards" ADD COLUMN "reads_since" timestamp (3) with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "board_item_reads" ADD CONSTRAINT "board_item_reads_org_id_item_id_board_items_org_id_id_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."board_items"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_item_reads" ADD CONSTRAINT "board_item_reads_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_questions" ADD CONSTRAINT "board_questions_org_id_item_id_board_items_org_id_id_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."board_items"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_questions" ADD CONSTRAINT "board_questions_org_id_asked_by_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","asked_by_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_questions" ADD CONSTRAINT "board_questions_org_id_asked_by_run_id_runs_org_id_id_fk" FOREIGN KEY ("org_id","asked_by_run_id") REFERENCES "public"."runs"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_questions" ADD CONSTRAINT "board_questions_org_id_answered_by_users_org_id_id_fk" FOREIGN KEY ("org_id","answered_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_wakes" ADD CONSTRAINT "board_wakes_org_id_board_id_boards_org_id_id_fk" FOREIGN KEY ("org_id","board_id") REFERENCES "public"."boards"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_wakes" ADD CONSTRAINT "board_wakes_org_id_item_id_board_items_org_id_id_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."board_items"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_wakes" ADD CONSTRAINT "board_wakes_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_wakes" ADD CONSTRAINT "board_wakes_org_id_question_id_board_questions_org_id_id_fk" FOREIGN KEY ("org_id","question_id") REFERENCES "public"."board_questions"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_wakes" ADD CONSTRAINT "board_wakes_org_id_message_id_messages_org_id_id_fk" FOREIGN KEY ("org_id","message_id") REFERENCES "public"."messages"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_wakes" ADD CONSTRAINT "board_wakes_org_id_run_id_runs_org_id_id_fk" FOREIGN KEY ("org_id","run_id") REFERENCES "public"."runs"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_item_reads_item" ON "board_item_reads" USING btree ("org_id","item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "board_questions_open" ON "board_questions" USING btree ("org_id","item_id") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "board_questions_item" ON "board_questions" USING btree ("org_id","item_id","created_at");--> statement-breakpoint
CREATE INDEX "board_wakes_due" ON "board_wakes" USING btree ("org_id","due_at") WHERE status = 'scheduled';--> statement-breakpoint
CREATE INDEX "board_wakes_item" ON "board_wakes" USING btree ("org_id","item_id","status");--> statement-breakpoint
CREATE INDEX "board_wakes_board" ON "board_wakes" USING btree ("org_id","board_id","started_at");--> statement-breakpoint
CREATE INDEX "board_wakes_message" ON "board_wakes" USING btree ("org_id","message_id");--> statement-breakpoint
CREATE INDEX "board_wakes_started" ON "board_wakes" USING btree ("org_id","run_id") WHERE status = 'started';--> statement-breakpoint
ALTER TABLE "boards" ADD CONSTRAINT "boards_org_id_manager_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","manager_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "boards_manager" ON "boards" USING btree ("org_id","manager_agent_id") WHERE manager_agent_id IS NOT NULL;--> statement-breakpoint
SELECT core.enable_tenant_rls('public.board_questions'::regclass);
--> statement-breakpoint
SELECT core.enable_tenant_rls('public.board_wakes'::regclass);
--> statement-breakpoint
SELECT core.enable_tenant_rls('public.board_item_reads'::regclass);
