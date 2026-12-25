-- 조직의 테이블 모두에 RLS 를 켠다. 새 테이블은 그것을 만드는 마이그레이션에서 같은 함수를 부른다
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'agent_sessions',
    'agents',
    'approvals',
    'attachments',
    'automations',
    'bridge_tokens',
    'channel_members',
    'channels',
    'component_interactions',
    'conversation_agent_settings',
    'conversation_agents',
    'conversation_reads',
    'conversations',
    'delegation_members',
    'delegations',
    'gateways',
    'invites',
    'memberships',
    'message_reactions',
    'messages',
    'ops_events',
    'personal_tokens',
    'run_events',
    'runner_projects',
    'runner_settings',
    'runner_tokens',
    'runs',
    'subsession_agents',
    'user_session_layouts',
    'user_sidebar_layouts',
    'users',
    'workspaces'
  ] LOOP
    PERFORM core.enable_tenant_rls(format('public.%I', t)::regclass);
  END LOOP;
END
$$;
--> statement-breakpoint
-- 검색. RLS 가 걸린 테이블에서 LIKE 는 색인의 조건이 되지 못한다(정책보다 먼저 돌아도 안전하다는 표시가 없다) — 결과는 맞지만 조직의 글을
-- 모두 읽는다. 그래서 색인을 쓰는 질의만 RLS 를 거치지 않는 함수 하나에 두고, 그 안에서 조직을 직접 건다
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gin;
--> statement-breakpoint
-- 찾을 글 — 본문과 첨부 이름을 소문자로. 둘 사이는 본문에 없는 글자로 막아 걸쳐 찾히지 않게 한다. ICU 를 쓰는 까닭은 DB 의 로캘이 C 여도
-- 영문 밖의 대소문자(É, Я)를 같게 보기 위해서다
CREATE FUNCTION public.message_search_text(body text, attachments jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT lower((body || chr(1) || coalesce(
    (SELECT string_agg(a.value ->> 'name', ' ' ORDER BY a.ordinality) FROM jsonb_array_elements(attachments) WITH ORDINALITY a), ''
  )) COLLATE "und-x-icu") COLLATE "C"
$$;
--> statement-breakpoint
CREATE INDEX "messages_search" ON "messages"
  USING gin ("org_id", public.message_search_text("body_md", "attachments_json") gin_trgm_ops)
  WHERE "kind" = 'normal';
--> statement-breakpoint
-- 검색어(OR) 가운데 하나라도 든 글의 id 와 점수. 조직은 인자로 받지 않는다 — withTenant 밖에서 부르면 0건이다. 본문과 읽기 권한은 부르는
-- 쪽이 RLS 가 걸린 messages 와 이어 확인한다. channels 는 읽을 수 있는 채널 — 쪽을 나누기 전에 거르려고 받는다.
-- 점수는 SQLite FTS5 의 bm25 와 같은 식이다(작을수록 위). 평균 길이는 찾힌 글의 평균으로, idf 는 1 로 어림한다
CREATE FUNCTION public.search_message_ids(needles text[], channels uuid[])
RETURNS TABLE (id uuid, rank double precision)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH n AS (
    SELECT DISTINCT lower(x COLLATE "und-x-icu") COLLATE "C" AS needle FROM unnest(needles) x WHERE x <> ''
  ), hits AS (
    SELECT m.id, length(m.txt) AS len,
      (length(m.txt) - length(replace(m.txt, n.needle, '')))::double precision / length(n.needle) AS tf
    FROM n CROSS JOIN LATERAL (
      SELECT s.id, public.message_search_text(s.body_md, s.attachments_json) AS txt
      FROM public.messages s
      WHERE s.org_id = NULLIF(current_setting('app.org_id', true), '')::uuid
        AND s.kind = 'normal'
        AND s.channel_id = ANY (channels)
        AND public.message_search_text(s.body_md, s.attachments_json)
          LIKE '%' || replace(replace(replace(n.needle, '\', '\\'), '%', '\%'), '_', '\_') || '%'
    ) m
  ), avg_len AS (
    SELECT avg(len)::double precision AS v FROM hits
  )
  SELECT h.id, -sum(h.tf * 2.2 / (h.tf + 1.2 * (0.25 + 0.75 * h.len / a.v)))
  FROM hits h CROSS JOIN avg_len a
  GROUP BY h.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.search_message_ids(text[], uuid[]) FROM PUBLIC;
--> statement-breakpoint
-- roles 모드에서만 소유자를 바꾼다. single 모드에는 우회하는 역할이 없어 정책을 거치는 느린 길로 돈다 — 결과는 같다
DO $$
BEGIN
  IF (SELECT mode FROM core.db_mode) = 'roles' THEN
    GRANT EXECUTE ON FUNCTION public.search_message_ids(text[], uuid[]) TO app_user;
    -- 소유자를 넘기려면 새 소유자가 그 스키마에 만들 수 있어야 한다(슈퍼유저가 아닐 때)
    GRANT USAGE, CREATE ON SCHEMA public TO app_system;
    ALTER FUNCTION public.search_message_ids(text[], uuid[]) OWNER TO app_system;
    REVOKE CREATE ON SCHEMA public FROM app_system;
  END IF;
END
$$;
--> statement-breakpoint
-- SQLite 옮기기(src/sqlite-import)는 로그인과 기기까지 한 트랜잭션에 넣고 다시 읽어 견준다. withSystem 이 쓰는 역할에 그만큼만 준다
DO $$
BEGIN
  IF (SELECT mode FROM core.db_mode) = 'roles' THEN
    GRANT SELECT, INSERT, DELETE ON public."user", public.session, public.account, public.verification,
      public.push_subscriptions, public.push_devices, public.sqlite_import TO app_system;
    GRANT UPDATE ON SEQUENCE public.message_reactions_position_seq TO app_system;
  END IF;
END
$$;
