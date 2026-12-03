/**
 * 앱의 러너 설정 REST(러너 설정 앱 스펙) — 그 러너의 주인·admin 이상(authorizeRunnerManage — 러너 에이전트의 「작업 디렉터리 밖 접근
 * 허용」 스위치(authorizeAgentPatch)와 같은 requireConnection 판정). 설정은 러너가 꺼져 있어도 저장되고, 다시 붙으면 hello 결과로
 * 간다. 제어 MCP 도구로는 바꾸지 않는다(에이전트가 자기 천장을 넓히지 못하게)
 */
import {
  DEFAULT_RUNNER_SETTINGS,
  Id,
  type RunnerSettings,
  RunnerSettings as RunnerSettingsSchema,
  type RunnerSettingsReport,
} from "@dodok/shared";
import type { RunnerAdapter } from "@dodok/runner-adapter";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeRunnerManage } from "../../auth/policies";
import { requireSession } from "../../auth/roles";
import { sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { parseBody, parseParams } from "../../http/validate";
import type { Logger } from "../../logger";
import { isOwner } from "../connections/owner";
import { runnerRowOf } from "./projects.routes";
import { getRunnerSettings, saveRunnerSettings } from "./settings";

/** 서버가 쓰는 러너 어댑터의 몫 — 러너 어댑터가 없으면 null(러너가 늘 꺼진 것처럼 보인다) */
export type RunnerSettingsApi = Pick<RunnerAdapter, "runnerInfo" | "hasCapability">;

export type RunnerSettingsRouteContext = {
  auth: Auth;
  db: Db;
  logger: Logger;
  workspaceId: string;
  runners: RunnerSettingsApi | null;
};

/**
 * GET·PUT 의 응답. version 0 은 아직 설정이 없다(settings 는 새 러너의 첫 값). report 는 붙은 러너가 마지막으로 알린 실효 판정(끊기면
 * null). supported 는 붙은 러너면 능력 appSettings, 꺼진 러너면 저장된 설정이 있는가(앱 설정을 받는 러너가 붙었거나 누가 저장했다)
 */
export type RunnerSettingsView = {
  version: number;
  settings: RunnerSettings;
  report: RunnerSettingsReport | null;
  supported: boolean;
  connected: boolean;
};

const RunnerParams = z.object({ id: Id });
export const PutRunnerSettingsBody = z.object({
  settings: RunnerSettingsSchema,
  /** 그 사람이 본 버전(GET 의 version) — 지금과 다르면 409 CONFLICT */
  baseVersion: z.int().min(0),
});

export function registerRunnerSettingsRoutes(
  fastify: FastifyInstance,
  ctx: RunnerSettingsRouteContext,
): void {
  const session = { preHandler: requireSession(ctx) };
  /** 그 러너의 주인·admin 이상 — 없는 러너는 정책보다 먼저 404 */
  const manageRunner = (request: FastifyRequest, id: string) => {
    const row = runnerRowOf(ctx, id);
    const user = sessionUser(request);
    authorizeRunnerManage({ role: user.role, ownsConnection: isOwner(row.ownerUserId, user.id) });
    return row;
  };
  const viewOf = (id: string, report: RunnerSettingsReport | null): RunnerSettingsView => {
    const stored = getRunnerSettings(ctx.db, id);
    const connected = (ctx.runners?.runnerInfo(id) ?? null) !== null;
    return {
      version: stored?.version ?? 0,
      settings: stored?.settings ?? DEFAULT_RUNNER_SETTINGS,
      report,
      supported: connected ? (ctx.runners?.hasCapability(id, "appSettings") ?? false) : stored !== undefined,
      connected,
    };
  };

  fastify.get("/api/v1/runners/:id/settings", session, async (request): Promise<RunnerSettingsView> => {
    const { id } = parseParams(RunnerParams, request.params);
    manageRunner(request, id);
    return viewOf(id, null);
  });

  fastify.put("/api/v1/runners/:id/settings", session, async (request): Promise<RunnerSettingsView> => {
    const { id } = parseParams(RunnerParams, request.params);
    const row = manageRunner(request, id);
    if (row.revokedAt !== null) throw apiError("CONFLICT", "runner token is revoked");
    const { settings, baseVersion } = parseBody(PutRunnerSettingsBody, request.body);
    const saved = saveRunnerSettings(ctx.db, id, settings, sessionUser(request).id, baseVersion);
    ctx.logger.info(
      { userId: sessionUser(request).id, runnerId: id, version: saved.version },
      "runner settings saved",
    );
    return viewOf(id, null);
  });
}
