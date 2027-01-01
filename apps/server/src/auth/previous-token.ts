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
  /** 아직 통하는 것만. 없으면 null */
  async status(pool: pg.Pool): Promise<{ expiresAt: Date; lastUsedAt: Date | null } | null> {
    const { rows } = await pool.query<{ expiresAt: Date; lastUsedAt: Date | null }>(
      `SELECT expires_at AS "expiresAt", last_used_at AS "lastUsedAt" FROM public.previous_token
       WHERE revoked_at IS NULL AND expires_at > now()`,
    );
    return rows[0] ?? null;
  },
  async revoke(pool: pg.Pool): Promise<void> {
    await pool.query("UPDATE public.previous_token SET revoked_at = now() WHERE revoked_at IS NULL");
  },
};
