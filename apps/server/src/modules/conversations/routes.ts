import { ConversationPatch, Id, ListConversationsQuery, roleAtLeast } from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeConversationManage, authorizeRead } from "../../auth/policies";
import { requirePolicy } from "../../auth/roles";
import { requireSession, sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { parseBody, parseParams, parseQuery } from "../../http/validate";
import type { ServerBus } from "../../realtime/bus";
import { isSessionManager, loadReadableChannel } from "../channels/service";
import type { Orchestrator } from "../runs/orchestrator";
import type { SubsessionService } from "../subsessions/service";
import { hydrateSubsession } from "../subsessions/store";
import {
  conversationActor,
  hideClosedConversations,
  hideConversation,
  listConversations,
  renameConversation,
  setConversationClosed,
} from "./service";
import { getReadableConversation } from "./store";
import { inSection } from "../../http/in-section";

export type ConversationRouteContext = {
  auth: Auth;
  db: Db;
  bus: ServerBus;
  workspaceId: string;
  /** 닫기가 그 대화의 열린 런을 멈출 때 */
  orchestrator: Pick<Orchestrator, "abortConversation">;
  /** 서브세션 연쇄 닫기·결과(subsessions/service.ts) — 없으면 위임을 건드리지 않는다 */
  subsessions?: Pick<SubsessionService, "closeHooks">;
};

const ChannelParams = z.object({ id: Id });
const ConversationParams = z.object({ id: Id });

/** 세션 목록·하나·제목·닫기(채널 세션 스펙 「wire·REST」 장). 만들기 REST 는 없다 — 첫 message.send 가 만든다(결정 7). 메시지 목록은 messages/routes.ts */
export function registerConversationRoutes(fastify: FastifyInstance, ctx: ConversationRouteContext): void {
  fastify.get(
    "/api/v1/orgs/:orgSlug/channels/:id/conversations",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      const query = parseQuery(ListConversationsQuery, request.query);
      const user = sessionUser(request);
      await loadReadableChannel(ctx.db, id, user.workspaceId, user.id);
      return listConversations(ctx.db, id, query);
    }),
  );

  /** 세션 하나 — 웹의 세션 머리(제목·닫힘)와 주소의 채널 대조가 읽는다. 다른 워크스페이스·남의 DM 의 세션은 404 */
  fastify.get(
    "/api/v1/orgs/:orgSlug/conversations/:id",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ConversationParams, request.params);
      const user = sessionUser(request);
      const conversation = await getReadableConversation(ctx.db, id, user.workspaceId, user.id);
      if (!conversation) throw apiError("NOT_FOUND", "conversation not found");
      return { conversation: await hydrateSubsession(ctx.db, conversation) };
    }),
  );

  /**
   * 세션 목록에서 지우기(비활성 항목 숨김 스펙 4.3) — 다시 열 수 있는 사람(만든 사람·세션 관리자·admin 이상). 닫힌 세션만(열려 있으면
   * 409). 지운 세션도 링크로는 열린다
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/conversations/:id/hide",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => {
      const user = sessionUser(request);
      const { id } = parseParams(ConversationParams, request.params);
      const current = await getReadableConversation(ctx.db, id, user.workspaceId, user.id);
      if (!current) throw apiError("NOT_FOUND", "conversation not found");
      authorizeConversationManage(user.role, await conversationActor(ctx.db, current, user.id));
      await hideConversation(ctx.db, ctx.bus, id);
      return { ok: true };
    }),
  );

  /** 그 채널의 닫힌 세션 모두 지우기 — 세션 관리자·admin 이상은 모두, 그 밖은 자기가 만든 세션만 */
  fastify.post(
    "/api/v1/orgs/:orgSlug/channels/:id/conversations/hide-inactive",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      const user = sessionUser(request);
      const channel = await loadReadableChannel(ctx.db, id, user.workspaceId, user.id);
      const manager =
        roleAtLeast(user.role, "admin") ||
        channel.kind === "direct" ||
        (await isSessionManager(ctx.db, id, user.id));
      return { hidden: await hideClosedConversations(ctx.db, ctx.bus, id, manager ? undefined : user.id) };
    }),
  );

  /** 제목 바꾸기·닫기·다시 열기 — 만든 사람·세션 관리자·admin 이상(authorizeConversationManage). 둘 다 오면 제목부터 */
  fastify.patch(
    "/api/v1/orgs/:orgSlug/conversations/:id",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => {
      const user = sessionUser(request);
      const { id } = parseParams(ConversationParams, request.params);
      const patch = parseBody(ConversationPatch, request.body);
      // 남의 DM 의 세션은 역할 판정(403)보다 먼저 404 — auth/channel-access.ts
      const current = await getReadableConversation(ctx.db, id, user.workspaceId, user.id);
      if (!current) throw apiError("NOT_FOUND", "conversation not found");
      authorizeConversationManage(user.role, await conversationActor(ctx.db, current, user.id));
      let conversation = current;
      if (patch.title !== undefined)
        conversation = await renameConversation(ctx.db, ctx.bus, id, patch.title);
      if (patch.closed !== undefined) {
        conversation = await setConversationClosed(
          {
            db: ctx.db,
            bus: ctx.bus,
            runs: ctx.orchestrator,
            ...(ctx.subsessions ? { subsessions: ctx.subsessions.closeHooks } : {}),
          },
          {
            conversationId: id,
            byUserId: user.id,
            closed: patch.closed,
            ...(patch.cascade === undefined ? {} : { cascade: patch.cascade }),
            ...(patch.ifIdle === undefined ? {} : { ifIdle: patch.ifIdle }),
          },
        );
      }
      return { conversation: await hydrateSubsession(ctx.db, conversation) };
    }),
  );
}
