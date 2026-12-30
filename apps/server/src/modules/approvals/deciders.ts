import {
  type ApprovalDecisionInput,
  type ApprovalPlace,
  approvalRefusal,
  type ApprovalRefusal,
  type TeamRole,
} from "@dodok/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { canReadChannel, isPlainChannel, isPrivateChannel } from "../../auth/channel-access";
import type { DbOrTx } from "../../db/client";
import { memberships } from "../../db/schema";
import { getAgent, isAgentActive } from "../agents/service";
import { channelAdminIds } from "../channels/seats";

type ApprovalFacts = { kind: string; agentId: string; requestedBy?: string | null | undefined };
type ChannelFacts = { id: string; kind: string; dmOwnerId: string | null };
export type Decider = { id: string; role: TeamRole | undefined };

const REFUSAL_TEXT: Record<ApprovalRefusal, string> = {
  not_member: "워크스페이스 멤버가 아닙니다",
  requester_only: "이 승인은 요청한 사람만 결정할 수 있습니다",
  dm_owner_only: "이 승인은 결정할 수 없습니다",
  admin_only: "관리자 이상만 승인하거나 거절할 수 있습니다",
  private_channel: "이 승인은 참여한 관리자와, 이 에이전트와 DM할 수 있는 참여자만 결정할 수 있습니다",
  unknown_place: "이 승인은 결정할 수 없습니다",
};

const placeOf = (channel: ChannelFacts): ApprovalPlace =>
  isPlainChannel(channel)
    ? "public"
    : isPrivateChannel(channel)
      ? "private"
      : channel.kind === "dm" || channel.kind === "direct"
        ? channel.kind
        : "unknown";

/**
 * 이 승인을 누가 결정하는가 — 지금 값을 읽어 사람마다 거절 문구(결정할 수 있으면 null)를 내는 함수를 돌려준다. 누르기(realtime/socket.ts,
 * service.ts), 알림(push/triggers.ts), 「답 필요」 신호(work/hub.ts)가 모두 이것을 쓴다. 규칙의 표는 shared `approvalRefusal` 이고 웹도
 * 같은 것을 쓴다. 그 채널을 읽는지는 여기서 보지 않는다 — 못 읽는 사람에게는 없는 승인이라 부르는 쪽이 먼저 404 를 낸다
 */
export async function approvalJudge(
  db: DbOrTx,
  approval: ApprovalFacts,
  channel: ChannelFacts,
): Promise<(who: Decider) => string | null> {
  const place = placeOf(channel);
  let agent: ApprovalDecisionInput["agent"];
  let admins: ReadonlySet<string> = new Set();
  if (place === "private" && approval.kind !== "dodok_control") {
    const found = await getAgent(db, approval.agentId);
    agent = found && { active: isAgentActive(found), dmAccess: found.dmAccess };
    admins = new Set(await channelAdminIds(db, channel.id));
  }
  return (who) => {
    const refusal = approvalRefusal({
      place,
      approval,
      who,
      dmOwnerId: channel.dmOwnerId,
      agent,
      channelAdmin: admins.has(who.id),
    });
    return refusal && REFUSAL_TEXT[refusal];
  };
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
  const refusalOf = await approvalJudge(db, approval, channel);
  for (const who of await activeDeciders(db, workspaceId))
    if (refusalOf(who) === null && (await canReadChannel(db, { userId: who.id }, channel))) out.push(who.id);
  return out;
}
