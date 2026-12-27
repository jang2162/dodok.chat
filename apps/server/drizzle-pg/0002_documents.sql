CREATE TABLE "document_versions" (
	"org_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text COLLATE "C" NOT NULL,
	"format" text COLLATE "C" NOT NULL,
	"source_sha256" text COLLATE "C" NOT NULL,
	"source_size" integer NOT NULL,
	"clean_sha256" text COLLATE "C" NOT NULL,
	"clean_version" integer NOT NULL,
	"removed_json" jsonb NOT NULL,
	"author_type" text COLLATE "C" NOT NULL,
	"author_id" uuid NOT NULL,
	"run_id" uuid,
	"note" text COLLATE "C",
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "document_versions_org_id_document_id_version_pk" PRIMARY KEY("org_id","document_id","version")
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"org_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"title" text COLLATE "C" NOT NULL,
	"version" integer NOT NULL,
	"requested_by" uuid,
	"created_at" timestamp (3) with time zone NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "documents_org_id_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_org_id_document_id_documents_org_id_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "public"."documents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_org_id_conversation_id_conversations_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversations"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_versions_source" ON "document_versions" USING btree ("org_id","source_sha256");--> statement-breakpoint
CREATE INDEX "document_versions_clean" ON "document_versions" USING btree ("org_id","clean_sha256");--> statement-breakpoint
CREATE INDEX "documents_channel_updated" ON "documents" USING btree ("org_id","channel_id","updated_at");--> statement-breakpoint
CREATE INDEX "documents_updated" ON "documents" USING btree ("org_id","updated_at");--> statement-breakpoint
SELECT core.enable_tenant_rls('public.documents'::regclass);
--> statement-breakpoint
SELECT core.enable_tenant_rls('public.document_versions'::regclass);
