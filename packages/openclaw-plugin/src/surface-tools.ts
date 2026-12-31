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
  type SurfaceUpload,
} from "@dodok/shared";
import { type BridgeClient, BridgeRequestError } from "./bridge-client";
import { FILE_MAX_BYTES, isAddress, type WorkspaceFileLoader } from "./document-tools";
import { toolFailureMessage, uploadOutboundMedia } from "./outbound-media";
import { buildOutboundMessage, type OutboundCorrelation } from "./outbound";
import { toolFailure, toolSuccess } from "./tool-result";

export const surfaceToolOf = (name: string) => AGENT_SURFACE_TOOLS.find((t) => t.name === name);

export type SurfaceBridge = Partial<Pick<BridgeClient, "sendOutbound" | "updateSurface" | "uploadFile">>;

const refusalOf = (error: unknown) =>
  error instanceof BridgeRequestError
    ? { ok: false as const, code: error.apiError.code, message: error.apiError.message }
    : {
        ok: false as const,
        code: "ADAPTER_UNAVAILABLE" as const,
        message: "dodok 서버가 제때 답하지 않았습니다",
      };

/** 문서 도구와 같은 작업 폴더의 파일만 올린다. 하나라도 못 올리면 거절이다 */
async function uploadFiles(
  files: readonly string[],
  o: { bridge: SurfaceBridge; conversationId: string; load?: WorkspaceFileLoader; workspaceDir?: string },
): Promise<SurfaceUpload> {
  const { load, workspaceDir: root, conversationId } = o;
  if (!load || !root)
    return {
      ok: false,
      code: "VALIDATION",
      message: "이 실행에는 작업 폴더가 없어 파일을 실을 수 없습니다. files 없이 다시 보내세요",
    };
  let unsent = false;
  const { ids, failures } = await uploadOutboundMedia(
    files.map((src) => ({ src })),
    {
      load: async (path) => {
        if (isAddress(path)) throw Object.assign(new Error("not a file"), { code: "path-not-allowed" });
        const { buffer, contentType } = await load(path, root, FILE_MAX_BYTES);
        return { bytes: buffer, ...(contentType ? { contentType } : {}) };
      },
      upload: async (bytes, name, mime) => {
        try {
          return await o.bridge.uploadFile!({ conversationId, bytes, name, ...(mime ? { mime } : {}) });
        } catch (error) {
          unsent = true;
          throw error;
        }
      },
      maxBytes: FILE_MAX_BYTES,
    },
  );
  if (failures.length === 0) return { ok: true, attachmentIds: ids };
  return {
    ok: false,
    code: unsent ? "ADAPTER_UNAVAILABLE" : "VALIDATION",
    message: toolFailureMessage(failures),
  };
}

export async function callPluginSurfaceTool(o: {
  tool: AgentSurfaceToolName;
  args: unknown;
  sessionKey: string;
  /** 이 호출이 도는 실행 */
  correlation: OutboundCorrelation & { runId: string };
  outboundId: string;
  bridge: SurfaceBridge;
  failures: SurfaceFailures;
  /** 작업 폴더의 파일을 여는 SDK 로더(문서 도구의 것) */
  load?: WorkspaceFileLoader;
  workspaceDir?: string;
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
    upload: (files) => uploadFiles(files, { ...o, conversationId }),
    show: async ({ text, ui, ...policy }, attachmentIds) => {
      const built = buildOutboundMessage({ ...at, text, correlation, now: new Date() });
      if (!built.ok) return { ok: false, code: "VALIDATION", message: built.error };
      try {
        const surface = { ...policy, format: "express" as const, code: ui };
        return { ok: true, ...(await bridge.sendOutbound!({ ...built.message, attachmentIds, surface })) };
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
