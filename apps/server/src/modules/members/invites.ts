/**
 * 초대·재설정 링크 저장소(팀 스펙 3.1·3.2). 유효 = used_at·revoked_at 이 비고 expires_at > now.
 * 무효의 까닭(쓰임·만료·폐기·없음)은 밖으로 가르지 않는다 — 부르는 쪽은 모두 404 로 낸다.
 */
import type { Invite, TeamRole } from "@dodok/shared";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { Auth } from "../../auth";
import { type Db, type DbOrTx, one, changed } from "../../db/client";
import { invites } from "../../db/schema";
import { hashToken, newToken, sameHash } from "./tokens";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RESET_TTL_MS = 24 * 60 * 60 * 1000;

export type InviteRow = typeof invites.$inferSelect;

const valid = (now: Date) =>
  and(isNull(invites.usedAt), isNull(invites.revokedAt), gt(invites.expiresAt, now));

export function toInvite(row: InviteRow): Invite {
  return {
    id: row.id,
    kind: row.kind,
    ...(row.role ? { role: row.role } : {}),
    ...(row.targetUserId ? { targetUserId: row.targetUserId } : {}),
    prefix: row.prefix,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

export async function issueInvite(
  db: Db,
  input: { workspaceId: string; role: "admin" | "member"; createdBy: string; now: Date },
): Promise<{ invite: Invite; token: string }> {
  const { token, hash, prefix } = newToken("invite");
  const row: InviteRow = {
    id: uuidv7(),
    workspaceId: input.workspaceId,
    kind: "invite",
    role: input.role,
    targetUserId: null,
    tokenHash: hash,
    prefix,
    createdBy: input.createdBy,
    createdAt: input.now,
    expiresAt: new Date(input.now.getTime() + INVITE_TTL_MS),
    usedAt: null,
    usedBy: null,
    revokedAt: null,
  };
  await db.insert(invites).values(row);
  return { invite: toInvite(row), token };
}

/** 재설정 링크 규칙(팀 스펙 3.2) — 소유자는 받지 않는다(명령으로 만든다). owner 는 그 밖 누구에게나, admin 은 member 에게만 */
export function canIssueResetLink(issuer: TeamRole | undefined, target: TeamRole | undefined): boolean {
  if (!target || target === "owner") return false;
  return issuer === "owner" || (issuer === "admin" && target === "member");
}

/**
 * 재설정 링크를 누가 누구에게 냈는지 적는다. 링크(키와 쓰임)는 로그인 패키지가 갖고, 거기에는 낸 사람이 없다 — 낸 사람이 권한을 잃거나
 * 받을 사람의 역할이 바뀌면 이 기록으로 찾아 거둔다(takeBackResetLinks). `token_hash` 는 아무 키의 것도 아니다
 */
export async function recordResetLink(
  db: Db,
  input: { workspaceId: string; targetUserId: string; createdBy: string; now: Date },
): Promise<Invite> {
  const { hash, prefix } = newToken("reset");
  const row: InviteRow = {
    id: uuidv7(),
    workspaceId: input.workspaceId,
    kind: "reset",
    role: null,
    targetUserId: input.targetUserId,
    tokenHash: hash,
    prefix,
    createdBy: input.createdBy,
    createdAt: input.now,
    expiresAt: new Date(input.now.getTime() + RESET_TTL_MS),
    usedAt: null,
    usedBy: null,
    revokedAt: null,
  };
  await db.tx(async (tx) => {
    // 새 링크가 앞의 것을 무효로 만든다 — 앞의 기록이 남으면 그것을 낸 사람이 강등될 때 새 링크까지 거둔다
    await tx
      .update(invites)
      .set({ revokedAt: input.now })
      .where(and(eq(invites.kind, "reset"), eq(invites.targetUserId, input.targetUserId), valid(input.now)));
    await tx.insert(invites).values(row);
  });
  return toInvite(row);
}

/** 고른 재설정 링크를 거둔다. 역할을 바꾸는 트랜잭션에서 부른다 — 거두지 못하면 역할도 그대로다 */
export async function takeBackResetLinks(
  tx: DbOrTx,
  auth: Pick<Auth, "revokeRecoveryLink">,
  which: (link: { createdBy: string; targetUserId: string }) => boolean | Promise<boolean>,
  now: Date,
): Promise<void> {
  const live = await tx
    .select()
    .from(invites)
    .where(and(eq(invites.kind, "reset"), valid(now)));
  for (const { id, createdBy, targetUserId } of live) {
    if (!targetUserId || !(await which({ createdBy, targetUserId }))) continue;
    await auth.revokeRecoveryLink(targetUserId);
    await tx.update(invites).set({ revokedAt: now }).where(eq(invites.id, id));
  }
}

/** 대기 중인 초대(kind invite)만 — 재설정 링크는 멤버 줄의 일이라 싣지 않는다 */
export async function listPendingInvites(db: DbOrTx, workspaceId: string, now: Date): Promise<Invite[]> {
  return (
    await db
      .select()
      .from(invites)
      .where(and(eq(invites.workspaceId, workspaceId), eq(invites.kind, "invite"), valid(now)))
      .orderBy(desc(invites.createdAt), desc(invites.id))
  ).map(toInvite);
}

/** 대기 중인 초대 하나(폐기 전 역할 검사용) */
export async function getPendingInvite(
  db: DbOrTx,
  workspaceId: string,
  id: string,
  now: Date,
): Promise<Invite | undefined> {
  const row = await one(
    db
      .select()
      .from(invites)
      .where(
        and(eq(invites.id, id), eq(invites.workspaceId, workspaceId), eq(invites.kind, "invite"), valid(now)),
      ),
  );
  return row ? toInvite(row) : undefined;
}

/** 유효한 초대를 폐기한다. 이미 쓰였거나 만료·폐기됐으면 undefined */
export async function revokeInvite(
  db: Db,
  workspaceId: string,
  id: string,
  now: Date,
): Promise<Invite | undefined> {
  const row = await one(
    db
      .update(invites)
      .set({ revokedAt: now })
      .where(
        and(eq(invites.id, id), eq(invites.workspaceId, workspaceId), eq(invites.kind, "invite"), valid(now)),
      )
      .returning(),
  );
  return row ? toInvite(row) : undefined;
}

/** 유효하면 행, 아니면 undefined(까닭 구분 없음) */
export async function findValidInvite(db: DbOrTx, token: string, now: Date): Promise<InviteRow | undefined> {
  if (typeof token !== "string" || token === "") return undefined;
  const hash = hashToken(token);
  const row = await one(
    db
      .select()
      .from(invites)
      .where(and(eq(invites.tokenHash, hash), valid(now))),
  );
  return row && sameHash(row.tokenHash, hash) ? row : undefined;
}

/**
 * used_at IS NULL·revoked_at IS NULL·expires_at > now 인 행만 used_at 을 채운다 — 바뀐 행 수 1 이면 true.
 * 같은 링크의 동시 제출은 이 UPDATE 하나가 가른다(Review Focus 1)
 */
export async function claimInvite(db: DbOrTx, id: string, now: Date): Promise<boolean> {
  return (
    (await changed(
      db
        .update(invites)
        .set({ usedAt: now })
        .where(and(eq(invites.id, id), valid(now))),
    )) === 1
  );
}
