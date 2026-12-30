/**
 * 모델 목록 새로고침 — 러너가 프로그램의 설치·로그인·모델을 다시 확인한다. 바뀐 것은 러너 어댑터가 알려 모든 화면이 다시 받는다.
 * 대화의 설정 창은 에이전트로, 에이전트 만들기와 설정은 러너로 부른다. 상한은 러너마다 하나다
 */
import { Id } from "@dodok/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeConnectionManage, authorizeRead } from "../../auth/policies";
import { requirePolicy, requireSession } from "../../auth/roles";
import { sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { inSection } from "../../http/in-section";
import { parseParams, parseQuery } from "../../http/validate";
import { runnerPlacement } from "../agents/service";
import { findRunner, isOwner } from "../connections/owner";
import { recordRateLimit } from "../ops/http-limits";
import type { Limits } from "../ops/limits";
import { KeyedLimiter } from "../ops/ratelimit";
import type { OpsService } from "../ops/service";
import { askRunner, liveRunner, type RunnerLiveApi } from "./live";

export type ModelRefreshRouteContext = {
  auth: Auth;
  db: Db;
  workspaceId: string;
  runners: RunnerLiveApi | null;
  limits: Pick<Limits, "runnerModelsRefreshPerMin">;
  ops: Pick<OpsService, "record">;
  now: () => number;
};

const Params = z.object({ id: Id });
const Query = z.object({ quiet: z.literal("1").optional() });
/** 여러 사람이 창을 열어도 이 사이에는 한 번만 묻는다 */
export const QUIET_REFRESH_MS = 30_000;

export function registerModelRefreshRoutes(fastify: FastifyInstance, ctx: ModelRefreshRouteContext): void {
  const limiter = new KeyedLimiter({ perMin: ctx.limits.runnerModelsRefreshPerMin, now: ctx.now });
  const config = { orgOnly: true };

  /** 러너마다 마지막으로 물은 때 */
  const asked = new Map<string, number>();

  async function refresh(request: FastifyRequest, runnerId: string): Promise<{ ok: true }> {
    // 고르는 창이 열릴 때 스스로 묻는 것 — 사람이 누르는 한도를 쓰지 않는다. 방금 물었으면 그 답이 이미 가 있거나 곧 간다
    const quiet = parseQuery(Query, request.query).quiet !== undefined;
    if (quiet && ctx.now() - (asked.get(runnerId) ?? -Infinity) < QUIET_REFRESH_MS) return { ok: true };
    liveRunner(ctx.runners, runnerId);
    if (!ctx.runners?.hasCapability(runnerId, "modelsRefresh"))
      throw apiError("CONFLICT", "러너를 업데이트하면 모델 목록을 새로고침할 수 있습니다", {
        reason: "unsupported",
      });
    if (!quiet && !limiter.take(runnerId)) {
      recordRateLimit(ctx.ops, request);
      throw apiError("RATE_LIMITED", "모델 목록 새로고침이 너무 많습니다. 잠시 후 다시 시도하세요");
    }
    asked.set(runnerId, ctx.now());
    await askRunner(ctx.runners, (api) => api.modelsRefresh(runnerId));
    return { ok: true };
  }

  /** 에이전트 목록은 누구나 본다 — 그 러너가 무엇을 가졌는지는 답에 싣지 않는다 */
  fastify.post(
    "/api/v1/orgs/:orgSlug/agents/:id/models/refresh",
    { preHandler: requirePolicy(ctx, authorizeRead), config },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(Params, request.params);
      const placement = await runnerPlacement(ctx.db, id, sessionUser(request).workspaceId);
      if (placement?.provider !== "runner" || placement.runnerTokenId === null)
        throw apiError("NOT_FOUND", "runner agent not found");
      return refresh(request, placement.runnerTokenId);
    }),
  );

  fastify.post(
    "/api/v1/orgs/:orgSlug/runners/:id/models/refresh",
    { preHandler: requireSession(ctx), config },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(Params, request.params);
      const user = sessionUser(request);
      const runner = await findRunner(ctx.db, ctx.workspaceId, id);
      if (!runner) throw apiError("NOT_FOUND", "runner not found");
      authorizeConnectionManage({ role: user.role, ownsConnection: isOwner(runner.owner, user.id) });
      return refresh(request, id);
    }),
  );
}
