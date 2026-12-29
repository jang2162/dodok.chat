CREATE TABLE "message_surfaces" (
	"org_id" uuid NOT NULL,
	"id" text COLLATE "C" NOT NULL,
	"message_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"catalog_id" text COLLATE "C" NOT NULL,
	"components_json" jsonb NOT NULL,
	"data_model_json" jsonb NOT NULL,
	"policy_json" jsonb NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"consumed_json" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"components_revision" integer NOT NULL,
	"deleted_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "message_surfaces_org_id_id_pk" PRIMARY KEY("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "surface_updates" (
	"org_id" uuid NOT NULL,
	"surface_id" text COLLATE "C" NOT NULL,
	"outbound_id" text COLLATE "C" NOT NULL,
	"revision" integer NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "surface_updates_org_id_surface_id_outbound_id_pk" PRIMARY KEY("org_id","surface_id","outbound_id")
);
--> statement-breakpoint
ALTER TABLE "message_surfaces" ADD CONSTRAINT "message_surfaces_org_id_message_id_messages_org_id_id_fk" FOREIGN KEY ("org_id","message_id") REFERENCES "public"."messages"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_surfaces" ADD CONSTRAINT "message_surfaces_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "surface_updates" ADD CONSTRAINT "surface_updates_org_id_surface_id_message_surfaces_org_id_id_fk" FOREIGN KEY ("org_id","surface_id") REFERENCES "public"."message_surfaces"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "message_surfaces_message" ON "message_surfaces" USING btree ("org_id","message_id");--> statement-breakpoint
SELECT core.enable_tenant_rls('public.message_surfaces'::regclass);--> statement-breakpoint
SELECT core.enable_tenant_rls('public.surface_updates'::regclass);
