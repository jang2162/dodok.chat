CREATE TABLE "agent_program_sessions" (
	"org_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"program" text COLLATE "C" NOT NULL,
	"provider_session_id" text COLLATE "C",
	"prompt_revision_at_start" integer NOT NULL,
	"instructions_revision_at_start" integer NOT NULL,
	"delivered_up_to" timestamp (3) with time zone,
	"reactions_seen_at" timestamp (3) with time zone,
	"thread_replies_seen_at" timestamp (3) with time zone,
	"edits_seen_at" timestamp (3) with time zone,
	"parked_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "agent_program_sessions_org_id_session_id_program_pk" PRIMARY KEY("org_id","session_id","program")
);
--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "program" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "program" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "model" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "model_label" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "effort" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "permission_mode" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_org_id_id" UNIQUE("org_id","id");--> statement-breakpoint
ALTER TABLE "agent_program_sessions" ADD CONSTRAINT "agent_program_sessions_org_id_session_id_agent_sessions_org_id_id_fk" FOREIGN KEY ("org_id","session_id") REFERENCES "public"."agent_sessions"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
SELECT core.enable_tenant_rls('public.agent_program_sessions'::regclass);
--> statement-breakpoint
-- 지금 있는 실행과 세션의 프로그램을 에이전트의 것으로 적는다. 이 뒤로 에이전트의 프로그램이 바뀔 수 있어 지금만 맞다. 소유자에게도 정책이
-- 강제돼 있어(single 모드) 그대로 고치면 한 줄도 보이지 않는다 — 이 트랜잭션 안에서만 강제를 푼다
ALTER TABLE "agents" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "runs" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_sessions" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "runs" r SET "program" = a."program" FROM "agents" a WHERE a."org_id" = r."org_id" AND a."id" = r."agent_id" AND a."program" IS NOT NULL;--> statement-breakpoint
UPDATE "agent_sessions" s SET "program" = a."program" FROM "agents" a WHERE a."org_id" = s."org_id" AND a."id" = s."agent_id" AND a."program" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_sessions" FORCE ROW LEVEL SECURITY;
