/**
 * 카드 도구(A2UI 스펙 5.9) — 서버가 hello 결과로 기능 a2ui 를 알린 연결에서만 낸다. 정의와 처리는 shared 것이고, 여기는 브리지로 보내는 길만
 * 준다. `openclaw` 를 import 하지 않는다
 */
import {
  AGENT_SURFACE_TOOLS,
  type AgentSurfaceToolName,
  callSurfaceTool,
  parseDodokSessionKey,
  type SurfaceFailures,
} from "@dodok/shared";
import { type BridgeClient, BridgeRequestError } from "./bridge-client";
import { buildOutboundMessage, type OutboundCorrelation } from "./outbound";
import { toolFailure, toolSuccess } from "./tool-result";

export const surfaceToolOf = (name: string) => AGENT_SURFACE_TOOLS.find((t) => t.name === name);

export type SurfaceBridge = Partial<Pick<BridgeClient, "sendOutbound" | "updateSurface">>;

const refusalOf = (error: unknown) =>
  error instanceof BridgeRequestError
    ? { ok: false as const, code: error.apiError.code, message: error.apiError.message }
    : {
        ok: false as const,
        code: "ADAPTER_UNAVAILABLE" as const,
        message: "dodok 서버가 제때 답하지 않았습니다",
      };

export async function callPluginSurfaceTool(o: {
  tool: AgentSurfaceToolName;
  args: unknown;
  sessionKey: string;
  /** 이 호출이 도는 실행 */
  correlation: OutboundCorrelation & { runId: string };
  outboundId: string;
  bridge: SurfaceBridge;
  failures: SurfaceFailures;
  stopped: () => boolean;
  wait?: (ms: number) => Promise<void>;
}) {
  const { bridge, sessionKey, outboundId, correlation } = o;
  const session = parseDodokSessionKey(sessionKey)!;
  const { conversationId, providerAgentId: agentId, threadRootId: threadId } = session;
  const at = {
    outboundId,
    conversationId,
    agentId,
    sessionKey,
    ...(threadId === undefined ? {} : { threadId }),
  };
  const { text, isError, code } = await callSurfaceTool({
    tool: o.tool,
    args: o.args,
    runId: correlation.runId,
    failures: o.failures,
    show: async ({ text, ui, ...policy }) => {
      const built = buildOutboundMessage({ ...at, text, correlation, now: new Date() });
      if (!built.ok) return { ok: false, code: "VALIDATION", message: built.error };
      try {
        const surface = { ...policy, format: "express" as const, code: ui };
        return { ok: true, ...(await bridge.sendOutbound!({ ...built.message, surface })) };
      } catch (error) {
        return refusalOf(error);
      }
    },
    update: async ({ surfaceId, ui }) => {
      try {
        const sent = await bridge.updateSurface!({
          ...at,
          runId: correlation.runId,
          surfaceId,
          format: "express",
          code: ui,
          ts: new Date().toISOString(),
        });
        return { ok: true, ...sent };
      } catch (error) {
        return refusalOf(error);
      }
    },
    wait: o.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    stopped: o.stopped,
  });
  // 성공의 글은 callSurfaceTool 이 만든 JSON 이다
  return isError
    ? toolFailure(text, { ...(code ? { code } : {}), message: text })
    : toolSuccess(JSON.parse(text));
}
