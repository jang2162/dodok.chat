import { inSection } from "../../http/in-section";
import { CloseSubsessionBody, Id, OpenSubsessionsBody } from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeConversationManage } from "../../auth/policies";
import { requireSession, sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { parseBody, parseParams } from "../../http/validate";
import { conversationActor } from "../conversations/service";
import { getReadableConversation } from "../conversations/store";
import type { SubsessionService } from "./service";

export type SubsessionRouteContext = {
  auth: Auth;
  db: Db;
  workspaceId: string;
  subsessions: Pick<SubsessionService, "openByPerson" | "closeByPerson">;
};

const Params = z.object({ id: Id });

/**
 * 사람이 서브세션을 열고 닫는다(서브세션 스펙 「열기 — 사람」·「닫기와 결과」). 못 읽는 대화(남의 DM·참여하지 않은 그룹 DM)는 역할 판정보다
 * 먼저 404. 열기의 권한은 세션 정책(서비스가 본다), 닫기는 세션 닫기와 같은 사람(만든 사람 — 에이전트가 연 것이면 그 위임자 런을 시킨
 * 사람 — ·세션 관리자·admin 이상). 열린 자손이 있으면 cascade 없이는 409(details.openSubsessions), cascade 면 결과를 지키며 자손도 닫는다
 */
export function registerSubsessionRoutes(fastify: FastifyInstance, ctx: SubsessionRouteContext): void {
  fastify.post(
    "/api/v1/orgs/:orgSlug/conversations/:id/subsessions",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request, reply) => {
      const user = sessionUser(request);
      const { id } = parseParams(Params, request.params);
      const body = parseBody(OpenSubsessionsBody, request.body);
      if (!(await getReadableConversation(ctx.db, id, user.workspaceId, user.id)))
        throw apiError("NOT_FOUND", "conversation not found");
      const result = await ctx.subsessions.openByPerson({
        userId: user.id,
        parentConversationId: id,
        ...(body.originMessageId === undefined ? {} : { originMessageId: body.originMessageId }),
        targets: body.targets,
      });
      return reply.code(201).send(result);
    }),
  );

  fastify.post(
    "/api/v1/orgs/:orgSlug/conversations/:id/close-subsession",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => {
      const user = sessionUser(request);
      const { id } = parseParams(Params, request.params);
      const body = parseBody(CloseSubsessionBody, request.body ?? {});
      const current = await getReadableConversation(ctx.db, id, user.workspaceId, user.id);
      if (!current) throw apiError("NOT_FOUND", "conversation not found");
      if (current.subsession === undefined) throw apiError("VALIDATION", "서브세션이 아닙니다");
      authorizeConversationManage(user.role, await conversationActor(ctx.db, current, user.id));
      const conversation = await ctx.subsessions.closeByPerson({
        userId: user.id,
        conversationId: id,
        ...(body.result === undefined ? {} : { result: body.result }),
        ...(body.cascade === undefined ? {} : { cascade: body.cascade }),
      });
      return { conversation };
    }),
  );
}
