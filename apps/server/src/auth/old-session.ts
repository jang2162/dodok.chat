import { type AuthRequest, readCookie } from "@sillplate/auth";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";

/** 0.21 까지의 로그인 쿠키. 새 로그인의 쿠키는 이름이 다르다(`dodok.session_token`) */
export const OLD_COOKIE = "dodok.session";
/** 스크립트에 내주는 값의 수명 — 0.21 까지의 로그인과 같다 */
const SCRIPT_DAYS = 30;

export type OldSession = { id: string; userId: string };

/**
 * `public.session` 의 줄로 확인하는 두 가지. 이 표는 앞 버전의 것이라 되돌리기를 그만두는 버전에서 이 파일째 지운다.
 *
 * - **옛 쿠키**: 0.21 까지 로그인한 브라우저. 새 쿠키로 바꿔 줄 때 한 번 읽는다.
 * - **스크립트 세션**: 옛 로컬 토큰으로 받는 값(auth/previous-token.ts). `Authorization` 에서만 통한다. 서명에 섞는 말이 달라 쿠키에
 *   넣어도 로그인되지 않는다 — 토큰 하나로 웹에 들어오는 길이 되면 2단계 인증을 켠 뜻이 없다.
 */
export function createOldSessions(pool: pg.Pool, secret: string) {
  const sign = (text: string) => createHmac("sha256", secret).update(text).digest("base64");
  const SCRIPT = "script:";

  async function read(value: string | undefined, prefix: string, also = ""): Promise<OldSession | null> {
    const at = value?.lastIndexOf(".") ?? -1;
    if (value === undefined || at <= 0) return null;
    const token = value.slice(0, at);
    const [given, expected] = [Buffer.from(value.slice(at + 1)), Buffer.from(sign(prefix + token))];
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const { rows } = await pool.query<OldSession>(
      `SELECT id, user_id AS "userId" FROM public.session WHERE token = $1 AND expires_at > now() ${also}`,
      [token],
    );
    return rows[0] ?? null;
  }

  return {
    pool,
    byCookie: (request: AuthRequest) => read(readCookie(request, OLD_COOKIE), ""),
    /** 토큰을 폐기하면 그것으로 받은 값도 함께 죽는다 */
    byBearer: (value: string) =>
      read(
        value,
        SCRIPT,
        "AND EXISTS (SELECT FROM public.previous_token WHERE revoked_at IS NULL AND expires_at > now())",
      ),
    /** `until` 을 넘겨 살지 않는다 */
    async openScript(userId: string, until?: Date): Promise<OldSession & { value: string }> {
      const token = randomBytes(24).toString("base64url");
      const id = randomBytes(16).toString("hex");
      const expires = new Date(Math.min(Date.now() + SCRIPT_DAYS * 86_400_000, until?.getTime() ?? Infinity));
      await pool.query(
        "INSERT INTO public.session (id, token, user_id, expires_at, created_at, updated_at) VALUES ($1, $2, $3, $4, now(), now())",
        [id, token, userId, expires],
      );
      return { id, userId, value: `${token}.${sign(SCRIPT + token)}` };
    },
    /** 지운 것의 id 를 돌려준다 — 부르는 쪽이 그 세션으로 연 소켓을 닫는다 */
    async end(id: string): Promise<string[]> {
      return ids(await pool.query("DELETE FROM public.session WHERE id = $1 RETURNING id", [id]));
    },
    async endAll(client: pg.ClientBase | pg.Pool, userId: string): Promise<string[]> {
      return ids(await client.query("DELETE FROM public.session WHERE user_id = $1 RETURNING id", [userId]));
    },
  };
}
export type OldSessions = ReturnType<typeof createOldSessions>;

const ids = ({ rows }: pg.QueryResult<{ id: string }>): string[] => rows.map((r) => r.id);
