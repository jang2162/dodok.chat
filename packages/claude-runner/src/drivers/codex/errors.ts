import {
  type ErrorCode,
  runnerFailureDetail,
  type RunnerFailure,
  runnerFailureText,
  RUNNER_PROGRAM_NAME,
} from "@dodok/shared";
import { createPathMasker, workdirRoots } from "../../mask";

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

export const LOGIN_REQUIRED = `${RUNNER_PROGRAM_NAME.codex} 로그인이 필요합니다. 러너 머신에서 codex login을 실행하세요`;
/** `account/read` 의 답 — 다른 공급자를 쓰는 설정이면 OpenAI 로그인이 필요 없다 */
export const needsLogin = (answer: unknown): boolean =>
  record(answer).account == null && record(answer).requiresOpenaiAuth === true;

/** 실패한 턴 — `codexErrorInfo` 는 이름이거나 이름 하나를 칸으로 가진 값이다 */
export class CodexTurnError extends Error {
  readonly kind: string;
  readonly status: unknown;
  constructor(error: unknown) {
    const { message, codexErrorInfo: info } = record(error);
    super(typeof message === "string" && message !== "" ? message : "알 수 없는 오류");
    this.kind = typeof info === "string" ? info : (Object.keys(record(info))[0] ?? "");
    this.status = record(record(info)[this.kind]).httpStatusCode;
  }
}

const KNOWN: Record<string, RunnerFailure> = {
  usageLimitExceeded: "usageLimit",
  rateLimitExceeded: "usageLimit",
  sessionBudgetExceeded: "usageLimit",
  apiKeySpendLimitExceeded: "usageLimit",
  projectSpendLimitExceeded: "usageLimit",
  organizationSpendLimitExceeded: "usageLimit",
  gatewaySpendLimitExceeded: "usageLimit",
  modelNotFound: "model",
  contextWindowExceeded: "context",
  serverOverloaded: "overloaded",
  sandboxError: "sandbox",
};

/** 채널에 내는 오류 글 — 이 컴퓨터의 경로(밖을 허용한 에이전트여도), 주소, 계정의 번호를 가린다 */
export function hideAddresses(text: string, workdir: string): string {
  return createPathMasker(workdirRoots(workdir))(
    text
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]]*[^\s"'`<>)\].,;:]/gi, "<주소>")
      .replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?![\w.])/g, "<주소>")
      .replace(/\[[0-9a-f:]*::?[0-9a-f:]*\](?::\d+)?/gi, "<주소>")
      .replace(/\b(?:[\w-]+\.)*[\w-]+:\d{2,5}\b(?!:)/g, "<주소>")
      .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "<계정>")
      .replace(/\b(?:org|proj|user|req|sk|key)[-_][\w-]{6,}/g, "<번호>"),
  );
}

export function codexFailure(
  error: unknown,
  hide: (text: string) => string,
): { code: ErrorCode; message: string } {
  const raw = error instanceof Error ? error.message : String(error);
  if (error instanceof CodexTurnError) {
    if (error.kind === "unauthorized" || error.status === 401 || /\bstatus 401\b/.test(raw))
      return {
        code: "PROVIDER_AUTH",
        message: LOGIN_REQUIRED,
      };
    const known = KNOWN[error.kind];
    if (known !== undefined) return { code: "INTERNAL", message: runnerFailureText(known, "codex") };
  }
  return { code: "INTERNAL", message: runnerFailureDetail("codex", hide(raw)) };
}
