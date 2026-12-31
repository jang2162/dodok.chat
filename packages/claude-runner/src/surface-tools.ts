import { setTimeout as sleep } from "node:timers/promises";
import {
  AGENT_SURFACE_TOOLS,
  callSurfaceTool,
  type InboundDeliver,
  type OutboundSurface,
  type RunnerOutboundAck,
  type RunnerOutboundPost,
  type RunnerSurfaceAck,
  SurfaceFailures,
  type SurfaceUpload,
  surfaceToolsFor,
} from "@dodok/shared";
import { sdkShape } from "./control-tools";
import { defineSdkTool, type SdkMcpTool } from "./drivers/claude/sdk";
import { runOutbound } from "./post-tool";

// 카드 도구(A2UI 스펙 5.9) — 서버가 hello 로 기능 a2ui 를 알린 연결에서만 싣는다. 정의와 처리는 shared 것이고, 여기는 지금 실행의 이름으로 보내는
// 길만 준다. dodok MCP 서버에 싣는 도구라 SDK 안의 서버로도 127.0.0.1 의 서버(dodok-mcp-http.ts)로도 같은 것이 나간다. 경로는 sink 가 가린다

/** 모델이 보는 이름 — allowedTools 에 싣는다. 자기 대화에 쓰는 일이라 묻지 않는다(post 와 같다) */
export const SURFACE_TOOL_FULL_NAMES: readonly string[] = AGENT_SURFACE_TOOLS.map(
  (t) => `mcp__dodok__${t.name}`,
);

/** 지금 턴의 실행 — 붙든 프로세스에서는 턴마다 바뀐다 */
export type SurfaceRunBinding = {
  deliver: InboundDeliver;
  signal: AbortSignal;
  post: (message: RunnerOutboundPost) => Promise<RunnerOutboundAck>;
  updateSurface: (update: OutboundSurface) => Promise<RunnerSurfaceAck>;
  /** `files` 를 post 와 같은 검사로 올린다 */
  upload: (files: string[]) => Promise<SurfaceUpload>;
};

export function createSurfaceTools(deps: {
  /** 지금 실행. 정해지지 않았으면 undefined — `unbound` 문구로 답한다 */
  binding: () => Promise<SurfaceRunBinding | undefined>;
  unbound: string;
  /** 서버가 입력 칸을 받는다(기능 a2uiForms) */
  forms: boolean;
  /** 표, 이미지, 파일을 받는다(기능 a2uiMedia) */
  media: boolean;
  /** 차트를 받는다(기능 a2uiCharts) */
  charts: boolean;
  newId?: () => string;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}): SdkMcpTool[] {
  const failures = new SurfaceFailures();
  return surfaceToolsFor(deps).map((tool) =>
    // SDK MCP 층은 모양만 본다 — 글의 길이와 비었는지는 callSurfaceTool 이 다시 본다
    defineSdkTool(tool.name, tool.description, sdkShape(tool.input.shape), async (args) => {
      const b = await deps.binding();
      if (!b) return { content: [{ type: "text", text: deps.unbound }], isError: true };
      const base = runOutbound(b.deliver, deps);
      const { text, isError } = await callSurfaceTool({
        tool: tool.name,
        args,
        runId: b.deliver.runId,
        failures,
        show: ({ text, ui, ...policy }, attachmentIds) =>
          b.post({
            ...base,
            replyToInboundId: b.deliver.message.id,
            text,
            surface: { ...policy, format: "express", code: ui },
            attachmentIds,
          }),
        upload: b.upload,
        update: ({ surfaceId, ui }) => b.updateSurface({ ...base, surfaceId, format: "express", code: ui }),
        wait: deps.wait ?? ((ms) => sleep(ms)),
        stopped: () => b.signal.aborted,
      });
      return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
    }),
  );
}
