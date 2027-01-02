import { resolve } from "node:path";
import type { RunnerApprovalRequested } from "@dodok/shared";
import {
  clip,
  cutArgs,
  elide,
  LONG_COMMAND_NOTE,
  LONG_COMMAND_REASON,
  revealHidden,
  SUMMARY_MAX,
  tooLongToShow,
} from "../../approval-text";
import type { PathMasker } from "../../mask";
import { type ApprovalOutcome, workdirMasker } from "../../sink";
import type { CanUseTool } from "./sdk";

// 도구 승인(러너 스펙 6장). CLI 가 canUseTool 로 묻는 것을 approval.requested 로 사람에게 전하고 결정을 기다린다 —
// 무엇을 묻는가는 러너 설정과 CLI 가 정한다. 기한은 서버(러너 어댑터)가 쥐고 지나면 deny + reason "expired" 를 보낸다

export const APPROVAL_DENIED_MESSAGE = "사람이 거부했습니다";
export const APPROVAL_EXPIRED_MESSAGE = "승인 시간이 지났습니다";
/** 런이 멈춰 카드를 거뒀다 — CLI 는 이미 턴을 끝내는 중이라 모델이 이 글을 볼 일은 드물다 */
export const APPROVAL_WITHDRAWN_MESSAGE = "승인 요청이 철회됐습니다";

const TOOL_NAME_MAX = 128;
const JSON_SUMMARY_MAX = 200;
// 값 전체가 경로 하나인 파일 도구 입력 키 — 요약은 그 경로만
const FILE_TOOL_PATH_KEY: Record<string, string> = {
  Read: "file_path",
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

/** 셸에서 도는 글을 `command` 로 받는 도구 */
const SHELL_TOOLS: ReadonlySet<string> = new Set(["Bash", "PowerShell", "Monitor"]);

export { elide } from "../../approval-text";
export type { ApprovalOutcome };

export type CanUseToolDeps = {
  runId: string;
  sessionKey: string;
  workdir: string;
  /** 요약·전체 보기의 경로 가림 — 런의 sink.mask. 없으면 작업 디렉터리 밖을 가린다 */
  mask?: PathMasker;
  emit: (p: RunnerApprovalRequested) => void;
  withdraw: (providerApprovalId: string) => void;
  /** 결정이 오면 풀리고 signal 이 끊기면 거절된다 */
  waitDecision: (providerApprovalId: string, signal: AbortSignal) => Promise<ApprovalOutcome>;
  /** 묻지 않고 거부한 까닭 */
  onRefused?: (reason: string) => void;
  /** 런의 signal(중지·연결 끊김). SDK 가 콜백 signal 을 끊는 것은 CLI 의 취소 요청이 온 뒤라 따로 본다 */
  signal?: AbortSignal;
  /**
   * 그 런에서 사람이 「항상 허용」한 것 — 주면 CLI 제안이 없어도 「항상 허용」을 내고(러너가 기억한다), 기억한 것은 카드 없이
   * 허용한다. PreToolUse 훅이 `ask` 를 돌리면 CLI 는 제안을 싣지 않고 세션 규칙도 보지 않아 같은 도구를 매번 다시 묻는다(R3 실측).
   * CLI 제안이 있으면 기억하지 않는다 — 제안(예: Read 의 addDirectories)이 정한 범위를 CLI 세션 규칙이 지킨다(N1)
   */
  alwaysAllowed?: AlwaysAllowed;
};

/**
 * 런 안의 「항상 허용」 기억 — CLI 제안 없이 온 카드(훅 `ask`)에서만 쌓는다. 키는 입력까지 좁힌다(alwaysAllowKey). 러너 프로세스
 * 메모리에만, 그 런 동안만 있다(런마다 CLI 프로세스가 새로 떠 CLI 의 세션 규칙도 그 런 동안만 살던 것과 같다)
 */
export type AlwaysAllowed = Set<string>;

/**
 * 「항상 허용」 기억의 키 — 도구 전체로 넓히지 않는다(N1). Bash 는 명령 글자 그대로, 파일 도구는 작업 디렉터리에 붙여 정규화한 절대
 * 경로, WebFetch 는 URL 의 호스트, 그 밖(모양이 틀린 입력 포함)은 입력 JSON 전체
 */
export function alwaysAllowKey(toolName: string, input: unknown, workdir: string): string {
  const record = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  if (record !== undefined) {
    if (toolName === "Bash" && typeof record.command === "string") return `Bash\0${record.command}`;
    const pathKey = FILE_TOOL_PATH_KEY[toolName];
    const path = pathKey === undefined ? undefined : record[pathKey];
    if (typeof path === "string") return `${toolName}\0path\0${resolve(workdir, path)}`;
    if (toolName === "WebFetch" && typeof record.url === "string") {
      try {
        return `WebFetch\0host\0${new URL(record.url).host}`;
      } catch {
        // 풀리지 않는 URL 은 입력 JSON 전체로
      }
    }
  }
  return `${toolName}\0input\0${JSON.stringify(input) ?? "null"}`;
}

/**
 * 승인 카드의 요약. Bash 는 명령, 파일 도구는 작업 디렉터리 상대 경로, 그 밖은 입력 JSON 200자 — 호스트 경로는 가리고,
 * 숨기는 글자를 보이게 바꾼 뒤(revealHidden), 길면 가운데를 줄인다
 */
export function summarizeToolInput(
  toolName: string,
  input: unknown,
  workdir: string,
  mask = workdirMasker(workdir),
): string {
  const record = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const pathKey = FILE_TOOL_PATH_KEY[toolName];
  let summary: string;
  if (toolName === "Bash" && typeof record.command === "string") {
    summary = revealHidden(mask(record.command));
  } else if (pathKey !== undefined && typeof record[pathKey] === "string") {
    // 상대 경로는 작업 디렉터리에 붙여 본다 — `../../etc/hosts` 도 밖으로 가려진다
    summary = revealHidden(mask.path(resolve(workdir, record[pathKey])));
  } else {
    // JSON.stringify 는 양방향 서식·U+2028 을 이스케이프하지 않는다
    summary = elide(revealHidden(mask.json(JSON.stringify(input) ?? "null")), JSON_SUMMARY_MAX);
  }
  return elide(summary, SUMMARY_MAX);
}

/**
 * 승인 카드 「전체 보기」의 도구 입력 JSON 전체 — 가림·숨김 글자 드러내기는 요약(summarizeToolInput)과 같은 규칙이다(요약은 가렸는데
 * 전체 보기에서 호스트 경로가 보이면 안 된다). ARGS_MAX(UTF-16)를 넘으면 끝을 자르고 표시를 남긴다 — 앞쪽 요약이 이미 꼬리를 보인다
 */
export function fullToolArgs(input: unknown, workdir: string, mask = workdirMasker(workdir)): string {
  return cutArgs(shownArgs(input, mask));
}
const shownArgs = (input: unknown, mask: PathMasker): string =>
  revealHidden(mask.json(JSON.stringify(input) ?? "null"));

export function createCanUseTool(deps: CanUseToolDeps): CanUseTool {
  return async (toolName, input, options) => {
    const id = options.toolUseID;
    const signal = deps.signal ? AbortSignal.any([options.signal, deps.signal]) : options.signal;
    if (signal.aborted) return { behavior: "deny", message: APPROVAL_WITHDRAWN_MESSAGE };
    const key = alwaysAllowKey(toolName, input, deps.workdir);
    if (deps.alwaysAllowed?.has(key)) return { behavior: "allow", updatedInput: input };
    const args = shownArgs(input, deps.mask ?? workdirMasker(deps.workdir));
    if (SHELL_TOOLS.has(toolName) && typeof input?.command === "string" && tooLongToShow(args)) {
      deps.onRefused?.(LONG_COMMAND_REASON);
      return { behavior: "deny", message: LONG_COMMAND_NOTE };
    }
    const suggestions = options.suggestions ?? [];
    // suppressAlwaysAllowRule — 그 규칙이 이 요청보다 넓은 것을 허용한다고 CLI 가 알린 경우
    const canAllowAlways =
      (suggestions.length > 0 || deps.alwaysAllowed !== undefined) &&
      options.suppressAlwaysAllowRule !== true;
    // 기다림을 먼저 건다 — 결정이 요청 프레임과 같은 틱에 돌아와도 잃지 않게
    const decision = deps.waitDecision(id, signal);
    deps.emit({
      providerApprovalId: id,
      runId: deps.runId,
      sessionKey: deps.sessionKey,
      toolCallId: id,
      toolName: clip(toolName, TOOL_NAME_MAX),
      summary: summarizeToolInput(toolName, input, deps.workdir, deps.mask),
      args: cutArgs(args),
      canAllowAlways,
    });
    let outcome: ApprovalOutcome;
    try {
      outcome = await decision;
    } catch {
      deps.withdraw(id);
      return { behavior: "deny", message: APPROVAL_WITHDRAWN_MESSAGE };
    }
    if (outcome.decision === "deny") {
      return {
        behavior: "deny",
        message: outcome.reason === "expired" ? APPROVAL_EXPIRED_MESSAGE : APPROVAL_DENIED_MESSAGE,
      };
    }
    if (outcome.decision === "allow-always" && canAllowAlways) {
      if (suggestions.length === 0) {
        deps.alwaysAllowed?.add(key);
        return { behavior: "allow", updatedInput: input };
      }
      // 제안은 localSettings 로 온다(ADR 0007 4.2) — 러너 머신의 설정 파일에 쓰지 않고 이 세션에만
      return {
        behavior: "allow",
        updatedInput: input,
        updatedPermissions: suggestions.map((s) => ({ ...s, destination: "session" as const })),
      };
    }
    return { behavior: "allow", updatedInput: input };
  };
}
