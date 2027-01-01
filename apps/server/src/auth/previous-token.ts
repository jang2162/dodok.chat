import { scrypt, timingSafeEqual } from "node:crypto";
import type pg from "pg";

/** 0.21 까지의 `LOCAL_AUTH_TOKEN` 이 스크립트에서 더 통하는 기간 */
export const PREVIOUS_TOKEN_DAYS = 90;

/** 0.21 까지 저장한 비밀번호의 꼴 — `<소금 hex>:<열쇠 hex>`. 소금은 글자 그대로 넣는다 */
export function verifyOldHash(hash: string, password: string): Promise<boolean> {
  const [salt, key] = hash.split(":");
  if (!salt || !key) return Promise.resolve(false);
  return new Promise((resolve, reject) =>
    scrypt(
      password.normalize("NFKC"),
      salt,
      64,
      { N: 16_384, r: 16, p: 1, maxmem: 128 * 16_384 * 16 * 2 },
      (err, derived) => {
        if (err) return reject(err);
        const expected = Buffer.from(key, "hex");
        resolve(expected.length === derived.length && timingSafeEqual(expected, derived));
      },
    ),
  );
}

/**
 * 옛 로컬 토큰. `migrate` 가 소유자의 계정을 처음 옮길 때 그 해시를 한 번만 적는다 — 다시 적으면 폐기한 것이 되살아난다.
 * 이 토큰으로는 스크립트 세션만 받는다. 소유자가 화면에서 먼저 폐기할 수 있다
 */
export const previousToken = {
  /** 맞고 아직 쓸 수 있으면 끝나는 때 */
  async verify(pool: pg.Pool, token: string): Promise<Date | null> {
    const { rows } = await pool.query<{ hash: string; expiresAt: Date }>(
      `SELECT hash, expires_at AS "expiresAt" FROM public.previous_token WHERE revoked_at IS NULL AND expires_at > now()`,
    );
    const row = rows[0];
    if (!row || !(await verifyOldHash(row.hash, token))) return null;
    await pool.query("UPDATE public.previous_token SET last_used_at = now()");
    return row.expiresAt;
  },
  /** 로컬 토큰을 쓰던 서버인가 — 폐기하거나 기한이 지나도 그대로다 */
  async known(pool: pg.Pool): Promise<boolean> {
    return (await pool.query("SELECT FROM public.previous_token")).rows.length > 0;
  },
  /**
   * `usable` 은 아직 스크립트에서 통하는 것(없으면 null), `isPassword` 는 소유자의 비밀번호가 아직 그 값인가 — 옮긴 해시를 그대로 둔
   * 동안은 글자가 같다. 2단계 인증을 켜면 로그인 패키지가 그 앞에 표시를 붙인다
   */
  async status(
    pool: pg.Pool,
    ownerId: string,
  ): Promise<{ usable: { expiresAt: Date; lastUsedAt: Date | null } | null; isPassword: boolean }> {
    const { rows } = await pool.query<{
      expiresAt: Date;
      lastUsedAt: Date | null;
      usable: boolean;
      isPassword: boolean;
    }>(
      `SELECT p.expires_at AS "expiresAt", p.last_used_at AS "lastUsedAt",
         p.revoked_at IS NULL AND p.expires_at > now() AS usable,
         EXISTS (SELECT FROM core.account a
           WHERE a.user_id = $1 AND a.provider_id = 'credential'
             AND a.password IN (p.hash, 'second-factor:' || p.hash)) AS "isPassword"
       FROM public.previous_token p`,
      [ownerId],
    );
    const row = rows[0];
    if (!row) return { usable: null, isPassword: false };
    const { expiresAt, lastUsedAt, usable, isPassword } = row;
    return { usable: usable ? { expiresAt, lastUsedAt } : null, isPassword };
  },
  async revoke(pool: pg.Pool): Promise<void> {
    await pool.query("UPDATE public.previous_token SET revoked_at = now() WHERE revoked_at IS NULL");
  },
};
