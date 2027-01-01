/**
 * 제어 도구(제어 MCP 스펙 「OpenClaw 플러그인」 절) — shared CONTROL_TOOLS 를 dodok 세션의 에이전트에게 도구로 낸다. 실행은 브리지의
 * control.call 로 서버에 묻고 그 ack 를 도구 결과로 돌려준다. 역할·확인 카드·입력 검사는 서버가 한다(여기서 막지 않는다).
 *
 * 브리지·상관관계는 globalThis 레지스트리에서 찾는다 — 모델 런의 도구는 번들의 둘째 평가 세대에서 돈다(ADR 0004).
 * `openclaw` 를 import 하지 않는다(단위 테스트 대상). 도구 꼴은 SDK AnyAgentTool 에 맞춘다 — 등록은 index.ts.
 */
import { randomUUID } from "node:crypto";
import {
  AGENT_ATTACHMENT_TOOLS,
  AGENT_BOARD_TOOLS,
  AGENT_DOCUMENT_TOOLS,
  AGENT_SURFACE_TOOLS,
  surfaceToolsFor,
  CONTROL_TOOLS,
  controlToolJsonSchema,
  controlToolsFor,
  opensConfirmCard,
  parseDodokSessionKey,
  SurfaceFailures,
} from "@dodok/shared";
import { attachmentToolOf, callAttachmentTool, type MediaSaver } from "./attachment-tools";
import type { BridgeClient } from "./bridge-client";
import { getBridge, getCorrelation } from "./bridge-registry";
import { DEFAULT_ACCOUNT_ID } from "./config";
import { controlToolResult, type ToolResult } from "./tool-result";
import { callPluginSurfaceTool, surfaceToolOf } from "./surface-tools";
import { callDocumentTool, documentToolOf, type WorkspaceFileLoader } from "./document-tools";

/**
 * Gateway 의 도구 이름은 플러그인·코어를 통틀어 하나의 이름 공간이다 — 겹치면 코어가 나중 것을 오류 로그만 남기고 뺀다
 * (loader 「plugin tool name conflict」). list_channels 같은 이름은 다른 채널 플러그인과 겹치기 쉽고 모델에게도 어느 메신저의 것인지
 * 모호해서 접두를 붙인다. 서버에 보내는 tool 은 접두 없는 CONTROL_TOOLS 이름이다
 */
export const CONTROL_TOOL_PREFIX = "dodok_";

/** 자동화를 만드는 에이전트가 받는 곳을 적는 법 — 대화 도구에만 실린다(자동화 실행에는 dodok 도구가 없다) */
export const automationTargets = (periods: boolean): string =>
  "To announce an OpenClaw cron job here (channel dodok), set its delivery `to`: session:<session id> posts to that session, " +
  "channel:<channel id> opens a new session each run, channel:<channel id>/daily keeps one session per day" +
  (periods ? ", /10d, /2w or /3mo one per that many days, weeks or months" : "") +
  ". " +
  "For channel targets the job's prompt may ask for [[dodok session: TITLE]] as the reply's first line to use or open the session with that title. " +
  "One run posts to one session, so make separate jobs for separate sessions.";

/** openclaw.plugin.json contracts.tools 와 같아야 한다 — 선언하지 않은 이름은 Gateway 가 등록을 거절한다(manifest 테스트) */
export const CONTROL_PLUGIN_TOOL_NAMES: readonly string[] = [
  ...CONTROL_TOOLS,
  ...AGENT_DOCUMENT_TOOLS,
  ...AGENT_BOARD_TOOLS,
  ...AGENT_SURFACE_TOOLS,
  ...AGENT_ATTACHMENT_TOOLS,
].map((t) => CONTROL_TOOL_PREFIX + t.name);

export type ControlToolContext = {
  sessionKey?: string;
  agentAccountId?: string;
  workspaceDir?: string;
  fsPolicy?: { workspaceOnly: boolean };
  sandboxed?: boolean;
};

export type ControlAgentTool = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  /** SDK AnyAgentTool.catalogMode — Code Mode 와 Tool Search 의 목록에 넣지 않고 모델에게 바로 보인다. 2026.9.4 에도 있다 */
  catalogMode?: "direct-only";
  execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
  /** SDK AnyAgentTool.prepareBeforeToolCallParams — 실행 직전 Gateway 가 부르고 hookContext.runId 에 그 호출의 OpenClaw 런 id 를 싣는다 */
  prepareBeforeToolCallParams: (
    params: unknown,
    ctx: { toolCallId?: string; hookContext?: unknown; signal?: AbortSignal },
  ) => unknown;
};

/** 브리지가 하는 일 중 도구가 쓰는 것 — 테스트가 갈아 끼운다 */
export type ControlBridge = Pick<BridgeClient, "sendControl" | "uploadFile"> &
  // 핫 리로드 때는 앞 세대가 만든 연결일 수 있다 — 그때는 없다
  Partial<Pick<BridgeClient, "supports" | "sendOutbound" | "updateSurface" | "downloadGranted">>;

export type ControlToolDeps = {
  getBridge?: (accountId: string) => ControlBridge | undefined;
  /** 그 세션의 마지막 인바운드 런 id(플러그인 상관관계) */
  getRunId?: (sessionKey: string) => string | undefined;
  /** 그 세션의 마지막 인바운드가 시작한 OpenClaw 런 id(상관관계 providerRunId, 없으면 runId) */
  getHostRunId?: (sessionKey: string) => string | undefined;
  newId?: () => string;
  /** 작업 폴더의 파일을 여는 SDK 로더 */
  loadFile?: WorkspaceFileLoader;
  /** 받은 첨부를 Gateway 미디어 저장소에 둔다 */
  saveMedia?: MediaSaver;
};

const refused = (code: "NOT_FOUND" | "ADAPTER_UNAVAILABLE" | "EXPIRED", message: string) =>
  controlToolResult({ ok: false, error: { code, message } });

/**
 * registerTool 팩토리. dodok 세션이 아니면 도구를 내지 않는다(다른 채널의 세션에서 보이지 않게). runId 는 실행할 때의 상관관계 —
 * 도구가 Gateway 캐시(MCP loopback 30초)에서 팩토리가 다시 불려도 틈이 남아 팩토리 때 잡지 않고, 실행 직전 훅의 OpenClaw 런 id 와 대조한다. 끝난 런의 이름은 서버가
 * NOT_FOUND 로 거른다(그 runId 가 열려 있고 세션 키·Gateway 가 맞을 때만 받는다)
 */
export function createControlToolFactory(deps: ControlToolDeps = {}) {
  const bridgeOf = deps.getBridge ?? getBridge;
  const runIdOf = deps.getRunId ?? ((sessionKey: string) => getCorrelation(sessionKey)?.runId);
  const hostRunIdOf =
    deps.getHostRunId ??
    ((sessionKey: string) => {
      const correlation = getCorrelation(sessionKey);
      return correlation?.providerRunId ?? correlation?.runId;
    });
  const newId = deps.newId ?? randomUUID;
  const failures = new SurfaceFailures();
  return (ctx: ControlToolContext): ControlAgentTool[] | null => {
    const sessionKey = ctx.sessionKey;
    if (!sessionKey || parseDodokSessionKey(sessionKey) === undefined) return null;
    const accountId = ctx.agentAccountId ?? DEFAULT_ACCOUNT_ID;
    // toolCallId → 그 호출의 OpenClaw 런 id. 도구 객체에 묶는다(모듈 상태 아님 — ADR 0004), 도구가 캐시에서 빠지면 같이 사라진다
    const hostRunIds = new Map<string, string>();
    // 도구 이름은 매니페스트에 늘 있지만, 문서(0.5.0)나 현황판(0.7.0)을 모르는 서버에 붙어 있으면 내지 않는다
    const knows = (
      feature:
        | "documents"
        | "board"
        | "boardSelfAdd"
        | "a2ui"
        | "a2uiForms"
        | "a2uiMedia"
        | "a2uiCharts"
        | "attachmentRead"
        | "channelPost"
        | "channelPostPeriod",
    ) => bridgeOf(accountId)?.supports?.(feature) === true;
    // 앞 세대가 만든 연결은 기능을 알아도 고치기를 보낼 줄 모른다
    const cards = knows("a2ui") && bridgeOf(accountId)?.updateSurface !== undefined;
    return [
      ...controlToolsFor({ board: knows("board"), selfAdd: knows("boardSelfAdd") }),
      ...(knows("documents") ? AGENT_DOCUMENT_TOOLS : []),
      ...(knows("attachmentRead") && bridgeOf(accountId)?.downloadGranted ? AGENT_ATTACHMENT_TOOLS : []),
      ...(cards
        ? surfaceToolsFor({
            forms: knows("a2uiForms"),
            media: knows("a2uiMedia"),
            charts: knows("a2uiCharts"),
          })
        : []),
    ].map((tool) => ({
      name: CONTROL_TOOL_PREFIX + tool.name,
      label: `dodok ${tool.name}`,
      description:
        tool.name === "list_conversations" && knows("channelPost")
          ? `${tool.description} ${automationTargets(knows("channelPostPeriod"))}`
          : tool.description,
      parameters: controlToolJsonSchema(tool),
      // Code Mode 의 exec 는 약 10초 뒤 waiting 으로 돌아온다. 그때 모델이 실행을 끝내면 사람이 누르기 전에 카드가 닫힌다
      ...(opensConfirmCard(tool) ? { catalogMode: "direct-only" as const } : {}),
      prepareBeforeToolCallParams: (params, { toolCallId, hookContext }) => {
        const hostRunId = (hookContext as { runId?: unknown } | undefined)?.runId;
        if (toolCallId && typeof hostRunId === "string") hostRunIds.set(toolCallId, hostRunId);
        return params;
      },
      execute: async (toolCallId, params, signal) => {
        const hostRunId = hostRunIds.get(toolCallId);
        hostRunIds.delete(toolCallId);
        // 멈춘 런의 늦은 호출이 그 사이 같은 세션에 온 다음 인바운드의 runId 를 집지 않게
        if (signal?.aborted) return refused("EXPIRED", "실행이 중지되어 보내지 않았습니다");
        const runId = runIdOf(sessionKey);
        if (!runId) {
          return refused(
            "NOT_FOUND",
            "이 세션에 dodok 실행이 없습니다. dodok 채널 메시지로 시작한 실행에서만 사용할 수 있습니다",
          );
        }
        // 이 호출이 도는 OpenClaw 런이 그 세션의 마지막 인바운드가 시작한 런이 아니면 — 서버가 이미 닫은 런의 늦은 호출이다.
        // hookContext.runId 가 없으면(다른 런타임) 대조하지 않는다
        if (hostRunId !== undefined && hostRunId !== hostRunIdOf(sessionKey))
          return refused("EXPIRED", "이 실행은 dodok에서 이미 끝났습니다");
        const bridge = bridgeOf(accountId);
        if (!bridge)
          return refused("ADAPTER_UNAVAILABLE", `dodok: account "${accountId}" bridge is not running`);
        const args =
          params !== null && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};
        const call = { callId: newId(), sessionKey, runId };
        const surface = surfaceToolOf(tool.name);
        if (surface)
          return callPluginSurfaceTool({
            tool: surface.name,
            args,
            sessionKey,
            correlation: { ...getCorrelation(sessionKey), runId },
            outboundId: `dodok-card-${call.callId}`,
            bridge,
            failures,
            ...(deps.loadFile ? { load: deps.loadFile } : {}),
            ...(ctx.workspaceDir ? { workspaceDir: ctx.workspaceDir } : {}),
            stopped: () => signal?.aborted === true,
          });
        const { downloadGranted } = bridge;
        if (attachmentToolOf(tool.name) && downloadGranted)
          return callAttachmentTool({
            call: { ...call, tool: tool.name, args },
            bridge: { sendControl: bridge.sendControl, downloadGranted },
            confined: ctx.fsPolicy?.workspaceOnly === true || ctx.sandboxed === true,
            ...(deps.saveMedia ? { save: deps.saveMedia } : {}),
            ...(signal ? { signal } : {}),
          });
        const document = documentToolOf(tool.name);
        if (document)
          return controlToolResult(
            await callDocumentTool({
              tool: document.name,
              args,
              call,
              bridge,
              ...(deps.loadFile ? { load: deps.loadFile } : {}),
              ...(ctx.workspaceDir ? { workspaceDir: ctx.workspaceDir } : {}),
              ...(signal ? { signal } : {}),
            }),
          );
        return controlToolResult(await bridge.sendControl({ ...call, tool: tool.name, args }));
      },
    }));
  };
}
