import type {
  AddChannelMemberBody,
  ChannelMember,
  CreateChannelBody,
  UpdateChannelMemberBody,
} from "@dodok/shared";
import type { AdapterRegistry } from "../../adapters/registry";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";
import { isPlainChannel, isPrivateChannel } from "../../auth/channel-access";
import type { ServerBus } from "../../realtime/bus";
import type { Orchestrator } from "../runs/orchestrator";
import { syncChannelPrompt, syncPromptToGateway } from "./prompt-sync";
import {
  addMember,
  archiveChannel,
  type ChannelPatch,
  type ChannelRecord,
  channelGatewayIds,
  channelParticipants,
  createChannel,
  getChannel,
  listMembers,
  removeMember,
  unarchiveChannel,
  updateAgentMember,
  updateChannel,
} from "./service";
import { deleteInvitesForChannelAgent } from "../conversations/invited-agents";
import { markPastRead, settleSeats } from "./seats";
import { emitInvited } from "../conversations/invited-agents.routes";

// 채널 쓰기의 「저장 + 알림」 — REST 라우트와 제어 도구(modules/control/handlers.ts)가 같은 함수를 불러 버스 이벤트·Gateway 반영이
// 갈라지지 않는다(제어 MCP 스펙 결정 6). 역할·보관 검사는 부르는 쪽이 먼저 한다

export type ChannelActionContext = {
  db: Db;
  bus: ServerBus;
  logger: Logger;
  /** 채널 프롬프트 동기화는 OpenClaw 어댑터로 */
  registry: Pick<AdapterRegistry, "forProvider">;
  /** 보관이 그 채널의 열린 런을 멈출 때 */
  orchestrator: Pick<Orchestrator, "activeRuns" | "abort">;
  /** 비공개 채널을 만들 수 있는가(shared `PRIVATE_CHANNELS_OPEN`) */
  privateChannels: boolean;
};

/** 비공개 채널을 만드는 길이 닫혀 있으면 거절한다 — 제어 도구는 확인 카드를 내기 전에 부른다 */
export function assertMayCreate(ctx: Pick<ChannelActionContext, "privateChannels">, body: CreateChannelBody) {
  if (body.visibility === "private" && !ctx.privateChannels)
    throw apiError(
      "VALIDATION",
      "비공개 채널은 아직 만들 수 없습니다. 공개 채널로 대신 만들지 말고 요청한 사람에게 알리세요. 정해진 사람만 볼 대화는 DM이나 그룹 DM에서 할 수 있습니다",
      { field: "visibility" },
    );
}

/** 만든 사람을 첫 멤버로 넣는다. 채널 룸에는 아직 아무도 없다 — 워크스페이스 룸(비공개면 만든 사람)으로 알려 다른 탭의 목록에 바로 뜨게 한다(계획서 8장 이월) */
export async function createChannelAndNotify(
  ctx: ChannelActionContext,
  body: CreateChannelBody,
  workspaceId: string,
  createdBy: string,
): Promise<ChannelRecord> {
  assertMayCreate(ctx, body);
  const channel = await createChannel(ctx.db, { ...body, workspaceId, createdBy });
  await ctx.bus.emit("channel.created", { channel });
  return channel;
}

/** 채널 변경은 이미 유효하다 — Gateway 반영은 비동기, 실패는 system.notice 로만 알린다(스펙 3.4) */
export async function patchChannelAndNotify(
  ctx: ChannelActionContext,
  id: string,
  patch: ChannelPatch,
): Promise<ChannelRecord> {
  const { channel, promptChanged } = await updateChannel(ctx.db, id, patch);
  await ctx.bus.emit("channel.updated", { channel });
  if (promptChanged && patch.prompt !== undefined) await syncChannelPrompt(ctx, channel);
  return channel;
}

export async function emitMembers(ctx: ChannelActionContext, channelId: string): Promise<ChannelMember[]> {
  const members = await listMembers(ctx.db, channelId);
  await ctx.bus.emit("channel.member.changed", { channelId, members });
  return members;
}

/**
 * 사람 멤버는 promptOverride·autoRespond 를 못 가진다 — 서비스가 400 으로 막는다. 다른 Gateway 의 에이전트가 처음 들어오면 그
 * Gateway 에 이 채널의 프롬프트를 한 번(계획 판정 PG10)
 */
export async function addChannelMemberAndNotify(
  ctx: ChannelActionContext,
  channelId: string,
  body: AddChannelMemberBody,
): Promise<ChannelMember> {
  const gatewaysBefore = body.memberType === "agent" ? await channelGatewayIds(ctx.db, channelId) : [];
  const member = await addMember(ctx.db, channelId, body, ctx.logger);
  const channel = await getChannel(ctx.db, channelId);
  if (channel && isPrivateChannel(channel) && body.memberType === "user") {
    // 앞의 글을 새 글로 세지 않고, 그 사람의 목록에 넣는다(이미 있는 사람의 화면은 같은 채널을 다시 넣지 않는다)
    await markPastRead(ctx.db, channelId, [body.memberId]);
    if (channel.archivedAt === null) await ctx.bus.emit("channel.created", { channel });
  }
  await emitMembers(ctx, channelId);
  if (body.memberType === "agent") {
    // 그 채널의 세션에 초대했던 에이전트면 이제 채널 멤버다 — 초대 행을 지우고 그 대화마다 알린다(세션 에이전트 초대 스펙 I12)
    for (const conversationId of await deleteInvitesForChannelAgent(ctx.db, {
      channelId,
      agentId: body.memberId,
    }))
      await emitInvited(ctx, { channelId, conversationId });
    for (const gatewayId of await channelGatewayIds(ctx.db, channelId))
      if (!gatewaysBefore.includes(gatewayId)) await syncPromptToGateway(ctx, channelId, gatewayId);
  }
  return member;
}

export async function updateChannelAgentAndNotify(
  ctx: ChannelActionContext,
  channelId: string,
  memberId: string,
  patch: UpdateChannelMemberBody,
): Promise<ChannelMember> {
  const { member } = await updateAgentMember(ctx.db, channelId, memberId, patch, ctx.logger);
  await emitMembers(ctx, channelId);
  return member;
}

/** 남은 멤버를 돌려준다 */
export async function removeChannelMemberAndNotify(
  ctx: ChannelActionContext,
  channelId: string,
  memberId: string,
): Promise<ChannelMember[]> {
  const removed = await removeMember(ctx.db, channelId, memberId);
  const channel = await getChannel(ctx.db, channelId);
  if (channel && isPrivateChannel(channel) && removed.memberType === "user") {
    // 내보낸 사람의 화면을 먼저 닫는다 — 남은 사람의 목록이 그 사람에게 가지 않게
    await ctx.bus.emit("channel.hidden", { channelIds: [channelId], to: [removed.memberId] });
    await settleSeats(ctx, channelId);
  }
  return emitMembers(ctx, channelId);
}

/** 목록에서 지운 채널을 알린다 — 비공개 채널은 참여자에게만 */
export async function notifyHidden(
  ctx: Pick<ChannelActionContext, "db" | "bus">,
  hidden: readonly { id: string; kind: string }[],
): Promise<void> {
  await ctx.bus.emit("channel.hidden", { channelIds: hidden.filter(isPlainChannel).map((c) => c.id) });
  for (const channel of hidden.filter((c) => !isPlainChannel(c)))
    await ctx.bus.emit("channel.hidden", {
      channelIds: [channel.id],
      to: (await channelParticipants(ctx.db, channel.id)).filter((p) => p.type === "user").map((p) => p.id),
    });
}

/**
 * 보관(채널 보관 스펙 「채널 보관」 절) — 기록은 남고 열린 런은 멈춘다. 이미 보관했으면 그대로. channel.updated 는 워크스페이스 방으로
 * 간다 — 다른 사람의 사이드바에서 빠지고 열린 화면이 읽기 전용으로 바뀐다
 */
export async function archiveChannelAndNotify(
  ctx: ChannelActionContext,
  id: string,
  workspaceId: string,
): Promise<ChannelRecord> {
  return ctx.db.section(async () => {
    const channel = await archiveChannel(ctx, id, workspaceId);
    await ctx.bus.emit("channel.updated", { channel });
    return channel;
  });
}

/** 보관 해제 — 같은 멤버·세션으로 돌아온다. 살아 있으면 그대로 */
export async function unarchiveChannelAndNotify(
  ctx: ChannelActionContext,
  id: string,
  workspaceId: string,
): Promise<ChannelRecord> {
  const channel = await unarchiveChannel(ctx.db, id, workspaceId);
  await ctx.bus.emit("channel.updated", { channel });
  return channel;
}
