import { isPlainChannel } from "../../auth/channel-access";
import { findAsync } from "../../async";
import { released } from "../../db/section";
import {
  AGENT_DOCUMENT_CALLS,
  type AgentDocumentToolName,
  type Approval,
  type Attachment,
  type ControlAccess,
  type ControlResult,
  findAgentAttachmentTool,
  findAgentBoardTool,
  findControlTool,
  findExternalControlTool,
  findRunnerControlTool,
  OpenBoardSubsessionsInput,
  type OpsStatus,
  type TeamRole,
} from "@dodok/shared";
import { authorizeRead } from "../../auth/policies";
import { roleOf } from "../../auth/roles";
import type { Db } from "../../db/client";
import { apiError, HttpError } from "../../http/errors";
import { parsePayload } from "../../http/validate";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { josa } from "../../util/josa";
import type { AgentActionContext } from "../agents/actions";
import { getAgent } from "../agents/service";
import type { ApprovalsService } from "../approvals/service";
import { boardWakeOf } from "../board/store";
import type { ChannelActionContext } from "../channels/actions";
import { getChannel } from "../channels/service";
import { latestOpenConversation } from "../conversations/store";
import { createSystemMessage } from "../messages/service";
import type { Limits } from "../ops/limits";
import { KeyedLimiter, monotonicNow } from "../ops/ratelimit";
import type { OpsService } from "../ops/service";
import { getRun } from "../runs/store";
import type { z } from "zod";
import { type Confirmations, createConfirmations, userHandle } from "./confirm";
import {
  agentBoardHandlerFor,
  agentDocumentHandlerFor,
  type AnyHandler,
  type HandlerContext,
  handlerFor,
  externalHandlerFor,
  hasRunnerControl,
  NO_OWNERSHIP,
  ownershipOf,
  READ_ATTACHMENT,
  readableAttachment,
  runnerHandlerFor,
} from "./handlers";
import type { RunnerOpsContext } from "../runners/projects.routes";
import { createAttachmentGrants } from "./attachment-grants";
import { type Principal, principalForOpenRun } from "./principal";

// 제어 서비스(제어 MCP 스펙 「실행 흐름」 장) — 바깥 MCP 클라이언트(/mcp)와 채널 안 에이전트(러너·플러그인)가 같은 입구로 부른다.
// 레이트(사람마다 — 개인 토큰과 그 사람이 시킨 에이전트가 한 버킷) → 도구 찾기 → 입력 Zod → 역할(그때 읽은 시킨 사람의 역할, REST 와 같은 정책 함수) → (채널 안 에이전트의 쓰기면) 확인 카드
// → 허용 뒤 역할 다시 → 실행(REST 와 같은 액션 함수) → 운영 사건·시스템 메시지. 결과는 던지지 않고 ControlResult 로 돌려준다

export type ControlDeps = {
  db: Db;
  bus: ServerBus;
  logger: Logger;
  workspaceId: string;
  ops: Pick<OpsService, "record">;
  limits: Pick<Limits, "controlPerMin" | "controlWritePerMin">;
  approvals: Pick<ApprovalsService, "openControl" | "closeControl">;
  channels: ChannelActionContext;
  agents: AgentActionContext;
  opsStatus(): Promise<OpsStatus>;
  /** 레이트리밋 시계(ms) — 테스트 주입. 기본 단조 시계 */
  now?: () => number;
  /** 카드 시각·검색 날짜의 벽시계 */
  clock?: () => Date;
  /** 확인 카드 기한 — 기본 CONTROL_CONFIRM_TTL_MS(10분). 브리지 주체는 bridgeConfirmTtlMs(없으면 이 값, 그것도 없으면 5분) */
  confirmTtlMs?: number;
  bridgeConfirmTtlMs?: number;
  /** 「이 러너 설정 제어」 도구(러너 봇 2부 스펙 T8)·업데이트 대기(T16) — 러너 REST 와 같은 문맥. 없으면 그 도구는 ADAPTER_UNAVAILABLE */
  runner?: RunnerOpsContext;
  /** 웹 오리진(PUBLIC_URL) — 채널 안 에이전트가 트리거 글에 링크된 DM 대화를 그 런에서 읽는다(handlers.ts conversationReaderOf) */
  appOrigin?: string;
  /** 서브세션 도구(access agent). 없으면 그 도구는 ADAPTER_UNAVAILABLE */
  subsessions?: HandlerContext["subsessions"];
  /** 문서 도구. 없으면 ADAPTER_UNAVAILABLE */
  documents?: HandlerContext["documents"];
  /** 현황판 도구. 없으면 ADAPTER_UNAVAILABLE */
  board?: HandlerContext["board"];
};

export type ControlService = {
  /** 도구 하나를 부른다. 절대 던지지 않는다 — 오류는 { ok: false, error: { code, message } }(ErrorCode 그대로) */
  call(principal: Principal, tool: string, args: unknown, callId?: string): Promise<ControlResult>;
  /** 도구 read_attachment 가 준 허락으로 첨부를 연다. 그 사이 못 읽게 됐거나 실행이 끝났으면 undefined */
  redeemAttachment(
    grant: string,
    by: { connectionId: string; attachmentId: string },
  ): Promise<{ attachment: Attachment; sha: string } | undefined>;
  /** 런이 끝나면 오케스트레이터가 부른다 — 그 런의 대기 카드를 cancelled 로, 기다리던 호출은 EXPIRED */
  onRunEnded(runId: string): Promise<void>;
  /** 승인 서비스가 확인 카드를 닫은 뒤 부른다 — 기다리던 호출을 이어 가거나 끝낸다 */
  onApprovalSettled(approval: Approval): void;
};

const ROLES: readonly TeamRole[] = ["member", "admin", "owner"];

/**
 * 바꾼 값을 남기지 않는다 — 운영 사건 detail 은 누가·어디·무엇(도구)만(스펙 「실행 흐름」 장). 선택 키도 늘 싣는다(없으면 null) —
 * 묶인 줄의 detail 은 병합이라 빠진 키에 앞 기록의 값이 남는다
 */
type ChangeDetail = {
  userId: string;
  via: Principal["via"];
  agentId: string | null;
  tool: string;
  channelId: string | null;
  targetAgentId: string | null;
};

export function createControlService(deps: ControlDeps): ControlService {
  const { db, logger, workspaceId } = deps;
  const clock = deps.clock ?? (() => new Date());
  const now = deps.now ?? monotonicNow;
  const allCalls = new KeyedLimiter({ perMin: deps.limits.controlPerMin, now });
  const writeCalls = new KeyedLimiter({ perMin: deps.limits.controlWritePerMin, now });
  const confirmations: Confirmations = createConfirmations({
    db,
    logger,
    approvals: deps.approvals,
    workspaceId,
    now: clock,
    ...(deps.confirmTtlMs === undefined ? {} : { ttlMs: deps.confirmTtlMs }),
    ...(deps.bridgeConfirmTtlMs === undefined ? {} : { bridgeTtlMs: deps.bridgeConfirmTtlMs }),
  });
  const grants = createAttachmentGrants(now);
  const ctx: HandlerContext = {
    grants,
    db,
    workspaceId,
    channels: deps.channels,
    agents: deps.agents,
    opsStatus: deps.opsStatus,
    now: clock,
    ...(deps.runner === undefined ? {} : { runner: deps.runner }),
    ...(deps.appOrigin === undefined ? {} : { appOrigin: deps.appOrigin }),
    ...(deps.subsessions === undefined ? {} : { subsessions: deps.subsessions }),
    ...(deps.documents === undefined ? {} : { documents: deps.documents }),
    ...(deps.board === undefined ? {} : { board: deps.board }),
  };

  /**
   * 도구 찾기 — 제어 도구, 개인 토큰이면 바깥 전용 도구, 그리고 러너 경로에서 「이 러너 설정 제어」를 켠 그 러너의 봇이 부를 때만 러너 제어 도구(T7). 그 밖(`/mcp`·
   * 브리지·켜지 않은 봇·프로젝트 에이전트)에서는 모르는 도구다
   */
  async function toolFor(
    p: Principal,
    name: string,
  ): Promise<
    { tool: { name: string; input: z.ZodType; access: ControlAccess }; handler: AnyHandler } | undefined
  > {
    const control = findControlTool(name);
    if (control)
      return {
        // 항목 칸은 모델에게 늘 보이지는 않는다(controlToolsFor) — 서버는 늘 받는다
        tool:
          control.name === "open_subsessions" ? { ...control, input: OpenBoardSubsessionsInput } : control,
        handler: handlerFor(control),
      };
    const external = p.via === "pat" ? findExternalControlTool(name) : undefined;
    if (external) return { tool: external, handler: externalHandlerFor(external) };
    const document = p.via === "agent" && p.runId !== undefined ? agentDocumentHandlerFor(name) : undefined;
    const board = p.via === "agent" && p.runId !== undefined ? findAgentBoardTool(name) : undefined;
    const attachment = p.via === "agent" && p.runId !== undefined ? findAgentAttachmentTool(name) : undefined;
    if (attachment) return { tool: { ...attachment, access: "read" }, handler: READ_ATTACHMENT };
    if (board) return { tool: board, handler: agentBoardHandlerFor(board) };
    if (document)
      return {
        tool: {
          name,
          input: AGENT_DOCUMENT_CALLS[name as AgentDocumentToolName],
          access: document.reads ? "read" : "agent",
        },
        handler: document,
      };
    const runner = findRunnerControlTool(name);
    if (runner && (await hasRunnerControl(ctx, p)))
      return { tool: runner, handler: runnerHandlerFor(runner) };
    return undefined;
  }

  /**
   * 사람마다 — 같은 사람의 개인 토큰과 그 사람이 시킨 에이전트들은 한 버킷이다(에이전트를 늘려 상한을 곱하지 못하게).
   * 시킨 사람이 없는 자동화 사슬은 사람이 없으니 (via, 에이전트)마다 센다
   */
  const principalKey = (p: Principal) =>
    p.userId === null ? `${p.via}:-:${p.agentId ?? "-"}` : `user:${p.userId}`;

  function limited(bucket: KeyedLimiter, p: Principal): boolean {
    if (bucket.take(principalKey(p))) return false;
    db.detached(() => void deps.ops.record({ kind: "ratelimit", key: `control:${p.via}`, severity: "info" }));
    return true;
  }

  /** 시킨 사람이 없으면(자동화 글로 시작한 사슬) 읽기만 — member 만큼 읽는다 */
  async function roleFor(p: Principal, write: boolean): Promise<TeamRole | undefined> {
    if (p.userId === null) {
      if (write) throw apiError("FORBIDDEN", "사람이 요청한 실행에서만 변경할 수 있습니다");
      return "member";
    }
    return roleOf(db, workspaceId, p.userId);
  }

  /**
   * 같은 REST 정책 함수로 판정하고, 거절이면 「이 일은 admin 이상만 할 수 있습니다(요청한 사람: @mia, member)」로 다시 쓴다. 최소 역할은
   * 정책 함수에 역할을 하나씩 넣어 본다 — 도구마다 역할 표를 따로 두지 않는다(계획 판정 PC1)
   */
  async function authorize(
    handler: AnyHandler,
    p: Principal,
    role: TeamRole | undefined,
    raw: Record<string, unknown>,
  ): Promise<void> {
    try {
      await handler.authorize(role, raw, ownershipOf(db, workspaceId, p.userId, p.runnerTokenId));
    } catch (err) {
      if (!(err instanceof HttpError) || err.body.code !== "FORBIDDEN") throw err;
      const min = await findAsync(ROLES, async (r) => passes(handler, r, raw));
      const need = min === undefined ? "이 일은 할 수 없습니다" : `이 일은 ${min} 이상만 할 수 있습니다`;
      const who = p.userId === null ? undefined : `@${(await userHandle(db, p.userId)) ?? "알 수 없음"}`;
      const current = role ?? "멤버 아님";
      const why = p.via === "agent" ? `(요청한 사람: ${who}, ${current})` : `(현재 역할: ${current})`;
      throw apiError("FORBIDDEN", `${need}${why}`);
    }
  }

  async function run(p: Principal, toolName: string, args: unknown, callId?: string): Promise<unknown> {
    return db.section(async () => {
      const found = await toolFor(p, toolName);
      // 채널 안 에이전트 런 전용 도구(access agent — 서브세션)는 그 밖의 주체에게 모르는 도구와 같다 — 입력 파싱·레이트보다 먼저 거절해
      // 바깥 클라이언트에 VALIDATION 으로 도구의 존재가 드러나지 않고, 그 호출이 버킷을 쓰지 않게
      if (found?.tool.access === "agent" && (p.via !== "agent" || p.runId === undefined))
        throw apiError("NOT_FOUND", `unknown tool: ${toolName}`);
      if (limited(allCalls, p)) throw apiError("RATE_LIMITED", "제어 도구 호출이 너무 많습니다");
      if (!found) throw apiError("NOT_FOUND", `unknown tool: ${toolName}`);
      const { tool, handler } = found;
      // agent 접근은 쓰기 버킷·쓰기 역할(시킨 사람 필수)을 지나지만 확인 카드와 변경 기록(운영 사건·시스템 줄)은 없다 — 자기 대화 안의
      // 일이고 언제든 닫을 수 있다(서브세션 스펙). 카드·기록은 write 만
      const write = tool.access !== "read";
      if (write && limited(writeCalls, p)) throw apiError("RATE_LIMITED", "제어 도구 쓰기가 너무 많습니다");
      const wake = p.userId === null && p.runId !== undefined ? await boardWakeOf(db, p.runId) : undefined;
      // 사람 없이 깨어난 담당 봇은 자기 현황판만 쓴다. 허용 목록이다 — 여기 없는 쓰기는 뒤에 생겨도 막힌다. 도는 사이 담당에서 빠졌으면
      // 그때부터 아무것도 못 쓴다
      if (wake && write && !(handler.unattended === "board" && wake.manager))
        throw apiError("FORBIDDEN", "사람 없이 실행된 담당 봇은 자기 현황판만 수정할 수 있습니다");
      const input = parsePayload(tool.input, args);
      const raw = args as Record<string, unknown>;
      // 접근 판정(남의 DM 은 NOT_FOUND)이 역할 판정보다 먼저다 — auth/channel-access.ts
      await handler.access?.(ctx, input, p);
      await authorize(
        handler,
        p,
        await roleFor(p, write && !(handler.unattended === true || (handler.unattended && wake))),
        raw,
      );
      await handler.check?.(ctx, input);
      const confirmed = tool.access === "write" || (await handler.confirms?.(ctx, input, p)) === true;
      if (confirmed && p.via === "agent") {
        await confirm(p, tool.name, handler, input);
        // 허용 때 다시 — 기다리는 사이 강등·비활성화·보관이 있었을 수 있다(결정 7). 「이 러너 설정 제어」를 웹에서 껐을 수도 있다(T7)
        if (findRunnerControlTool(tool.name) && !(await hasRunnerControl(ctx, p)))
          throw apiError("FORBIDDEN", "이 봇의 ‘이 러너 설정 제어’가 꺼졌습니다");
        // 기다리는 사이 그 채널에서 빠졌거나 채널이 비공개가 됐을 수 있다 — 역할보다 먼저 다시 본다
        await handler.access?.(ctx, input, p);
        await authorize(handler, p, await roleFor(p, write), raw);
        await handler.check?.(ctx, input);
      }
      const data = await handler.run(ctx, input, p, callId);
      if (confirmed) await recordChange(p, tool.name, handler, input, data);
      return data;
    });
  }

  async function confirm(p: Principal, toolName: string, handler: AnyHandler, input: unknown) {
    if (p.userId === null || p.runId === undefined || p.agentId === undefined)
      throw apiError("FORBIDDEN", "사람이 요청한 실행에서만 변경할 수 있습니다");
    const { userId: requestedBy, runId, agentId } = p;
    const wording = await handler.wording?.(ctx, input);
    const summary = await handler.summary?.(ctx, input);
    const settled = await released(() =>
      confirmations.request({
        runId,
        requestedBy,
        agentId,
        bridge: p.bridge === true,
        toolName,
        want: wording?.want ?? `${toolName} 을 부르려 합니다`,
        summary,
      }),
    );
    switch (settled.status) {
      case "allowed":
        return;
      case "denied": {
        const who = (await userHandle(db, p.userId)) ?? "알 수 없음";
        throw apiError("FORBIDDEN", `@${who} ${josa(who, "이", "가")} 거절했습니다`);
      }
      case "expired":
        throw apiError(
          "EXPIRED",
          "확인 카드를 제때 누르지 않아 만료되었습니다. 바뀐 것은 없습니다. 요청한 사람에게 알리고, 다시 요청받았을 때만 다시 부르세요",
        );
      default:
        throw apiError(
          "EXPIRED",
          "실행이 끝나 확인 카드가 닫혔습니다. 바뀐 것은 없습니다. 다시 부를 때는 이 도구의 답을 받은 뒤에 실행을 끝내세요",
        );
    }
  }

  /**
   * 바꾼 채널의 시스템 메시지 자리(채널 세션 스펙 「누가 답하나」 절) — 그 런의 대화가 같은 채널이면 그 대화, 아니면(바깥 /mcp·다른 채널을
   * 바꾼 호출) 그 채널에서 최근 활동한 열린 대화, 열린 대화가 없으면 undefined(남기지 않는다 — 운영 사건은 남는다)
   */
  async function changeNoticeConversation(p: Principal, channelId: string): Promise<string | undefined> {
    const run = p.runId === undefined ? undefined : await getRun(db, p.runId);
    if (run?.channelId === channelId) return run.conversationId;
    return latestOpenConversation(db, channelId);
  }

  /** 쓰기 뒤 — 운영 사건과(채널 설정이면) 그 채널의 시스템 메시지. 실패해도 바꾼 것은 그대로다(로그만) */
  async function recordChange(
    p: Principal,
    toolName: string,
    handler: AnyHandler,
    input: unknown,
    data: unknown,
  ): Promise<void> {
    if (p.userId === null) return;
    try {
      const channelId = handler.channelId?.(input) ?? createdChannelId(data);
      const targetAgentId = handler.targetAgentId?.(input) ?? createdAgentId(data);
      const detail: ChangeDetail = {
        userId: p.userId,
        via: p.via,
        tool: toolName,
        agentId: p.agentId ?? null,
        // 일반 채널이 아니면(DM·direct·모르는 kind) 채널 id 를 싣지 않는다 — 운영 사건은 owner·admin 이 보므로 「이 사람의 DM 이 있다」가
        // 드러난다(에이전트 DM 계획 판정 PD5·사람 간 DM 스펙 7.5). 없는 채널(지운 뒤)은 드러낼 것이 없어 그대로 싣는다
        channelId: channelId === undefined || !(await plainOrGone(db, channelId)) ? null : channelId,
        targetAgentId: targetAgentId ?? null,
      };
      // 행위 단위로 묶는다 — 같은 사람·같은 도구만 한 줄이 된다(다른 사람의 변경이 앞사람 줄을 덮지 않게)
      const key = `control:${toolName}:${p.userId}`;
      await deps.ops.record({ kind: "control_change", key, severity: "info", detail });
      const done = (await handler.wording?.(ctx, input))?.done;
      if (handler.channelId === undefined || channelId === undefined || done === undefined) return;
      const who = (await userHandle(db, p.userId)) ?? "알 수 없음";
      const agent =
        p.agentId === undefined ? undefined : ((await getAgent(db, p.agentId))?.handle ?? "unknown");
      const bodyMd =
        agent === undefined
          ? `@${who} ${josa(who, "이", "가")} MCP 로 ${done}`
          : `@${who}의 요청으로 @${agent} ${josa(agent, "이", "가")} ${done}`;
      const conversationId = await changeNoticeConversation(p, channelId);
      if (conversationId === undefined) return;
      await createSystemMessage(db, deps.bus, {
        conversationId,
        kind: "info",
        bodyMd,
        systemMeta: { kind: "info" },
      });
    } catch (err) {
      logger.error({ err, tool: toolName }, "control change record failed");
    }
  }

  async function settle(
    principal: Principal,
    tool: string,
    args: unknown,
    callId?: string,
  ): Promise<ControlResult> {
    try {
      return { ok: true, data: await run(principal, tool, args, callId) };
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.body.code === "INTERNAL") logger.error({ err, tool }, "control call failed");
        return { ok: false, error: { code: err.body.code, message: err.body.message } };
      }
      logger.error({ err, tool }, "control call failed");
      return { ok: false, error: { code: "INTERNAL", message: "internal error" } };
    }
  }

  return {
    async call(principal, tool, args, callId) {
      const started = performance.now();
      const result = await settle(principal, tool, args, callId);
      // 인자 값·프롬프트·토큰은 싣지 않는다 — 누가·무엇을·어떻게 끝났나만. tool 은 호출자가 보낸 문자열이라 알려진 도구일 때만 그대로
      logger.info(
        {
          tool:
            findControlTool(tool) ||
            findRunnerControlTool(tool) ||
            findExternalControlTool(tool) ||
            findAgentBoardTool(tool) ||
            findAgentAttachmentTool(tool)
              ? tool
              : "unknown",
          via: principal.via,
          userId: principal.userId,
          agentId: principal.agentId ?? null,
          runId: principal.runId ?? null,
          result: result.ok ? "ok" : result.error.code,
          ms: Math.round(performance.now() - started),
        },
        "control call",
      );
      return result;
    },
    redeemAttachment: async (key, by) => {
      const grant = grants.take(key, by);
      if (!grant) return undefined;
      return db.section(async () => {
        try {
          const principal = await principalForOpenRun(db, grant.connectionId, grant.runId);
          if (!principal) return undefined;
          authorizeRead(await roleFor(principal, false));
          const { attachment, sha } = await readableAttachment(ctx, grant, principal);
          return { attachment, sha };
        } catch (err) {
          if (err instanceof HttpError) return undefined;
          throw err;
        }
      });
    },
    onRunEnded: async (runId) => {
      grants.endRun(runId);
      await confirmations.onRunEnded(runId);
      // 업데이트의 줄 — 그 연결에 남은 런이 없으면 종료 쓰기 뒤에 보낸다
      deps.runner?.updateQueue.onRunEnded();
    },
    onApprovalSettled: (approval) => confirmations.onApprovalSettled(approval),
  };
}

async function passes(handler: AnyHandler, role: TeamRole, raw: Record<string, unknown>): Promise<boolean> {
  try {
    await handler.authorize(role, raw, NO_OWNERSHIP);
    return true;
  } catch {
    return false;
  }
}

/** create_channel·register_agent 는 만든 뒤에야 id 를 안다 */
function createdChannelId(data: unknown): string | undefined {
  const id = (data as { channel?: { id?: unknown } } | undefined)?.channel?.id;
  return typeof id === "string" ? id : undefined;
}

function createdAgentId(data: unknown): string | undefined {
  const id = (data as { agent?: { id?: unknown } } | undefined)?.agent?.id;
  return typeof id === "string" ? id : undefined;
}

/** 일반 채널이거나 없는 채널인가 — 운영 사건에 채널 id 를 실어도 되는가 */
async function plainOrGone(db: Db, channelId: string): Promise<boolean> {
  const channel = await getChannel(db, channelId);
  return channel === undefined || isPlainChannel(channel);
}
