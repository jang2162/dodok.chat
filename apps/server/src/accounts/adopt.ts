import { type AdoptedAccount, adoptAccounts } from "@sillplate/auth";
import { getDbMode, withSystemClient } from "@sillplate/db";
import type pg from "pg";
import { PREVIOUS_TOKEN_DAYS } from "../auth/previous-token";
import { DEFAULT_ORG_ID } from "../default-org";
import { keepOldBinding } from "../modules/push/rebind";
import { isLocked } from "./rollback";

/** 소유자가 로그인하는 이름. 핸들(`OWNER_HANDLE`)은 사람마다 다르고 한글일 수도 있다 */
export const OWNER_USERNAME = "owner";

/** core 의 사용자 이름 규칙. 어긋나는 핸들(한글, 두 글자)은 넘기지 않는다 — 그러면 이메일의 앞부분이 이름이 된다 */
const USERNAME = /^[a-z0-9][a-z0-9_.-]{2,31}$/;

type Person = { id: string; handle: string; name: string; email: string | null; org: string; role: string };
type OldLogin = { id: string; hash: string | null; settled: boolean };

/**
 * 옛 로그인의 계정(`public."user"`, `account`)을 core 로 옮긴다. `migrate` 가 부를 때마다 돈다 — 앞 버전으로 되돌린 동안 바뀐 비밀번호와
 * 가입한 사람을 다시 올릴 때 가져온다. 두 번 돌려도 같고, 한 트랜잭션이라 중간에 꺼지면 아무도 옮기지 않은 채다.
 *
 * - 가입하다 끊긴 사람(`users` 행이 없다)은 옮기지 않는다. 같은 이메일로 다시 가입할 수 있어야 한다.
 * - **소유자의 비밀번호는 처음 한 번만 옮긴다.** 앞 버전은 뜰 때마다 소유자의 비밀번호를 `LOCAL_AUTH_TOKEN` 으로 되돌린다. 그것을 다시
 *   가져오면 새로 정한 비밀번호가 토큰으로 돌아간다.
 * - 비활성 멤버도 옮긴다. 다시 활성화하면 쓰던 비밀번호로 들어온다. 들이지 않는 것은 로그인이 막는다.
 */
export async function adoptLogins(pool: pg.Pool, log: (line: string) => void): Promise<void> {
  const mode = await getDbMode(pool);
  if (!mode) return;
  // 조직의 표는 정책 때문에 모든 조직을 보는 역할로, 로그인의 표는 그 역할에 권한이 없어 `migrate` 의 로그인으로 읽는다
  const { people, orgs } = await withSystemClient(
    pool,
    async (client) => ({
      people: (
        await client.query<Person>(
          `SELECT u.id, u.handle, u.display_name AS name, u.email, m.org_id AS org, m.role
           FROM public.users u JOIN public.memberships m ON m.org_id = u.org_id AND m.user_id = u.id
           ORDER BY u.created_at, u.id, m.org_id`,
        )
      ).rows,
      orgs: (
        await client.query<{ id: string; name: string }>("SELECT org_id AS id, name FROM public.workspaces")
      ).rows,
    }),
    mode,
  );
  const { rows: logins } = await pool.query<OldLogin>(
    `SELECT l.id, a.password AS hash, c.password IS NOT NULL AS settled
     FROM public."user" l
     LEFT JOIN public.account a ON a.user_id = l.id AND a.provider_id = 'credential'
     LEFT JOIN core.account c ON c.user_id = l.id AND c.provider_id = 'credential'`,
  );
  const loginOf = new Map(logins.map((l) => [l.id, l]));
  const accounts = new Map<string, AdoptedAccount>();
  for (const { id, handle, name, email, org, role } of people) {
    const login = loginOf.get(id);
    if (!login) continue;
    const owner = role === "owner";
    const membership = { id: org, role: owner || role === "admin" ? role : "member" } as const;
    const known = accounts.get(id);
    if (known) {
      known.organizations!.push(membership);
      continue;
    }
    // 되돌리기 전에 잠근 값은 비밀번호가 아니다 — 가져오면 새 표의 비밀번호가 망가지고 로그인이 끊긴다
    const hash = login.hash !== null && isLocked(login.hash) ? null : login.hash;
    accounts.set(id, {
      id,
      ...(owner ? { username: OWNER_USERNAME } : USERNAME.test(handle) ? { username: handle } : {}),
      // 소유자의 이메일(owner@dodok.local)은 자리만 채운 값이다
      email: owner ? null : email,
      name,
      role: owner ? "admin" : "user",
      passwordHash: owner && login.settled ? null : hash,
      organizations: [membership],
    });
  }
  if (accounts.size > 0) await keepOldBinding(pool);
  await adoptAccounts(pool, {
    accounts: [...accounts.values()],
    organizations: orgs.map(({ id, name }) => ({ id, slug: id === DEFAULT_ORG_ID ? "default" : id, name })),
    onWarning: log,
  });
  // 처음 옮길 때 한 번만 적는다. 첫 설정으로 만든 소유자에게는 옛 토큰이 없다
  const first = [...accounts.values()].find((a) => a.role === "admin" && a.passwordHash !== null);
  if (first)
    await pool.query(
      `INSERT INTO public.previous_token (id, hash, expires_at) VALUES (true, $1, now() + $2 * interval '1 day')
       ON CONFLICT DO NOTHING`,
      [first.passwordHash, PREVIOUS_TOKEN_DAYS],
    );
}

/** 옮길 계정이 있는데 한 번도 옮기지 않았는가 — 표만 올리고 꺼진 DB 에서 서버가 뜨면 아무도 들어오지 못한다 */
export async function loginsPending(pool: pg.Pool): Promise<boolean> {
  const { rows } = await pool.query<{ ready: boolean }>(
    "SELECT to_regclass('core.instance') IS NOT NULL AND to_regclass('public.account') IS NOT NULL AS ready",
  );
  if (!rows[0]?.ready) return false;
  const left = await pool.query<{ left: boolean }>(
    `SELECT EXISTS (SELECT FROM core.instance WHERE setup_completed_at IS NULL)
        AND EXISTS (SELECT FROM public.account WHERE provider_id = 'credential') AS left`,
  );
  return left.rows[0]!.left;
}
