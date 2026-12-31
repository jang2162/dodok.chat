CREATE TABLE "proactive_sessions" (
	"org_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"key" text COLLATE "C" NOT NULL,
	"conversation_id" uuid NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "proactive_sessions_org_id_channel_id_agent_id_key_pk" PRIMARY KEY("org_id","channel_id","agent_id","key")
);
--> statement-breakpoint
ALTER TABLE "proactive_sessions" ADD CONSTRAINT "proactive_sessions_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proactive_sessions" ADD CONSTRAINT "proactive_sessions_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proactive_sessions" ADD CONSTRAINT "proactive_sessions_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
SELECT core.enable_tenant_rls('public.proactive_sessions'::regclass);
