CREATE TABLE "document_links" (
	"org_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"token_hash" text COLLATE "C" NOT NULL,
	"token" text COLLATE "C" NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "document_links_org_id_document_id_pk" PRIMARY KEY("org_id","document_id")
);
--> statement-breakpoint
ALTER TABLE "document_links" ADD CONSTRAINT "document_links_version_fk" FOREIGN KEY ("org_id","document_id","version") REFERENCES "public"."document_versions"("org_id","document_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_links" ADD CONSTRAINT "document_links_org_id_created_by_users_org_id_id_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "document_links_token_hash" ON "document_links" USING btree ("token_hash");--> statement-breakpoint
SELECT core.enable_tenant_rls('public.document_links'::regclass);
