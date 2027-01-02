import { getDbMode, MigrationError, withSystemClient } from "@sillplate/db";
import type pg from "pg";

/**
 * 0.21 까지의 로그인 표(`public."user"`, `account`)에 core 로 옮기지 않은 것이 있으면 던진다. 옮기는 코드는 0.22.0 에만 있고 이 버전의
 * 마이그레이션은 그 표를 지우므로, 무엇이든 쓰기 전에 부른다. 0.21 까지의 서버와 그 백업, 0.22.0 에서 되돌린 동안 가입하거나 비밀번호를
 * 바꾼 사람이 여기서 걸린다. **같은 조건을 마이그레이션(0020)이 표를 지우는 트랜잭션에서 한 번 더 본다 — 함께 고친다.**
 *
 * 세지 않는 것: 가입하다 끊긴 사람(`users` 행이 없다), 소유자의 달라진 비밀번호(0.21 은 뜰 때마다 `.env` 의 토큰으로 되돌린다), 0.22.0 이
 * 되돌리기 전에 잠근 비밀번호(`locked:`)
 */
export async function assertLoginsMoved(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ old: boolean; moved: boolean }>(
    `SELECT to_regclass('public."user"') IS NOT NULL AS old, to_regclass('core."user"') IS NOT NULL AS moved`,
  );
  const mode = await getDbMode(pool);
  if (!rows[0]?.old || !mode) return;
  // 조직의 표는 정책 때문에 모든 조직을 보는 역할로, 로그인의 표는 그 역할에 권한이 없어 부른 쪽의 로그인으로 읽는다
  const people = await withSystemClient(
    pool,
    async (client) => (await client.query<{ id: string }>("SELECT id FROM public.users")).rows,
    mode,
  );
  const ids = people.map((p) => p.id);
  const left = await pool.query<{ n: number }>(
    rows[0].moved
      ? `SELECT count(*)::int AS n FROM public."user" l
         LEFT JOIN public.account a ON a.user_id = l.id AND a.provider_id = 'credential'
         LEFT JOIN core."user" u ON u.id = l.id
         LEFT JOIN core.account c ON c.user_id = l.id AND c.provider_id = 'credential'
         WHERE l.id = ANY($1) AND (u.id IS NULL OR (l.email <> 'owner@dodok.local' AND NOT starts_with(a.password, 'locked:')
           AND a.password IS DISTINCT FROM regexp_replace(c.password, '^second-factor:', '')))`
      : `SELECT count(*)::int AS n FROM public."user" WHERE id = ANY($1)`,
    [ids],
  );
  const { n } = left.rows[0]!;
  if (n > 0)
    throw new MigrationError(
      `이전 로그인에서 옮기지 않은 계정이 ${n}개 있습니다. 0.22.0으로 먼저 올린 뒤 이 버전으로 올리세요. DB는 변경하지 않았습니다.`,
    );
}
