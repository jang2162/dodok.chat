import { type CreatedAccount } from "@sillplate/auth";
import { enterTenantClient, getDbMode } from "@sillplate/db";
import { problems } from "@sillplate/http";
import type pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { DEFAULT_ORG_ID } from "../default-org";
import { OWNER_EMAIL } from "./owner-email";
import { keepingLock } from "./rollback";

/** 앞 버전으로 되돌려도 이 사람이 로그인하게 옛 로그인의 표에도 적는다. 되돌리기를 그만두는 버전에서 지운다 */
export async function insertOldLogin(
  client: pg.ClientBase,
  account: { id: string; name: string; email: string; hash: string | undefined },
): Promise<void> {
  const { id, name, email, hash } = account;
  await client.query(
    `INSERT INTO public."user" (id, name, email, email_verified, created_at, updated_at) VALUES ($1, $2, $3, true, now(), now())`,
    [id, name, email],
  );
  if (hash === undefined) return;
  await client.query(
    `INSERT INTO public.account (id, account_id, provider_id, user_id, password, created_at, updated_at)
     VALUES ($1, $2::text, 'credential', $2::uuid, $3, now(), now())`,
    [uuidv7(), id, hash],
  );
}

/**
 * 바뀐 비밀번호를 옛 표에도 적는다. **소유자의 것은 적지 않는다** — 앞 버전은 뜰 때 소유자의 비밀번호를 `LOCAL_AUTH_TOKEN` 으로 맞추므로,
 * 적어도 되돌린 서버에서 쓸 수 없다
 */
export async function saveOldPassword(client: pg.ClientBase, userId: string, hash: string): Promise<void> {
  const { rowCount } = await client.query(
    `UPDATE public.account a SET password = ${keepingLock("a.password", "$2::text")}, updated_at = now() FROM public."user" u
     WHERE u.id = a.user_id AND a.user_id = $1 AND a.provider_id = 'credential' AND u.email <> $3`,
    [userId, hash, OWNER_EMAIL],
  );
  if (rowCount) return;
  // 비밀번호를 처음 정한 사람 — 고칠 줄이 없다
  await client.query(
    `INSERT INTO public.account (id, account_id, provider_id, user_id, password, created_at, updated_at)
     SELECT $3, u.id::text, 'credential', u.id, $2, now(), now() FROM public."user" u WHERE u.id = $1 AND u.email <> $4`,
    [userId, hash, uuidv7(), OWNER_EMAIL],
  );
}

/**
 * 첫 관리자와 `admin create` 로 만든 사람의 줄 — 계정을 만드는 트랜잭션에서 돈다. 첫 설정이 만든 사람이 소유자다.
 * 이름은 이 서버에서 멘션하는 핸들이 된다. 에이전트가 이미 쓰는 이름이면 계정도 만들지 않는다
 */
export async function saveAccount(
  client: pg.ClientBase,
  { id, username, organizationRole, passwordHash }: CreatedAccount,
): Promise<void> {
  const owner = organizationRole === "owner";
  // 핸들에는 마침표를 쓸 수 없다
  const handle = username.replaceAll(".", "-");
  const mode = await getDbMode(client);
  if (!mode) throw new Error("DB 모드가 없습니다. dodok-server migrate를 먼저 실행하세요");
  await insertOldLogin(client, {
    id,
    name: username,
    email: owner ? OWNER_EMAIL : `${id}@dodok.local`,
    hash: passwordHash,
  });
  const { rows } = await client.query<{ name: string }>("SELECT name FROM core.organization WHERE id = $1", [
    DEFAULT_ORG_ID,
  ]);
  await enterTenantClient(client, DEFAULT_ORG_ID, mode);
  // 서버가 뜨기 전에 명령으로 만들었으면 워크스페이스도 아직 없다
  await client.query(
    `INSERT INTO workspaces (org_id, name, created_at) VALUES ($1, $2, now())
     ON CONFLICT (org_id) DO ${owner ? "UPDATE SET name = EXCLUDED.name" : "NOTHING"}`,
    [DEFAULT_ORG_ID, (rows[0]?.name ?? "dodok").slice(0, 80)],
  );
  const taken = await client.query(
    "SELECT 1 FROM users WHERE handle = $1 UNION ALL SELECT 1 FROM agents WHERE handle = $1",
    [handle],
  );
  if (taken.rows.length > 0)
    throw problems.conflict({
      reason: "username_taken",
      detail: "The name is used as a handle.",
      userMessage: "이미 사용 중인 핸들입니다",
    });
  await client.query(
    `INSERT INTO users (org_id, id, handle, display_name, email, auth_provider, created_at)
     VALUES ($1, $2, $3, $4, $5, 'local', now())`,
    [DEFAULT_ORG_ID, id, handle, username, owner ? OWNER_EMAIL : null],
  );
  await client.query("INSERT INTO memberships (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)", [
    uuidv7(),
    DEFAULT_ORG_ID,
    id,
    owner ? "owner" : "admin",
  ]);
}
