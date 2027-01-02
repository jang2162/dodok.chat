import { adoptAccounts } from "@sillplate/auth";
import { randomBytes, scryptSync } from "node:crypto";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { OWNER_EMAIL } from "../../src/accounts/owner-email";
import { DEFAULT_ORG_ID } from "../../src/default-org";

const hashes = new Map<string, string>();
/** 저장하는 비밀번호의 꼴. 느려서 같은 값은 한 번만 만든다 */
export function hashOf(password: string): string {
  const known = hashes.get(password);
  if (known) return known;
  const salt = randomBytes(16).toString("hex");
  const key = scryptSync(password, salt, 64, { N: 16_384, r: 16, p: 1, maxmem: 128 * 16_384 * 16 * 2 });
  const hash = `${salt}:${key.toString("hex")}`;
  hashes.set(password, hash);
  return hash;
}

/**
 * 이 DB 의 소유자에게 로그인을 준다 — 계정이 없는 SQLite 를 옮긴 뒤, 앱을 띄우기 전에 부른다. `admin` 은 정책을 거치지 않는 풀이다
 */
export async function ownerUses(admin: pg.Pool, password: string): Promise<void> {
  const { rows } = await admin.query<{ id: string; name: string }>(
    "SELECT u.id, u.display_name AS name FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.role = 'owner'",
  );
  if (rows.length !== 1) throw new Error(`소유자가 하나가 아니다(${rows.length})`);
  await adoptAccounts(admin, {
    accounts: rows.map(({ id, name }) => ({
      id,
      name,
      username: "owner",
      email: null,
      role: "admin",
      passwordHash: hashOf(password),
      organizations: [{ id: DEFAULT_ORG_ID, role: "owner" }],
    })),
    organizations: [{ id: DEFAULT_ORG_ID, slug: "default", name: "dodok" }],
  });
}

/**
 * 첫 설정을 마친 서버처럼 소유자를 넣는다 — 앱을 띄우기 전에 부른다. 사용자 이름은 `owner` 다. 이미 소유자가 있으면(재부팅을 재는 시험)
 * 아무것도 하지 않는다. `admin` 은 정책을 거치지 않는 주소다
 */
export async function seedOwner(
  admin: string,
  { password, handle = "owner" }: { password: string; handle?: string },
): Promise<void> {
  const pool = new pg.Pool({ connectionString: admin, max: 2 });
  try {
    const found = await pool.query("SELECT 1 FROM memberships WHERE role = 'owner'");
    if (found.rows.length > 0) return;
    const id = uuidv7();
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
    await ownerUses(pool, password);
  } finally {
    await pool.end();
  }
}
