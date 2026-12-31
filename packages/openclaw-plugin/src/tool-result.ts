/**
 * 에이전트 도구의 결과. OpenClaw 는 보통 방식과 Tool Search 에서는 `content` 의 글을 모델에 주지만, Code Mode 에서는 `details` 를 모델이 쓴
 * 프로그램에 준다 — 그래서 결과를 둘 다에 싣는다. 프로그램이 그 값을 그대로 돌려주면 OpenClaw 는 더 짧은 글을 모델에 보이므로, 글에서 본
 * 칸 이름이 프로그램에서도 통하게 `details` 는 같은 칸에 `ok` 만 더한다.
 * `details.ok` 가 false 면 Gateway 가 오류로 본다. 던지지 않는다 — 던지면 오류 문구가 Gateway 의 일반 꼴로 바뀌어 code 와 「결과를 모른다」가 흐려진다
 */
import { type ControlResult, type ControlUnknownResult, controlResultText } from "@dodok/shared";

export type ToolDetails = { ok: boolean; [key: string]: unknown };
export type ToolResult = { content: Array<{ type: "text"; text: string }>; details: ToolDetails };

/** OpenClaw 가 `details` 의 맨 바깥에서 도구의 실패나 보낸 파일로 읽는 이름 — `status` 는 `ok: true` 가 있으면 실패로 읽지 않는다 */
const HOST_KEYS = ["ok", "success", "error", "exitCode", "timedOut", "media", "messageDelivery"];

const result = (text: string, details: ToolDetails): ToolResult => ({
  content: [{ type: "text", text }],
  details,
});

export function toolSuccess(data: unknown): ToolResult {
  const text = JSON.stringify(data ?? null);
  if (data === undefined || data === null) return result(text, { ok: true });
  if (typeof data === "object" && !Array.isArray(data) && !HOST_KEYS.some((key) => Object.hasOwn(data, key)))
    return result(text, { ok: true, ...data });
  const wrapped = { ok: true, data };
  return result(JSON.stringify(wrapped), wrapped);
}

export const toolFailure = (text: string, details: { code?: string; message: string; unknown?: true }) =>
  result(text, { ok: false, ...details });

export function controlToolResult(outcome: ControlResult | ControlUnknownResult): ToolResult {
  if (!("unknown" in outcome) && outcome.ok) return toolSuccess(outcome.data);
  const { text } = controlResultText(outcome);
  return toolFailure(text, "unknown" in outcome ? { unknown: true, message: text } : { ...outcome.error });
}
