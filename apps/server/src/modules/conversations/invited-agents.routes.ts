import { isChannelLike } from "../../auth/channel-access";
import { Id, InviteAgentBody, type InvitedAgent, type TeamRole } from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeRead } from "../../auth/policies";
import { requirePolicy } from "../../auth/roles";
import { requireSession, sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { parseBody, parseParams } from "../../http/validate";
import type { ServerBus } from "../../realtime/bus";
import { getAgent } from "../agents/service";
import type { AdapterRegistry } from "../../adapters/registry";
import type { Logger } from "../../logger";
import { syncPromptToGateway } from "../channels/prompt-sync";
import { type ChannelRecord, channelGatewayIds, getChannel } from "../channels/service";
import { assertDmWritable } from "../dms/service";
import { createSystemMessage } from "../messages/service";
import type { Orchestrator } from "../runs/orchestrator";
import { assertInvitableAgent, assertInviteSeat, INVITED_VERB, inviteNoticeBody } from "./invite-policy";
import { deleteInvite, insertInvite, listInvited } from "./invited-agents";
import { assertConversationWritable, getReadableConversation } from "./store";
import { inSection } from "../../http/in-section";

export type InvitedAgentsRouteContext = {
  auth: Auth;
  db: Db;
  bus: ServerBus;
  logger: Logger;
  workspaceId: string;
  /** 초대로 새 Gateway 가 그 채널에 들어오면 채널 프롬프트를 한 번(I5) — OpenClaw 어댑터로 */
  registry: Pick<AdapterRegistry, "forProvider">;
  /** 내보내기가 그 대화에서 그 에이전트의 열린 런을 멈출 때 */
  orchestrator: Pick<Orchestrator, "abortConversationAgent">;
};

const ConversationParams = z.object({ id: Id });
const AgentParams = z.object({ id: Id, agentId: Id });

/**
 * 세션에 에이전트 초대(세션 에이전트 초대 스펙 5.3) — 읽기는 그 대화를 읽을 수 있는 사람, 초대·내보내기는 그 채널에 에이전트를 넣고 빼는
 * 판정(I3)과 같고 DM 은 주인, 그룹 DM 은 사람 참여자(I14 — assertInviteSeat). 사람끼리의 한 줄기 DM 은 400, 닫힌 세션·보관한 채널은 둘 다
 * 거절. 남의 DM·다른 워크스페이스는 404
 */
export function registerInvitedAgentRoutes(fastify: FastifyInstance, ctx: InvitedAgentsRouteContext): void {
  fastify.get(
    "/api/v1/orgs/:orgSlug/conversations/:id/agents",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ConversationParams, request.params);
      const user = sessionUser(request);
      const conversation = await getReadableConversation(ctx.db, id, user.workspaceId, user.id);
      if (!conversation) throw apiError("NOT_FOUND", "conversation not found");
      return { invited: await listInvited(ctx.db, id) };
    }),
  );

  /** 초대 — 그 세션에 시스템 메시지 하나(I7)와 채널 룸에 conversation.agents */
  fastify.post(
    "/api/v1/orgs/:orgSlug/conversations/:id/agents",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ConversationParams, request.params);
      const user = sessionUser(request);
      const session = await loadInvitable(ctx, id, user);
      const { agentId } = parseBody(InviteAgentBody, request.body);
      const actor = { id: user.id, role: user.role, workspaceId: user.workspaceId };
      await assertInviteSeat(ctx.db, session.channel, actor, "add");
      await assertConversationWritable(ctx.db, id, user.workspaceId);
      await assertInviteWritable(ctx, session.channel, user.role);
      const gatewaysBefore = await channelGatewayIds(ctx.db, session.channelId);
      const handle = await ctx.db.tx(async (tx) => {
        const agent = await assertInvitableAgent(tx, {
          channel: session.channel,
          conversationId: id,
          agentId,
          actor,
        });
        await insertInvite(tx, { conversationId: id, agentId, invitedBy: user.id });
        return agent.handle;
      });
      await announce(ctx, { conversationId: id, byUserId: user.id, agentHandle: handle, verb: INVITED_VERB });
      // 다른 Gateway 의 에이전트가 처음 들어오면 그 Gateway 에 채널 프롬프트를 한 번 — 채널 멤버 추가와 같은 꼴(channels/actions.ts)
      for (const gatewayId of await channelGatewayIds(ctx.db, session.channelId))
        if (!gatewaysBefore.includes(gatewayId)) await syncPromptToGateway(ctx, session.channelId, gatewayId);
      return { invited: await emitInvited(ctx, session) };
    }),
  );

  /**
   * 내보내기 — 그 대화(스레드 포함)에서 그 에이전트의 열린 런을 사람 「중지」와 같은 길로 멈추고(걸린 승인은 cancelled), 시스템 메시지
   * 하나와 conversation.agents. 초대하지 않은 에이전트면 404
   */
  fastify.delete(
    "/api/v1/orgs/:orgSlug/conversations/:id/agents/:agentId",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => {
      const { id, agentId } = parseParams(AgentParams, request.params);
      const user = sessionUser(request);
      const session = await loadInvitable(ctx, id, user);
      await assertInviteSeat(
        ctx.db,
        session.channel,
        { id: user.id, role: user.role, workspaceId: user.workspaceId },
        "remove",
      );
      await assertConversationWritable(ctx.db, id, user.workspaceId);
      await assertInviteWritable(ctx, session.channel, user.role);
      if (!(await deleteInvite(ctx.db, { conversationId: id, agentId })))
        throw apiError("NOT_FOUND", "agent is not invited to this conversation");
      // 행을 먼저 지운다 — 멈추는 사이 도착한 정본·릴레이 멘션은 이미 「세션 밖」으로 읽힌다
      await ctx.orchestrator.abortConversationAgent(id, agentId);
      const handle = (await getAgent(ctx.db, agentId))?.handle ?? "알 수 없음";
      await announce(ctx, {
        conversationId: id,
        byUserId: user.id,
        agentHandle: handle,
        verb: "이 세션에서 내보냈습니다",
      });
      return { invited: await emitInvited(ctx, session) };
    }),
  );
}

/**
 * 읽기 전용 DM·그룹 DM(원래 에이전트 보관·꺼짐, 주인 강등, 그룹 DM 의 사람이 비활성 등)에는 초대·내보내기도 409 DM_READ_ONLY — 글 보내기와
 * 같은 판정(dms/service.ts assertDmWritable). 웹은 그 자리에서 단추를 숨긴다(useCanInviteHere). 일반 채널은 보관 판정(assertConversationWritable)만
 */
async function assertInviteWritable(
  ctx: InvitedAgentsRouteContext,
  channel: ChannelRecord,
  role: TeamRole | undefined,
): Promise<void> {
  if (isChannelLike(channel)) return;
  await assertDmWritable(ctx.db, channel, role);
}

/** 읽을 수 있는 그 대화와 채널 — 없거나 못 읽으면 404. 자리(일반 채널·DM·그룹 DM)의 판정은 assertInviteSeat */
async function loadInvitable(
  ctx: InvitedAgentsRouteContext,
  conversationId: string,
  user: { id: string; workspaceId: string },
): Promise<{ channelId: string; conversationId: string; channel: ChannelRecord }> {
  const conversation = await getReadableConversation(ctx.db, conversationId, user.workspaceId, user.id);
  const channel = conversation && (await getChannel(ctx.db, conversation.channelId));
  if (!conversation || !channel) throw apiError("NOT_FOUND", "conversation not found");
  return { channelId: conversation.channelId, conversationId, channel };
}

/** 초대·내보내기 알림 — 세션 닫기 알림과 같은 info 시스템 메시지 */
async function announce(
  ctx: InvitedAgentsRouteContext,
  input: { conversationId: string; byUserId: string; agentHandle: string; verb: string },
): Promise<void> {
  await createSystemMessage(ctx.db, ctx.bus, {
    conversationId: input.conversationId,
    kind: "info",
    bodyMd: await inviteNoticeBody(ctx.db, input),
  });
}

/** 그 대화의 초대 전체를 채널 룸에 알리고 돌려준다 */
export async function emitInvited(
  ctx: { db: Db; bus: ServerBus },
  session: { channelId: string; conversationId: string },
): Promise<InvitedAgent[]> {
  const invited = await listInvited(ctx.db, session.conversationId);
  const { channelId, conversationId } = session;
  await ctx.bus.emit("conversation.agents", { channelId, conversationId, invited });
  return invited;
}
