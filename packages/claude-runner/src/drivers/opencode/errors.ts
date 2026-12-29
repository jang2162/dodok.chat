import { type ErrorCode, runnerFailureDetail, runnerFailureText, type RunnerFailure } from "@dodok/shared";

export const LOGIN_REQUIRED = "OpenCode 로그인이 필요합니다. 러너 머신에서 opencode auth login을 실행하세요";

/** 끝난 실행의 오류 — `{ type, message }` */
export class OpenCodeRunError extends Error {
  readonly type: string;
  constructor(error: unknown) {
    const { type, message } = (typeof error === "object" && error !== null ? error : {}) as Record<
      string,
      unknown
    >;
    super(typeof message === "string" && message !== "" ? message : "알 수 없는 오류");
    this.type = typeof type === "string" ? type : "";
  }
}

const KNOWN: Record<string, RunnerFailure> = {
  "provider.rate-limit": "usageLimit",
  "provider.quota": "usageLimit",
  "provider.go-limit": "usageLimit",
  "provider.budget-limit": "usageLimit",
  "provider.model-budget-limit": "usageLimit",
  "provider.chatgpt-limit": "usageLimit",
  "provider.chatgpt-workspace-limit": "usageLimit",
  "provider.no-route": "model",
};

export function openCodeFailure(
  error: unknown,
  hide: (text: string) => string,
): { code: ErrorCode; message: string } {
  if (error instanceof OpenCodeRunError) {
    if (error.type === "provider.auth") return { code: "PROVIDER_AUTH", message: LOGIN_REQUIRED };
    const known = KNOWN[error.type];
    if (known !== undefined) return { code: "INTERNAL", message: runnerFailureText(known, "opencode") };
  }
  const raw = error instanceof Error ? error.message : String(error);
  return { code: "INTERNAL", message: runnerFailureDetail("opencode", hide(raw)) };
}
