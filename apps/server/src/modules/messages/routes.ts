import { EditMessageBody, Id } from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeRead } from "../../auth/policies";
import { requirePolicy } from "../../auth/roles";
import { sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import type { ServerBus } from "../../realtime/bus";
import { apiError } from "../../http/errors";
import { parseBody, parseParams, parseQuery } from "../../http/validate";
import { resetAutoTitleOf } from "../conversations/service";
import { getReadableConversation } from "../conversations/store";
import type { Orchestrator } from "../runs/orchestrator";
import { eraseInteraction } from "../surfaces/erase";
import {
  deleteMessage,
  editMessage,
  getReadableMessage,
  getThreadRoot,
  hydrateForClient,
  listMessages,
  MESSAGE_PAGE_MAX,
} from "./service";
import { inSection } from "../../http/in-section";

export type MessageRouteContext = {
  auth: Auth;
  db: Db;
  bus: ServerBus;
  workspaceId: string;
  orchestrator: Pick<Orchestrator, "abort">;
};

const ConversationParams = z.object({ id: Id });
const MessageParams = z.object({ id: Id });
const InteractionParams = z.object({ id: Id, interactionId: Id });
const ThreadParams = z.object({ id: Id, rootId: Id });
export const HistoryQuery = z
  .object({
    beforeSeq: z.coerce.number().int().min(1).optional(),
    afterSeq: z.coerce.number().int().min(0).optional(),
    around: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(MESSAGE_PAGE_MAX).default(50),
  })
  .refine((q) => q.around === undefined || (q.beforeSeq === undefined && q.afterSeq === undefined), {
    message: "around는 beforeSeq, afterSeq와 함께 사용할 수 없습니다",
  });

/**
 * 메시지 전송은 wire(message.send) 로만 — REST 는 세션의 히스토리 페이징. 채널 경로 목록(`/channels/:id/messages`·
 * `/channels/:id/threads/:rootId/messages`)은 걷었다 — 타임라인은 세션마다다(채널 세션 계획 판정 PS5)
 */
export function registerMessageRoutes(fastify: FastifyInstance, ctx: MessageRouteContext): void {
  /**
   * 세션 타임라인 — 그 대화의 루트와 채널에도 보낸 답글(channel 범위, 스레드 글 채널에도 보이기 설계). seq 는 채널 번호라 around 가
   * 보통 답글 seq 면 그 루트를, 채널에도 보낸 답글이면 그 글을 가운데로
   */
  fastify.get(
    "/api/v1/orgs/:orgSlug/conversations/:id/messages",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ConversationParams, request.params);
      const { around, ...query } = parseQuery(HistoryQuery, request.query);
      const user = sessionUser(request);
      const conversation = await getReadableConversation(ctx.db, id, user.workspaceId, user.id);
      if (!conversation) throw apiError("NOT_FOUND", "conversation not found");
      return listMessages(ctx.db, conversation.channelId, {
        ...query,
        aroundSeq: around,
        conversationId: conversation.id,
        scope: "channel",
      });
    }),
  );

  /** 세션 안의 스레드 — 루트와 답글, 오래된 순. 루트가 그 대화의 것이어야 하고(아니면 404), root 는 페이지가 거기까지 닿지 않아도 늘 싣는다 */
  fastify.get(
    "/api/v1/orgs/:orgSlug/conversations/:id/threads/:rootId/messages",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id, rootId } = parseParams(ThreadParams, request.params);
      const { around, ...query } = parseQuery(HistoryQuery, request.query);
      const user = sessionUser(request);
      const conversation = await getReadableConversation(ctx.db, id, user.workspaceId, user.id);
      if (!conversation) throw apiError("NOT_FOUND", "conversation not found");
      const root = await getThreadRoot(ctx.db, conversation.channelId, rootId);
      if (!root || root.conversationId !== conversation.id) throw apiError("NOT_FOUND", "thread not found");
      const page = await listMessages(ctx.db, conversation.channelId, {
        ...query,
        aroundSeq: around,
        scope: { threadRootId: rootId },
        conversationId: conversation.id,
      });
      return { root: (await hydrateForClient(ctx.db, [root]))[0], ...page };
    }),
  );
  /**
   * 메시지 하나와 그 자리(메시지 링크 스펙 「주소」) — 링크를 열 때 seq·대화를 얻고, 인용 카드가 그린다. 읽기 판정은 세션 타임라인과 같고
   * 못 읽거나 없으면 404(남의 DM 의 메시지도 없는 메시지와 같다)
   */
  fastify.get(
    "/api/v1/orgs/:orgSlug/messages/:id",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(MessageParams, request.params);
      const user = sessionUser(request);
      const found = await getReadableMessage(ctx.db, id, user.workspaceId, user.id);
      if (!found) throw apiError("NOT_FOUND", "message not found");
      return { ...found, message: (await hydrateForClient(ctx.db, [found.message]))[0] };
    }),
  );

  /**
   * 자기 글 고치기(메시지 수정·삭제 스펙 5.2) — 작성자 본인의 사람 글만. 못 읽으면 404 가 권한보다 먼저(워크스페이스 밖 글도 404), 거절
   * 순서와 판정은 editMessage. 고친 글은 wire message.updated 로도 퍼진다
   */
  fastify.patch(
    "/api/v1/orgs/:orgSlug/messages/:id",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(MessageParams, request.params);
      const { bodyMd } = parseBody(EditMessageBody, request.body);
      const user = sessionUser(request);
      if (!(await getReadableMessage(ctx.db, id, user.workspaceId, user.id)))
        throw apiError("NOT_FOUND", "message not found");
      return { message: await editMessage(ctx.db, ctx.bus, { messageId: id, userId: user.id, bodyMd }) };
    }),
  );

  /**
   * 글 지우기(메시지 수정·삭제 스펙 5.2) — 권한은 대화 종류마다(auth/message-access.ts canDeleteMessage). 못 읽으면 404 가 먼저, 판정·뒤처리는
   * deleteMessage. 흔적 모양(본문·첨부·반응이 빈 글)으로 답하고 wire message.updated 로도 퍼진다
   */
  fastify.delete(
    "/api/v1/orgs/:orgSlug/messages/:id",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(MessageParams, request.params);
      const user = sessionUser(request);
      if (!(await getReadableMessage(ctx.db, id, user.workspaceId, user.id)))
        throw apiError("NOT_FOUND", "message not found");
      const message = await deleteMessage(
        ctx.db,
        ctx.bus,
        {
          abortRun: (runId) => ctx.orchestrator.abort(runId),
          logger: request.log,
          resetAutoTitle: resetAutoTitleOf,
        },
        { messageId: id, userId: user.id },
      );
      return { message };
    }),
  );

  /** 폼으로 보낸 내용 삭제(A2UI 스펙 5부 「보낸 값」) — 보낸 사람과 관리자. 누가 되는지와 404 의 까닭은 eraseInteraction */
  fastify.delete(
    "/api/v1/orgs/:orgSlug/messages/:id/interactions/:interactionId",
    { preHandler: requirePolicy(ctx, authorizeRead), config: { orgOnly: true } },
    inSection(ctx.db, async (request) => {
      const { id, interactionId } = parseParams(InteractionParams, request.params);
      const user = sessionUser(request);
      const message = await eraseInteraction(
        {
          db: ctx.db,
          bus: ctx.bus,
          workspaceId: user.workspaceId,
          abortRun: (runId) => ctx.orchestrator.abort(runId),
          logger: request.log,
        },
        { messageId: id, interactionId, userId: user.id },
      );
      return { message };
    }),
  );
}
