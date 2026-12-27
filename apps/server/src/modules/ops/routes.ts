/**
 * 운영 API(운영 보강 스펙 6장) — 전부 admin 이상(팀 스펙 「역할과 권한」 표). 사건은 OpsService 로만 읽고 쓴다(직접 쿼리하면 unacked 캐시와 어긋난다).
 * 응답은 shared 스키마로 한 번 파싱해서 보낸다 — 어기면 서버 버그라 500 INTERNAL
 */
import {
  OpsAckResult,
  OpsEventsPage,
  OpsRunsSummary,
  OpsSettings,
  OpsSettingsPatch,
  OpsSeverity,
  type RunnerProgram,
} from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeOpsRead } from "../../auth/policies";
import { requirePolicy, requireRole } from "../../auth/roles";
import { parseBody, parseQuery, parseStored } from "../../http/validate";
import { rescheduleAll } from "../automations/scheduler";
import { removeAllLinks } from "../documents/links";
import type { OpsService } from "./service";
import { getOpsSettings, patchOpsSettings } from "./settings";
import { buildOpsStatus, type OpsStatusContext } from "./status";
import { runsSummary, usageTrustedAmong } from "./summary";
import { inSection } from "../../http/in-section";

export type OpsRouteContext = OpsStatusContext & {
  auth: Auth;
  /** 쓰이는 프로그램(붙은 어댑터에 등록된 에이전트의 것) — 런 표의 usage 는 이 가운데 믿는 프로그램만 합친다 */
  programsInUse(): Promise<Iterable<RunnerProgram>>;
  ops: Pick<OpsService, "list" | "ack" | "unacked" | "countsSince">;
};

const RunsQuery = z.object({ days: z.enum(["1", "7"]).transform((d) => (d === "1" ? 1 : 7)) });
const EventsQuery = z.object({ cursor: z.string().optional(), severity: OpsSeverity.optional() });

export function registerOpsRoutes(fastify: FastifyInstance, ctx: OpsRouteContext): void {
  const admin = { preHandler: requireRole(ctx, "admin") };
  const now = ctx.now ?? (() => new Date());

  fastify.get(
    "/api/v1/orgs/:orgSlug/ops/status",
    { preHandler: requirePolicy(ctx, authorizeOpsRead) },
    inSection(ctx.db, async () => buildOpsStatus(ctx)),
  );

  fastify.get(
    "/api/v1/orgs/:orgSlug/ops/runs",
    admin,
    inSection(ctx.db, async (request) => {
      const { days } = parseQuery(RunsQuery, request.query);
      const summary = await runsSummary(ctx.db, {
        days,
        now: now(),
        ops: ctx.ops,
        workspaceId: ctx.workspaceId,
        usageTrustedPrograms: usageTrustedAmong(await ctx.programsInUse()),
      });
      return parseStored(OpsRunsSummary, summary, "ops runs summary");
    }),
  );

  fastify.get(
    "/api/v1/orgs/:orgSlug/ops/events",
    admin,
    inSection(ctx.db, async (request) => {
      const { cursor, severity } = parseQuery(EventsQuery, request.query);
      const page = await ctx.ops.list({
        ...(cursor === undefined ? {} : { cursor }),
        ...(severity === undefined ? {} : { severity }),
      });
      return parseStored(OpsEventsPage, page, "ops events page");
    }),
  );

  // 본문 없음 — 지금까지의 사건을 모두 확인 처리한다
  fastify.post(
    "/api/v1/orgs/:orgSlug/ops/events/ack",
    admin,
    inSection(ctx.db, async () =>
      parseStored(OpsAckResult, { acked: await ctx.ops.ack() }, "ops ack result"),
    ),
  );

  // 준 키만 바꾼다. 시간대가 바뀌면 켜진 예약의 다음 시각을 같은 트랜잭션에서 다시 센다(계획 판정 PA4) — 셀 수 없는 예약만 null 로
  // 멈추고 warn, 나머지 예약과 설정은 저장한다(rescheduleAll). DB 쓰기가 던지면 설정도 그대로.
  // 그대로면 다시 세지 않는다: 기한이 지나 틱을 기다리는 회차가 지금 뒤의 다음 회차로 밀려 조용히 빠진다
  fastify.patch(
    "/api/v1/orgs/:orgSlug/ops/settings",
    admin,
    inSection(ctx.db, async (request) => {
      const patch = parseBody(OpsSettingsPatch, request.body);
      const saved = await ctx.db.tx(async (tx) => {
        const before = (await getOpsSettings(tx, ctx.workspaceId)).timeZone;
        const settings = await patchOpsSettings(tx, ctx.workspaceId, patch);
        if (patch.publicDocuments === false) await removeAllLinks(tx, ctx.workspaceId);
        if (settings.timeZone !== before)
          await rescheduleAll(tx, ctx.workspaceId, settings.timeZone, now(), request.log);
        return settings;
      });
      return parseStored(OpsSettings, saved, "ops settings");
    }),
  );
}
