import type pg from "pg";

/**
 * 옛 세션의 구독과 기기를 새 세션으로 옮긴다. 옛 칸을 비우는 것이 먼저다 — 둘 다 차 있으면 옛 세션을 지울 때(비밀번호 변경) 줄이 함께
 * 지워진다
 */
export async function rebindPush(pool: pg.Pool, oldSessionId: string, sessionId: string): Promise<void> {
  for (const table of ["push_subscriptions", "push_devices"])
    await pool.query(
      `UPDATE public.${table} SET session_id = NULL, login_session_id = $2 WHERE session_id = $1`,
      [oldSessionId, sessionId],
    );
}

/**
 * 둘 다 차 있으면 앞 버전으로 되돌린 동안 그 기기를 다시 등록한 것이다 — 앞 버전은 새 칸을 모르고 옛 칸만 적는다. 마지막에 등록한 세션만
 * 남긴다. `migrate` 가 계정을 옮기기 전에 부른다: 그사이 비밀번호가 바뀐 사람의 새 세션은 그때 지워지고, 묶여 있으면 구독도 함께 지워진다
 */
export async function keepOldBinding(pool: pg.Pool): Promise<void> {
  for (const table of ["push_subscriptions", "push_devices"])
    await pool.query(
      `UPDATE public.${table} SET login_session_id = NULL WHERE session_id IS NOT NULL AND login_session_id IS NOT NULL`,
    );
}
