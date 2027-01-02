-- 0.21 까지의 로그인 표를 지운다. 계정은 0.22.0 이 core 로 옮겼고, 옮기는 코드는 그 버전에만 있다.
-- 가입과 비밀번호 변경은 core 를 먼저 쓰고 옛 표를 쓴다. 같은 차례로 잠가, 아직 떠 있는 앞 버전의 것이 끝나기를 기다린 뒤에 확인한다
LOCK TABLE "core"."user", "core"."account" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "user", "account" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
-- 소유자에게도 정책이 강제돼 있어(single 모드) 그대로 세면 사람이 한 줄도 보이지 않아 모두 옮긴 것이 된다 — 이 트랜잭션 안에서만 강제를 푼다
ALTER TABLE "users" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- src/accounts/old-logins.ts 의 assertLoginsMoved 와 같은 조건이다. 세지 않는 것의 까닭도 거기 있다
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM "public"."user" l
  LEFT JOIN "public"."account" a ON a."user_id" = l."id" AND a."provider_id" = 'credential'
  LEFT JOIN "core"."user" u ON u."id" = l."id"
  LEFT JOIN "core"."account" c ON c."user_id" = l."id" AND c."provider_id" = 'credential'
  WHERE EXISTS (SELECT FROM "public"."users" p WHERE p."id" = l."id")
    AND (u."id" IS NULL OR (l."email" <> 'owner@dodok.local' AND NOT starts_with(a."password", 'locked:')
      AND a."password" IS DISTINCT FROM regexp_replace(c."password", '^second-factor:', '')));
  IF n > 0 THEN
    RAISE EXCEPTION '이전 로그인에서 옮기지 않은 계정이 %개 있습니다. 0.22.0으로 먼저 올리세요.', n;
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "users" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- 0.22.0 에서 한 번도 열지 않은 기기 — 그 쿠키는 이제 통하지 않아 로그아웃된 기기와 같다
DELETE FROM "push_devices" WHERE "login_session_id" IS NULL;--> statement-breakpoint
DELETE FROM "push_subscriptions" WHERE "login_session_id" IS NULL;--> statement-breakpoint
ALTER TABLE "push_devices" DROP CONSTRAINT "push_devices_user_id_user_id_fk";--> statement-breakpoint
ALTER TABLE "push_subscriptions" DROP CONSTRAINT "push_subscriptions_user_id_user_id_fk";--> statement-breakpoint
ALTER TABLE "push_devices" DROP COLUMN "session_id";--> statement-breakpoint
ALTER TABLE "push_subscriptions" DROP COLUMN "session_id";--> statement-breakpoint
ALTER TABLE "push_devices" ALTER COLUMN "login_session_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ALTER COLUMN "login_session_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "core"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "core"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- CASCADE 를 붙이지 않는다. 모르는 것이 이 표를 가리키면 멈춰야 한다
DROP TABLE "session", "account", "verification", "previous_token", "user";
