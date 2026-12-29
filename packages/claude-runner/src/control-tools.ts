import { randomUUID } from "node:crypto";
import {
  AGENT_BOARD_TOOLS,
  CONTROL_TOOLS,
  RUNNER_CONTROL_TOOLS,
  type ControlResult,
  type ControlUnknownResult,
  controlResultText,
  controlToolsFor,
  type RunnerControlCall,
} from "@dodok/shared";
import { z } from "zod";
import { defineSdkTool, type SdkMcpTool } from "./drivers/claude/sdk";

// 제어 도구(제어 MCP 스펙 「Claude 러너」 절) — shared CONTROL_TOOLS 를 dodok MCP 서버에 그대로 싣는다. 처리기는 `/runner` 의
// control.call 로 서버에 묻고 그 ack 를 도구 결과로 돌려준다. 역할·확인 카드·입력 검사는 서버가 한다(여기서 막지 않는다)

/** 모델이 보는 이름 — allowedTools 에 늘 싣는다. 쓰기는 서버가 확인 카드를 띄우므로 러너 승인 카드까지 뜨면 두 번 묻는다 */
export const CONTROL_TOOL_FULL_NAMES: readonly string[] = CONTROL_TOOLS.map((t) => `mcp__dodok__${t.name}`);

/** 「이 러너 설정 제어」 도구(러너 봇 2부 스펙 T7) — runnerControl 을 켠 봇의 런에만 싣고 allowedTools 에 더한다 */
export const RUNNER_CONTROL_TOOL_FULL_NAMES: readonly string[] = RUNNER_CONTROL_TOOLS.map(
  (t) => `mcp__dodok__${t.name}`,
);

/** 현황판 도구 — 서버가 기능 board 를 알린 연결에서만. 자기 채널의 목록을 고치는 일이라 묻지 않는다 */
export const BOARD_TOOL_FULL_NAMES: readonly string[] = AGENT_BOARD_TOOLS.map((t) => `mcp__dodok__${t.name}`);

/** 서버에 닿지 못했거나(ControlResult 의 ADAPTER_UNAVAILABLE) 답을 못 받은(unknown) 것까지 담는다 */
export type ControlCallOutcome = ControlResult | ControlUnknownResult;

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/**
 * 기본값이 있는 칸을 선택 칸으로 바꾼다. SDK 는 이 칸들을 자기 안의 zod 로 다시 묶어 검사하는데, 우리 zod 의 기본값을 알아보지 못해 빠진
 * 칸을 「값이 없다」로 거절한다. 기본값은 서버가 입력을 파싱할 때 채운다
 */
export const sdkShape = (shape: z.ZodRawShape): z.ZodRawShape =>
  Object.fromEntries(
    Object.entries(shape).map(([key, field]) => [
      key,
      field instanceof z.ZodDefault ? (field.unwrap() as z.ZodType).optional() : field,
    ]),
  );

export function createControlTools(deps: {
  /** 그 런의 run.start 런 id — 서버는 이 러너 토큰이 맡은 열린 런일 때만 받는다(끝난 런의 이름으로 부를 수 없다) */
  runId: string;
  call: (call: RunnerControlCall) => Promise<ControlCallOutcome>;
  newId?: () => string;
  /** 참이면 러너 제어 도구도 — 봇 정의의 builtinTools 에 runnerControl 이 있는 런만(T7). 서버도 그 봇인지 다시 본다 */
  runnerControl?: boolean;
  /** 서버가 현황판을 안다 */
  board?: boolean;
  /** 서버가 onOwnInitiative 를 안다 */
  boardSelfAdd?: boolean;
}): SdkMcpTool[] {
  const own = controlToolsFor({
    board: deps.board === true,
    selfAdd: deps.boardSelfAdd === true,
  });
  const tools = deps.runnerControl ? [...own, ...RUNNER_CONTROL_TOOLS] : own;
  return tools.map((tool) =>
    // SDK MCP 층은 모양(shape)만 본다 — refine·strict 는 서버의 입력 검사(VALIDATION)가 본다
    defineSdkTool(
      tool.name,
      tool.description,
      sdkShape(tool.input.shape),
      async (args): Promise<ToolResult> => {
        const outcome = await deps.call({
          callId: (deps.newId ?? randomUUID)(),
          runId: deps.runId,
          tool: tool.name,
          args: args as Record<string, unknown>,
        });
        const { text, isError } = controlResultText(outcome);
        return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
      },
    ),
  );
}
