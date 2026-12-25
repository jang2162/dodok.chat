import { Id } from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeRead } from "../../auth/policies";
import { requirePolicy } from "../../auth/roles";
import { requireSession, sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { parseParams, parseQuery } from "../../http/validate";
import { loadReadableChannel } from "../channels/service";
import { getRunInWorkspace, listChannelRuns, listRunEvents } from "./store";
import { inSection } from "../../http/in-section";

export type RunRouteContext = { auth: Auth; db: Db; workspaceId: string };

/** REST 런 목록 한 페이지 상한 */
export const RUN_PAGE_MAX = 200;

const IdParams = z.object({ id: Id });
const RunListQuery = z.object({ limit: z.coerce.number().int().min(1).max(RUN_PAGE_MAX).default(50) });
const RunEventsQuery = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
  // 1 이면 서브에이전트 안 활동(subagentRunId 가 붙은 이벤트)도 싣는다 — 소속 칸을 모르는 클라이언트는 그 글을 본 답에 섞는다
  subagents: z.enum(["0", "1"]).default("0"),
});

/** 활동 패널용 런 조회(스펙 4장). 실시간 갱신은 wire run.state·run.event */
export function registerRunRoutes(fastify: FastifyInstance, ctx: RunRouteContext): void {
  const auth = { preHandler: requireSession(ctx) };

  const visibleRun = async (runId: string, user: { id: string; workspaceId: string }) => {
    const run = await getRunInWorkspace(ctx.db, runId, user.workspaceId, user.id);
    if (!run) throw apiError("NOT_FOUND", "run not found");
    return run;
  };

  fastify.get(
    "/api/v1/orgs/:orgSlug/channels/:id/runs",
    auth,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(IdParams, request.params);
      const { limit } = parseQuery(RunListQuery, request.query);
      const user = sessionUser(request);
      await loadReadableChannel(ctx.db, id, user.workspaceId, user.id);
      return { runs: await listChannelRuns(ctx.db, id, limit) };
    }),
  );

  fastify.get(
    "/api/v1/orgs/:orgSlug/runs/:id",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(IdParams, request.params);
      return { run: await visibleRun(id, sessionUser(request)) };
    }),
  );

  fastify.get(
    "/api/v1/orgs/:orgSlug/runs/:id/events",
    auth,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(IdParams, request.params);
      const { afterSeq, subagents } = parseQuery(RunEventsQuery, request.query);
      const run = await visibleRun(id, sessionUser(request));
      return { events: await listRunEvents(ctx.db, id, afterSeq, { attributed: subagents === "1" }), run };
    }),
  );
}
