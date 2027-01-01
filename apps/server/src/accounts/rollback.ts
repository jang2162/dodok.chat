import type pg from "pg";
import { OWNER_EMAIL } from "./owner-email";

/**
 * 앞 버전(0.21 까지)은 비밀번호만 보고 들인다. 되돌리기 전에 2단계 인증을 켠 사람의 옛 비밀번호 앞에 이 표시를 붙이면 앞 버전이 맞는
 * 비밀번호도 틀렸다고 본다. 되돌리기를 그만두는 버전에서 이 파일째 지운다
 */
const LOCKED = "locked:";

export const isLocked = (hash: string): boolean => hash.startsWith(LOCKED);

/** 바뀐 비밀번호를 옛 표에 적을 값(SQL) — 잠긴 사람이 그사이 비밀번호를 바꿔도 풀리지 않는다. `column` 은 지금 값, `value` 는 새 해시 */
export const keepingLock = (column: string, value: string): string =>
  `CASE WHEN starts_with(${column}, '${LOCKED}') THEN '${LOCKED}' || ${value} ELSE ${value} END`;

/**
 * 잠긴 사람의 로그인하는 이름을 돌려준다. 두 번 불러도 같다. **소유자는 잠그지 않는다** — 앞 버전은 뜰 때 소유자의 비밀번호를
 * `LOCAL_AUTH_TOKEN` 으로 되돌리므로 소용이 없고, 그래서 모두 잠겨도 소유자는 들어온다
 */
export async function lockForRollback(
  pool: pg.Pool,
): Promise<{ locked: string[]; ownerHasSecondFactor: boolean }> {
  await pool.query(
    `UPDATE public.account a SET password = $1 || a.password, updated_at = now()
     FROM core."user" u, public."user" l
     WHERE u.id = a.user_id AND l.id = a.user_id AND u.second_factor AND l.email <> $2
       AND a.provider_id = 'credential' AND NOT starts_with(a.password, $1)`,
    [LOCKED, OWNER_EMAIL],
  );
  const { rows } = await pool.query<{ username: string; owner: boolean }>(
    `SELECT u.username, l.email = $2 AS owner
     FROM core."user" u JOIN public."user" l ON l.id = u.id
     LEFT JOIN public.account a ON a.user_id = u.id AND a.provider_id = 'credential'
     WHERE starts_with(a.password, $1) OR (u.second_factor AND l.email = $2)
     ORDER BY u.username`,
    [LOCKED, OWNER_EMAIL],
  );
  return {
    locked: rows.filter((r) => !r.owner).map((r) => r.username),
    ownerHasSecondFactor: rows.some((r) => r.owner),
  };
}

/**
 * 서버가 뜰 때 푼다. `migrate` 에서 풀지 않는다 — 그동안 앞 버전이 아직 떠 있어, 풀면 그사이 비밀번호만으로 들어온다
 */
export async function unlockAfterUpgrade(pool: pg.Pool): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE public.account SET password = substr(password, $2), updated_at = now() WHERE starts_with(password, $1)`,
    [LOCKED, LOCKED.length + 1],
  );
  return rowCount ?? 0;
}
