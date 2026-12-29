import { roleAtLeast, type TeamRole } from "@dodok/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { canReadChannel, isPlainChannel, isPrivateChannel } from "../../auth/channel-access";
import type { DbOrTx } from "../../db/client";
import { memberships } from "../../db/schema";

type ApprovalFacts = { kind: string; requestedBy?: string | null | undefined };
type ChannelFacts = { id: string; kind: string; dmOwnerId: string | null };
export type Decider = { id: string; role: TeamRole | undefined };

/**
 * 이 승인을 그 사람이 결정할 수 없는 까닭 — 결정할 수 있으면 null. 누르기(realtime/socket.ts·service.ts), 알림(push/triggers.ts), 「답
 * 필요」 신호(work/hub.ts)가 모두 이 규칙 하나를 쓴다. 그 채널을 읽는지는 여기서 보지 않는다 — 못 읽는 사람에게는 없는 승인이라 부르는
 * 쪽이 먼저 404 를 낸다.
 *
 * - DM 은 주인, 그룹 DM 은 종류와 상관없이 그 일을 시킨 사람만이다. 역할은 보지 않는다(에이전트 DM PD7, 사람 간 DM 결정 7).
 * - 확인 카드(`dodok_control`)는 어디서든 시킨 사람만이다(제어 MCP PC4).
 * - 일반 채널은 관리자 이상, 비공개 채널은 시킨 사람과 참여한 관리자다. 모르는 종류의 채널은 아무도 결정하지 못한다.
 */
export function approvalRefusal(approval: ApprovalFacts, channel: ChannelFacts, who: Decider): string | null {
  if (who.role === undefined) return "워크스페이스 멤버가 아닙니다";
  const requester = approval.requestedBy != null && approval.requestedBy === who.id;
  if (channel.kind === "direct") return requester ? null : "이 승인은 요청한 사람만 결정할 수 있습니다";
  if (channel.kind === "dm" && channel.dmOwnerId !== who.id) return "이 승인은 결정할 수 없습니다";
  if (approval.kind === "dodok_control") return requester ? null : "이 확인은 요청한 사람만 할 수 있습니다";
  if (channel.kind === "dm") return null;
  const admin = roleAtLeast(who.role, "admin");
  if (isPlainChannel(channel)) return admin ? null : "관리자 이상만 승인하거나 거절할 수 있습니다";
  if (isPrivateChannel(channel))
    return requester || admin ? null : "이 승인은 요청한 사람과 참여한 관리자만 결정할 수 있습니다";
  return "이 승인은 결정할 수 없습니다";
}

/** 활성 멤버와 역할 — 여럿을 한꺼번에 가를 때 */
export async function activeDeciders(db: DbOrTx, workspaceId?: string): Promise<Decider[]> {
  const rows = await db
    .select({ id: memberships.userId, role: memberships.role })
    .from(memberships)
    .where(
      and(
        isNull(memberships.deactivatedAt),
        inArray(memberships.role, ["owner", "admin", "member"]),
        workspaceId === undefined ? undefined : eq(memberships.workspaceId, workspaceId),
      ),
    );
  return rows.map((r) => ({ id: r.id, role: r.role as TeamRole }));
}

/** 이 승인을 지금 결정할 수 있는 사람 — 그 채널을 읽는 활성 멤버 가운데 */
export async function approvalDeciders(
  db: DbOrTx,
  workspaceId: string,
  approval: ApprovalFacts,
  channel: ChannelFacts,
): Promise<string[]> {
  const out: string[] = [];
  for (const who of await activeDeciders(db, workspaceId))
    if (
      approvalRefusal(approval, channel, who) === null &&
      (await canReadChannel(db, { userId: who.id }, channel))
    )
      out.push(who.id);
  return out;
}
