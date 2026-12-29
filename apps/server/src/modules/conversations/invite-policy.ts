/**
 * 세션 초대의 권한·검증(세션 에이전트 초대 스펙 I3·I8·I14·I15) — REST 초대·내보내기와 새 세션 첫 글의 `invitedAgentIds`(I20)가 같은 판정을
 * 쓴다. 그 대화를 읽을 수 있는지(못 읽으면 404)는 부르는 쪽이 먼저 본다 — 여기는 읽는 사람에게만 닿는다
 */
import { isChannelLike } from "../../auth/channel-access";
import { type Agent, MAX_INVITED_AGENTS, type TeamRole } from "@dodok/shared";
import { authorizeChannelMemberAdd, authorizeChannelMemberRemove } from "../../auth/policies";
import { eq } from "drizzle-orm";
import { type DbOrTx, one } from "../../db/client";
import { users } from "../../db/schema";
import { apiError } from "../../http/errors";
import { josa } from "../../util/josa";
import { getAgent } from "../agents/service";
import { type ChannelRecord, listMembers } from "../channels/service";
import { directHasAgents, directHumanRoles, everyoneMayDm } from "../directs/service";
import { canStartDm } from "../dms/service";
import { listInvited } from "./invited-agents";

export type InviteActor = { id: string; role: TeamRole | undefined; workspaceId: string };

/**
 * 그 자리에서 초대·내보내기를 할 수 있나 — 일반 채널은 채널에 에이전트를 넣고 빼는 판정(I3), 1:1 에이전트 DM 은 주인만(남은 읽지 못해 이미
 * 404 지만 판정이 그 불변에 기대지 않게 여기서도 404), 그룹 DM 은 사람 참여자 누구나(읽을 수 있다 = 참여자다). 사람끼리의 한 줄기 DM 은
 * 세션이 없어 400(I14). 모르는 kind 도 400
 */
export async function assertInviteSeat(
  db: DbOrTx,
  channel: Pick<ChannelRecord, "id" | "kind" | "dmOwnerId">,
  actor: InviteActor,
  op: "add" | "remove",
): Promise<void> {
  if (isChannelLike(channel)) {
    if (op === "add") authorizeChannelMemberAdd(actor.role, { memberType: "agent" });
    else authorizeChannelMemberRemove(actor.role);
    return;
  }
  switch (channel.kind) {
    case "dm":
      if (channel.dmOwnerId !== actor.id) throw apiError("NOT_FOUND", "conversation not found");
      return;
    case "direct":
      if (!(await directHasAgents(db, channel.id)))
        throw apiError("VALIDATION", "사람끼리의 DM에는 에이전트를 초대할 수 없습니다");
      return;
    default:
      throw apiError("VALIDATION", "이 대화에는 에이전트를 초대할 수 없습니다");
  }
}

/**
 * 그 대화에 그 에이전트를 초대할 수 있나 — 이 워크스페이스의 살아 있는 에이전트이고, 그 채널(DM·그룹 DM 이면 그 DM)의 에이전트가 아니고,
 * 아직 초대하지 않았고, 8 미만이다(I8). DM 이면 초대하는 사람(주인)이, 그룹 DM 이면 사람 참여자 모두가 그 에이전트와 DM 을 열 수
 * 있어야 한다(I15 — 그룹 DM 을 열 때와 같은 directs/service.ts everyoneMayDm, 아니면 403).
 * 통과하면 그 에이전트. 같은 트랜잭션에서 insertInvite 앞에 부른다
 */
export async function assertInvitableAgent(
  db: DbOrTx,
  input: {
    channel: Pick<ChannelRecord, "id" | "kind">;
    conversationId: string;
    agentId: string;
    actor: InviteActor;
  },
): Promise<Agent> {
  const { channel, conversationId, agentId, actor } = input;
  const agent = await getAgent(db, agentId, actor.workspaceId);
  if (!agent) throw apiError("VALIDATION", "agent not found", { field: "agentId" });
  if (agent.archivedAt !== null)
    throw apiError("VALIDATION", "삭제된 에이전트입니다", { field: "agentId", agentId });
  const inChannel = (await listMembers(db, channel.id)).some(
    (m) => m.memberType === "agent" && m.memberId === agentId,
  );
  if (inChannel)
    throw apiError(
      "VALIDATION",
      isChannelLike(channel) ? "이미 이 채널의 에이전트입니다" : "이미 이 DM의 에이전트입니다",
      { field: "agentId", agentId },
    );
  const invited = await listInvited(db, conversationId);
  if (invited.some((row) => row.agentId === agentId))
    throw apiError("CONFLICT", "이미 이 세션에 초대한 에이전트입니다", { agentId });
  if (invited.length >= MAX_INVITED_AGENTS)
    throw apiError("VALIDATION", `한 세션에 ${MAX_INVITED_AGENTS}명까지 초대할 수 있습니다`, {
      field: "agentId",
    });
  if (channel.kind === "dm" && !canStartDm(agent, actor.role))
    throw apiError("FORBIDDEN", "이 에이전트와 DM을 열 수 없습니다", { agentId });
  // 그룹 DM 은 열 때처럼 사람 참여자 전원(초대하는 사람 포함)의 허용을 본다 — 한 사람이 그 에이전트를 들일 수 있다고 다른 사람의 대화에
  // 들이지 않는다
  if (
    channel.kind === "direct" &&
    !everyoneMayDm(agent, await directHumanRoles(db, actor.workspaceId, channel.id))
  )
    throw apiError("FORBIDDEN", "이 그룹 DM의 모든 사람이 DM을 열 수 있는 에이전트가 아닙니다", { agentId });
  return agent;
}

/** 초대 시스템 메시지의 동사 — 새 세션 첫 글(I20)도 같은 문구 */
export const INVITED_VERB = "이 세션에 초대했습니다";

/** 「@<사람> 이(가) @<에이전트> 를 이 세션에 초대했습니다」·「…내보냈습니다」(I7) 의 본문 */
export async function inviteNoticeBody(
  db: DbOrTx,
  input: { byUserId: string; agentHandle: string; verb: string },
): Promise<string> {
  const who =
    (await one(db.select({ handle: users.handle }).from(users).where(eq(users.id, input.byUserId))))
      ?.handle ?? "알 수 없음";
  const agent = input.agentHandle;
  return `@${who} ${josa(who, "이", "가")} @${agent} ${josa(agent, "을", "를")} ${input.verb}`;
}
