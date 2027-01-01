import { randomBytes, scryptSync } from "node:crypto";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { adoptLogins } from "../../src/accounts/adopt";
import { OWNER_EMAIL } from "../../src/accounts/owner-email";
import { DEFAULT_ORG_ID } from "../../src/default-org";

const hashes = new Map<string, string>();
/** 0.21 이 저장하던 꼴. 느려서 같은 값은 한 번만 만든다 */
export function oldHash(password: string): string {
  const known = hashes.get(password);
  if (known) return known;
  const salt = randomBytes(16).toString("hex");
  const key = scryptSync(password, salt, 64, { N: 16_384, r: 16, p: 1, maxmem: 128 * 16_384 * 16 * 2 });
  const hash = `${salt}:${key.toString("hex")}`;
  hashes.set(password, hash);
  return hash;
}

/**
 * 옮겨 온 DB 의 소유자가 `token` 을 쓰던 것으로 한다 — `migrate` 뒤, 앱을 띄우기 전에 부른다. 표본의 소유자는 자기 토큰을 가진 채 옮겨지고,
 * 0.21 까지처럼 뜰 때 `.env` 의 값으로 바뀌지 않는다
 */
export async function ownerUses(admin: pg.Pool, token: string): Promise<void> {
  for (const text of [
    "UPDATE public.account SET password = $1 WHERE user_id IN (SELECT user_id FROM memberships WHERE role = 'owner')",
    "UPDATE core.account SET password = $1 WHERE user_id IN (SELECT user_id FROM memberships WHERE role = 'owner')",
    "UPDATE previous_token SET hash = $1",
  ]) {
    const { rowCount } = await admin.query(text, [oldHash(token)]);
    if (rowCount !== 1) throw new Error(`소유자의 로그인이 하나가 아니다(${rowCount}): ${text}`);
  }
}

/**
 * 0.21 에서 올린 서버처럼 소유자를 넣는다 — 앱을 띄우기 전에 부른다. 소유자의 비밀번호는 `token` 이고, 그 값은 옛 로컬 토큰으로도 통한다.
 * 이미 소유자가 있으면(재부팅을 재는 시험) 아무것도 하지 않는다. `admin` 은 정책을 거치지 않는 주소다
 */
export async function seedOwner(
  admin: string,
  { token, handle = "owner" }: { token: string; handle?: string },
): Promise<void> {
  const pool = new pg.Pool({ connectionString: admin, max: 2 });
  try {
    const found = await pool.query("SELECT 1 FROM memberships WHERE role = 'owner'");
    if (found.rows.length > 0) return;
    const id = uuidv7();
    await pool.query(
      `INSERT INTO public."user" (id, name, email, email_verified, created_at, updated_at) VALUES ($1, $2, $3, true, now(), now())`,
      [id, handle, OWNER_EMAIL],
    );
    await pool.query(
      `INSERT INTO public.account (id, account_id, provider_id, user_id, password, created_at, updated_at)
       VALUES ($1, $2::text, 'credential', $2::uuid, $3, now(), now())`,
      [uuidv7(), id, oldHash(token)],
    );
    await pool.query(
      "INSERT INTO workspaces (org_id, name, created_at) VALUES ($1, 'dodok', now()) ON CONFLICT DO NOTHING",
      [DEFAULT_ORG_ID],
    );
    await pool.query(
      `INSERT INTO users (org_id, id, handle, display_name, email, auth_provider, created_at)
       VALUES ($1, $2, $3, $3, $4, 'local', now())`,
      [DEFAULT_ORG_ID, id, handle, OWNER_EMAIL],
    );
    await pool.query("INSERT INTO memberships (id, org_id, user_id, role) VALUES ($1, $2, $3, 'owner')", [
      uuidv7(),
      DEFAULT_ORG_ID,
      id,
    ]);
    await adoptLogins(pool, () => {});
  } finally {
    await pool.end();
  }
}
