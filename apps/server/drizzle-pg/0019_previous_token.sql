CREATE TABLE "previous_token" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"hash" text COLLATE "C" NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"last_used_at" timestamp (3) with time zone,
	"revoked_at" timestamp (3) with time zone,
	CONSTRAINT "previous_token_one" CHECK ("previous_token"."id")
);
