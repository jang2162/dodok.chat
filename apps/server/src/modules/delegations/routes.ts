import { Id } from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeRead } from "../../auth/policies";
import { requirePolicy } from "../../auth/roles";
import { sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { parseParams } from "../../http/validate";
import { assertConversationWritable, getReadableConversation } from "../conversations/store";
import type { DelegationService } from "./service";
import { getDelegation } from "./store";
import { delegationSummary } from "./summary";
import { inSection } from "../../http/in-section";

export type DelegationRouteContext = {
  auth: Auth;
  db: Db;
  workspaceId: string;
  delegations: Pick<DelegationService, "gatherNow">;
};

const DelegationParams = z.object({ id: Id });

/** 위임 REST — 「지금까지로 정리」(서브세션 스펙 「시간 초과」). 위임 상태 줄이 부른다 */
export function registerDelegationRoutes(fastify: FastifyInstance, ctx: DelegationRouteContext): void {
  /**
   * 모으는 중인 위임을 그 시점 결과로 곧장 정리한다 — 그 위임 대화에 쓸 수 있는 사람만. 읽지 못하는 대화(남의 DM·그룹 DM 비참여자)의
   * 위임은 없는 위임과 같이 404, 보관한 채널은 CHANNEL_ARCHIVED, 닫힌 대화는 CONVERSATION_CLOSED. 이미 정리로 넘어간 위임은 그대로 200
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/delegations/:id/gather-now",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(DelegationParams, request.params);
      const user = sessionUser(request);
      const d = await getDelegation(ctx.db, id);
      const readable =
        d === undefined
          ? undefined
          : await getReadableConversation(ctx.db, d.conversationId, user.workspaceId, user.id);
      if (!d || !readable) throw apiError("NOT_FOUND", "delegation not found");
      await assertConversationWritable(ctx.db, readable.id, user.workspaceId);
      await ctx.delegations.gatherNow(d.id, user.id);
      return { delegation: await delegationSummary(ctx.db, d.id) };
    }),
  );
}
