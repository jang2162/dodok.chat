/**
 * 앱의 러너 설정 REST(러너 설정 앱 스펙) — 그 러너의 주인·admin 이상(authorizeRunnerManage — 러너 에이전트의 「작업 디렉터리 밖 접근
 * 허용」 스위치(authorizeAgentPatch)와 같은 requireConnection 판정). 설정은 러너가 꺼져 있어도 저장되고, 다시 붙으면 hello 결과로
 * 간다. 제어 MCP 도구로는 바꾸지 않는다(에이전트가 자기 천장을 넓히지 못하게)
 */
import { released } from "../../db/section";
import {
  DEFAULT_RUNNER_SETTINGS,
  Id,
  type RunnerCeilingView,
  RunnerPathCheck,
  type RunnerPathCheckResult,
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
import { AdapterError } from "../../adapters/types";
import type { Logger } from "../../logger";
import { isOwner } from "../connections/owner";
import { recordRateLimit } from "../ops/http-limits";
import type { Limits } from "../ops/limits";
import type { OpsService } from "../ops/service";
import { KeyedLimiter } from "../ops/ratelimit";
import { runnerRowOf } from "./projects.routes";
import { getRunnerCeilingView, getRunnerSettings, saveRunnerSettings } from "./settings";
import { inSection } from "../../http/in-section";

/** 서버가 쓰는 러너 어댑터의 몫 — 러너 어댑터가 없으면 null(러너가 늘 꺼진 것처럼 보인다) */
export type RunnerSettingsApi = Pick<
  RunnerAdapter,
  "runnerInfo" | "hasCapability" | "pushSettings" | "pathCheck" | "settingsReport"
>;

export type RunnerSettingsRouteContext = {
  auth: Auth;
  db: Db;
  logger: Logger;
  workspaceId: string;
  runners: RunnerSettingsApi | null;
  limits: Pick<Limits, "runnerBrowsePerMin">;
  ops: Pick<OpsService, "record">;
  /** 레이트리밋 시계 — app.ts 의 limitClock(테스트가 주입) */
  now: () => number;
};

/**
 * GET·PUT 의 응답. version 0 은 아직 설정이 없다(settings 는 새 러너의 첫 값). report 는 붙은 러너가 마지막으로 알린 실효 판정(끊기면
 * null). supported 는 붙은 러너면 능력 appSettings, 꺼진 러너면 저장된 설정이 있는가(앱 설정을 받는 러너가 붙었거나 누가 저장했다).
 * ceiling 은 머신 천장 보기 — report 가 있으면 그 ceiling, 없으면(꺼짐) 러너가 마지막으로 알린 것(서버에 저장). 천장이 없으면 null
 */
export type RunnerSettingsView = {
  version: number;
  settings: RunnerSettings;
  report: RunnerSettingsReport | null;
  ceiling: RunnerCeilingView | null;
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
  // 경로 확인은 사람 머신의 파일 시스템을 본다 — 둘러보기(projects.routes.ts browseLimiter)와 같은 한도·같은 키(사용자 id)로
  // REST 상한 위에 한 번 더. 예산은 둘러보기와 따로다
  const pathCheckLimiter = new KeyedLimiter({ perMin: ctx.limits.runnerBrowsePerMin, now: ctx.now });
  const pathCheckLimit = async (request: FastifyRequest): Promise<void> => {
    if (pathCheckLimiter.take(sessionUser(request).id)) return;
    recordRateLimit(ctx.ops, request);
    throw apiError("RATE_LIMITED", "경로 확인 요청이 너무 많습니다");
  };
  /** 그 러너의 주인·admin 이상 — 없는 러너는 정책보다 먼저 404 */
  const manageRunner = async (request: FastifyRequest, id: string) => {
    const row = await runnerRowOf(ctx, id);
    const user = sessionUser(request);
    authorizeRunnerManage({ role: user.role, ownsConnection: isOwner(row.ownerUserId, user.id) });
    return row;
  };
  /** 붙은 러너가 앱 설정을 받는가 — 없으면 보내지도 묻지도 않는다 */
  const capable = (id: string) => ctx.runners?.hasCapability(id, "appSettings") ?? false;
  const viewOf = async (id: string, report: RunnerSettingsReport | null): Promise<RunnerSettingsView> => {
    const stored = await getRunnerSettings(ctx.db, id);
    const connected = (ctx.runners?.runnerInfo(id) ?? null) !== null;
    const live = connected ? (report ?? ctx.runners?.settingsReport(id) ?? null) : null;
    return {
      version: stored?.version ?? 0,
      settings: stored?.settings ?? DEFAULT_RUNNER_SETTINGS,
      report: live,
      ceiling: live ? live.ceiling : await getRunnerCeilingView(ctx.db, id),
      supported: connected ? capable(id) : stored !== undefined,
      connected,
    };
  };

  fastify.get(
    "/api/v1/orgs/:orgSlug/runners/:id/settings",
    session,
    inSection(ctx.db, async (request): Promise<RunnerSettingsView> => {
      const { id } = parseParams(RunnerParams, request.params);
      await manageRunner(request, id);
      return viewOf(id, null);
    }),
  );

  fastify.put(
    "/api/v1/orgs/:orgSlug/runners/:id/settings",
    session,
    inSection(ctx.db, async (request): Promise<RunnerSettingsView> => {
      const { id } = parseParams(RunnerParams, request.params);
      const row = await manageRunner(request, id);
      if (row.revokedAt !== null) throw apiError("CONFLICT", "runner token is revoked");
      const { settings, baseVersion } = parseBody(PutRunnerSettingsBody, request.body);
      const saved = await saveRunnerSettings(ctx.db, id, settings, sessionUser(request).id, baseVersion);
      ctx.logger.info(
        { userId: sessionUser(request).id, runnerId: id, version: saved.version },
        "runner settings saved",
      );
      // 붙은 러너에는 바로 보낸다 — 꺼져 있거나 답이 없으면 저장만 된 채로, 다시 붙으면 hello 결과로 간다
      const report = capable(id)
        ? ((await released(() => ctx.runners?.pushSettings(id, saved))) ?? null)
        : null;
      return viewOf(id, report);
    }),
  );

  /**
   * 앱이 루트(경로 모양)를 더하기 전 확인 — 러너가 붙어 있고 앱 설정을 받으면 그 경로가 디렉터리인지(목록은 받지 않는다), 아니면
   * { ok: null }(「확인 못 함」 — 일단 저장하면 다시 붙은 뒤 러너가 판정한다). 답이 늦으면 504 TIMEOUT
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runners/:id/path-check",
    { preHandler: [session.preHandler, pathCheckLimit] },
    inSection(ctx.db, async (request): Promise<RunnerPathCheckResult | { ok: null }> => {
      const { id } = parseParams(RunnerParams, request.params);
      await manageRunner(request, id);
      const req = parseBody(RunnerPathCheck, request.body);
      const runners = ctx.runners;
      if (!runners || !capable(id)) return { ok: null };
      try {
        return await released(() => runners.pathCheck(id, req));
      } catch (err) {
        // 기다리는 사이 끊겼으면 「확인 못 함」, 늦은 답·계약 밖 답은 askRunner(live.ts)와 같은 API 오류로
        if (err instanceof AdapterError && err.code === "ADAPTER_UNAVAILABLE") return { ok: null };
        if (err instanceof AdapterError) throw apiError(err.code, err.message);
        throw err;
      }
    }),
  );
}
