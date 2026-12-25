/**
 * 「내 계정」(팀 스펙 3.5). Better Auth 의 /change-password·/update-user 는 닫아 둔 채 우리 경로가 내부 어댑터로 바꾼다 —
 * users 행 동기화와 「owner 비밀번호 = 로컬 토큰」 불변식을 우리 쪽 한곳에서 지키려고.
 */
import { released } from "../../db/section";
import type { ChangePasswordBody } from "@dodok/shared";
import { eq } from "drizzle-orm";
import type { Auth } from "../../auth";
import type { Db } from "../../db/client";
import { users } from "../../db/schema.sqlite";
import { apiError } from "../../http/errors";

export async function updateDisplayName(db: Db, userId: string, displayName: string): Promise<void> {
  await db.update(users).set({ displayName }).where(eq(users.id, userId)).run();
}

/**
 * 현재 비밀번호를 확인하고 바꾼 뒤 이 세션(keepSessionToken)을 뺀 본인 세션과 그 세션들의 열린 wire 소켓을 끊는다 —
 * 이 세션의 소켓은 남긴다(disconnectSessions 는 세션 id 로 가른다).
 * 틀린 현재 비밀번호는 401 이 아니라 400 field "current" — 웹은 401 을 「세션 끝남」으로 읽어 로그인 화면으로 보낸다
 */
export async function changePassword(
  auth: Auth,
  userId: string,
  keepSessionToken: string,
  body: ChangePasswordBody,
  disconnectSessions: (sessionIds: readonly string[]) => void,
): Promise<void> {
  const ctx = await auth.$context;
  const adapter = ctx.internalAdapter;
  const credential = await adapter.findCredentialAccount(userId);
  const stored = credential?.password;
  const ok = stored
    ? await released(() => ctx.password.verify({ hash: stored, password: body.current }))
    : false;
  if (!ok) throw apiError("VALIDATION", "현재 비밀번호가 맞지 않습니다", { field: "current" });
  const hash = await released(() => ctx.password.hash(body.next));
  await adapter.updatePassword(userId, hash);
  const others = (await adapter.listSessions(userId)).filter((s) => s.token !== keepSessionToken);
  if (others.length === 0) return;
  await adapter.deleteSessions(others.map((s) => s.token));
  disconnectSessions(others.map((s) => s.id));
}
