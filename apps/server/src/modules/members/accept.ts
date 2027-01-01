/**
 * 초대 수락(팀 스펙 3.3). 로그인의 계정, 이 앱의 사람과 멤버, 초대의 쓰임을 한 트랜잭션에서 적는다 — 중간에 꺼지면 아무것도 남지 않고
 * 초대도 그대로다.
 */
import type { AcceptInviteBody } from "@dodok/shared";
import { enterTenantClient, getDbMode } from "@sillplate/db";
import { and, eq } from "drizzle-orm";
import type pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { insertOldLogin } from "../../accounts/create";
import type { Auth } from "../../auth";
import { isProblem } from "../../auth/problem";
import { membershipOf } from "../../auth/roles";
import { type Db, type DbOrTx, one, statementsOn } from "../../db/client";
import { invites, memberships, users } from "../../db/schema";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";
import { assertHandleFree } from "./handles";
import { claimInvite, findValidInvite, type InviteRow } from "./invites";

export type AcceptDeps = {
  db: Db;
  auth: Auth;
  workspaceId: string;
  logger: Logger;
  now: () => Date;
};

/** 무효의 까닭은 가르지 않는다 — 쓰임·만료·폐기·없음·종류 다름 모두 이 한 문구 */
export const inviteNotFound = () => apiError("NOT_FOUND", "초대가 만료되었거나 이미 사용되었습니다");

/** users_ws_email 유일 인덱스는 대소문자를 가른다 — 넣기·찾기 전에 모두 이것을 지난다. 로그인의 표도 소문자로 갖는다 */
export const normalizeEmail = (email: string): string => email.toLowerCase();

const emailConflict = () => apiError("CONFLICT", "이미 가입된 이메일입니다", { field: "email" });

/**
 * 우리 users 에 같은 이메일이 있으면 409 — 그 사람이 비활성 멤버면 MEMBER_DEACTIVATED(details.userId, 관리자가 다시 활성화할 대상),
 * 아니면 CONFLICT. 초대 링크에는 이메일이 없어 이 검사는 수락 때 한다
 */
async function assertEmailUnused(db: DbOrTx, workspaceId: string, email: string): Promise<void> {
  const taken = await one(
    db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.workspaceId, workspaceId), eq(users.email, email))),
  );
  if (!taken) return;
  if ((await membershipOf(db, workspaceId, taken.id))?.deactivatedAt)
    throw apiError("MEMBER_DEACTIVATED", "비활성 멤버입니다. 다시 활성화하세요", { userId: taken.id });
  throw emailConflict();
}

async function validInvite(deps: AcceptDeps, db: DbOrTx, token: string): Promise<InviteRow> {
  const invite = await findValidInvite(db, token, deps.now());
  if (!invite || invite.kind !== "invite" || invite.workspaceId !== deps.workspaceId) throw inviteNotFound();
  return invite;
}

/** 로그인 패키지의 규칙에 걸린 것을 가입 화면의 칸에 붙인다 */
function asFieldError(err: unknown): unknown {
  if (isProblem(err, "email_taken")) return emailConflict();
  if (!isProblem(err) || err.status !== 400) return err;
  const [first] = err.errors ?? [];
  const field = first?.path === "password" ? "password" : first?.path === "email" ? "email" : "handle";
  return apiError("VALIDATION", first?.userMessage ?? "입력한 값을 확인하세요", { field });
}

/** 앞의 가입이 끝난 뒤에 다음을 한다 */
let last: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
  const mine = last.then(work, work);
  last = mine.catch(() => {});
  return mine;
};

/**
 * 가입은 한 번에 하나씩 한다. 연결을 쥔 채 조직의 줄을 기다려서, 여럿이 함께 기다리면 줄 안의 일이 쓸 연결이 남지 않아 서버가 멈춘다.
 *
 * 순서가 뜻이 있다. 계정을 먼저 만드는 것은 비밀번호 해시가 느려서다 — 조직의 줄(`section`) 밖에서 끝내야 모두가 기다리지 않는다.
 * 그다음 줄에 서서 핸들과 초대를 다시 보고, 같은 연결을 조직으로 좁혀 적고, 줄을 쥔 채 커밋한다
 */
export async function acceptInvite(deps: AcceptDeps, body: AcceptInviteBody): Promise<{ userId: string }> {
  const { db, auth, workspaceId } = deps;
  const email = normalizeEmail(body.email);
  // 못 쓰는 초대나 겹치는 이름이면 해시하기 전에 답한다
  const invite = await db.section(async () => {
    const found = await validInvite(deps, db, body.token);
    await assertHandleFree(db, workspaceId, body.handle);
    await assertEmailUnused(db, workspaceId, email);
    return found;
  });
  const role = invite.role === "admin" ? "admin" : "member";
  const userId = await oneAtATime(() =>
    inClient(db.pg.pool, async (client) => {
      const mode = await getDbMode(client);
      if (!mode) throw new Error("DB 모드가 없습니다");
      // 0.21 까지의 가입이 중간에 끊겨 남은 줄 — 두면 이 이메일로 다시 가입하지 못한다. 옮긴 계정은 core 에도 있어 걸리지 않는다
      await client.query(
        `DELETE FROM public."user" u WHERE lower(u.email) = $1 AND NOT EXISTS (SELECT FROM core."user" c WHERE c.id = u.id)`,
        [email],
      );
      const made = await auth
        .createAccount(client, {
          usernameHint: body.handle,
          email,
          name: body.displayName,
          password: body.password,
          organizations: [{ id: workspaceId, role }],
        })
        .catch((err: unknown) => {
          throw asFieldError(err);
        });
      await insertOldLogin(client, { id: made.id, name: body.displayName, email, hash: made.passwordHash });
      await db.section(async () => {
        await enterTenantClient(client, workspaceId, mode);
        const tx = { ...db, ...statementsOn((text, values) => client.query(text as never, values)) } as Db;
        await validInvite(deps, tx, body.token);
        await assertHandleFree(tx, workspaceId, body.handle);
        await assertEmailUnused(tx, workspaceId, email);
        if (!(await claimInvite(tx, invite.id, deps.now()))) throw inviteNotFound();
        await tx.insert(users).values({
          id: made.id,
          workspaceId,
          handle: body.handle,
          displayName: body.displayName,
          email,
          authProvider: "local",
          createdAt: deps.now(),
        });
        await tx.insert(memberships).values({ id: uuidv7(), workspaceId, userId: made.id, role });
        await tx.update(invites).set({ usedBy: made.id }).where(eq(invites.id, invite.id));
        await client.query("COMMIT");
      });
      return made.id;
    }),
  );
  deps.logger.info({ userId, inviteId: invite.id, role: invite.role }, "invite accepted");
  return { userId };
}

/** 커밋은 `work` 가 한다. 던지면 되돌린다 */
async function inClient<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    return await work(client);
  } catch (err) {
    await client.query("ROLLBACK").catch((e: Error) => (broken = e));
    throw err;
  } finally {
    client.release(broken);
  }
}
