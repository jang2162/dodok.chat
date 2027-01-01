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
