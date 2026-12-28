CREATE TABLE "board_item_activities" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"actor_type" text COLLATE "C",
	"actor_id" uuid,
	"body_md" text COLLATE "C",
	"agent_id" uuid,
	"forced" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "board_item_activities_org_id_item_id_seq_pk" PRIMARY KEY("org_id","item_id","seq")
);
--> statement-breakpoint
CREATE TABLE "board_item_links" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"item_id" uuid NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"conversation_id" uuid,
	"document_id" uuid,
	"message_id" uuid,
	"url" text COLLATE "C",
	"title" text COLLATE "C",
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "board_item_links_target" CHECK (num_nonnulls(conversation_id, document_id, message_id, url) = 1)
);
--> statement-breakpoint
CREATE TABLE "board_items" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"board_id" uuid NOT NULL,
	"number" integer,
	"title" text COLLATE "C" NOT NULL,
	"description_md" text COLLATE "C" NOT NULL,
	"done_means" text COLLATE "C" NOT NULL,
	"status" text COLLATE "C" NOT NULL,
	"attention_reason" text COLLATE "C",
	"attention_text" text COLLATE "C",
	"assignee_type" text COLLATE "C",
	"assignee_id" uuid,
	"sponsor_user_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"content_version" integer DEFAULT 1 NOT NULL,
	"content_updated_by_type" text COLLATE "C" NOT NULL,
	"content_updated_by_id" uuid NOT NULL,
	"content_updated_at" timestamp (3) with time zone NOT NULL,
	"evidence_lost_at" timestamp (3) with time zone,
	"result_md" text COLLATE "C",
	"close_reason" text COLLATE "C",
	"forced" boolean DEFAULT false NOT NULL,
	"closed_at" timestamp (3) with time zone,
	"last_activity_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "board_items_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "boards" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"last_number" integer DEFAULT 0 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "boards_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "board_item_activities" ADD CONSTRAINT "board_item_activities_org_id_item_id_board_items_org_id_id_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."board_items"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_item_links" ADD CONSTRAINT "board_item_links_org_id_item_id_board_items_org_id_id_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."board_items"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_item_links" ADD CONSTRAINT "board_item_links_conversation_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_item_links" ADD CONSTRAINT "board_item_links_org_id_document_id_documents_org_id_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "public"."documents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_item_links" ADD CONSTRAINT "board_item_links_org_id_message_id_messages_org_id_id_fk" FOREIGN KEY ("org_id","message_id") REFERENCES "public"."messages"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_items" ADD CONSTRAINT "board_items_org_id_board_id_boards_org_id_id_fk" FOREIGN KEY ("org_id","board_id") REFERENCES "public"."boards"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_items" ADD CONSTRAINT "board_items_org_id_sponsor_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","sponsor_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "boards" ADD CONSTRAINT "boards_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "boards" ADD CONSTRAINT "boards_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "boards" ADD CONSTRAINT "boards_org_id_created_by_users_org_id_id_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_item_links_item" ON "board_item_links" USING btree ("org_id","item_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "board_item_links_conversation" ON "board_item_links" USING btree ("org_id","conversation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "board_item_links_document" ON "board_item_links" USING btree ("org_id","item_id","document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "board_items_number" ON "board_items" USING btree ("org_id","board_id","number");--> statement-breakpoint
CREATE INDEX "board_items_group" ON "board_items" USING btree ("org_id","board_id","status","last_activity_at");--> statement-breakpoint
CREATE INDEX "board_items_in_progress" ON "board_items" USING btree ("org_id","id") WHERE status = 'in_progress' AND assignee_type = 'agent';--> statement-breakpoint
CREATE UNIQUE INDEX "boards_channel" ON "boards" USING btree ("org_id","channel_id");--> statement-breakpoint
SELECT core.enable_tenant_rls('public.boards'::regclass);
--> statement-breakpoint
SELECT core.enable_tenant_rls('public.board_items'::regclass);
--> statement-breakpoint
SELECT core.enable_tenant_rls('public.board_item_links'::regclass);
--> statement-breakpoint
SELECT core.enable_tenant_rls('public.board_item_activities'::regclass);
