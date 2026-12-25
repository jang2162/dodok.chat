import { z } from "zod";
import { type ApiError, ErrorCode } from "../common";

/** 주소의 조직 이름. 지금은 이것만 받고 나머지는 404 다 */
export const DEFAULT_ORG_SLUG = "default";

/**
 * 조직에 속하지 않는 REST(`/api/v1` 뒤). 로그인·사람·초대·개인 토큰은 core 가 대신할 것이고, 기기는 사람의 것이며, 설치 파일과 러너 토큰
 * 확인은 토큰이 조직을 정한다
 */
const NOT_ORG =
  /^\/(?:(?:auth|members|invites|push)(?=[/?]|$)|me(?:\/(?:password|tokens)(?=[/?]|$)|(?=\?|$))|setup\/(?:plugin\.tgz|runner\.tgz|plugin-install\.sh|runner-tokens\/self)(?=\?|$))/;

/** `me` 는 core 의 예약 이름이라 조직 아래에서는 다르게 부른다 */
const RENAMED: readonly (readonly [legacy: string, current: string])[] = [
  ["/me/avatar", "/profile/avatar"],
  ["/me/status", "/profile/status"],
  ["/me/sidebar", "/sidebar"],
  ["/me/unread", "/unread"],
];

const rename = (path: string, from: 0 | 1): string => {
  const [, name = "", query = ""] = /^([^?]*)(.*)$/s.exec(path) ?? [];
  const pair = RENAMED.find((r) => r[from] === name);
  return pair ? pair[from === 0 ? 1 : 0] + query : path;
};

/** 옛 주소의 뒷부분(`/channels`, `/me/unread`)을 새 주소의 뒷부분으로 — 조직에 속하지 않으면 그대로 둔다 */
export function orgPath(path: string, slug: string = DEFAULT_ORG_SLUG): string {
  return NOT_ORG.test(path) ? path : `/orgs/${slug}${rename(path, 0)}`;
}

/** 조직 주소에서 `/orgs/{slug}` 를 뗀 뒷부분을 옛 주소의 뒷부분으로 */
export const legacyPath = (path: string): string => rename(path, 1);

type ProblemCode =
  | "unauthenticated"
  | "permission_denied"
  | "not_found"
  | "validation_failed"
  | "conflict"
  | "rate_limited"
  | "unavailable"
  | "bad_request"
  | "internal_error";

/** 새 주소의 오류 이름. 두 번째가 있으면 `reason` 에 옛 이름을 소문자로 싣는다 — 같은 `code` 를 화면이 다시 가른다 */
const PROBLEM: Record<ErrorCode, readonly [code: ProblemCode, reason?: true]> = {
  UNAUTHORIZED: ["unauthenticated"],
  FORBIDDEN: ["permission_denied"],
  NOT_FOUND: ["not_found"],
  VALIDATION: ["validation_failed"],
  CONFLICT: ["conflict"],
  RATE_LIMITED: ["rate_limited"],
  INTERNAL: ["internal_error"],
  RELAY_LIMIT: ["conflict", true],
  CONSUMED: ["conflict", true],
  AGENT_ARCHIVED: ["conflict", true],
  MEMBER_DEACTIVATED: ["conflict", true],
  CHANNEL_ARCHIVED: ["conflict", true],
  CONVERSATION_CLOSED: ["conflict", true],
  DM_READ_ONLY: ["conflict", true],
  RUN_LIMIT: ["rate_limited", true], // 402 가 아니다 — 요금제가 아니라 조직이 스스로 정한 한도다
  OUT_OF_SCOPE: ["permission_denied", true],
  ADAPTER_UNAVAILABLE: ["unavailable", true],
  PROVIDER_AUTH: ["unavailable", true],
  RUNNER_CEILING: ["unavailable", true],
  PUSH_UNAVAILABLE: ["unavailable", true],
  TIMEOUT: ["unavailable", true],
  INSUFFICIENT_STORAGE: ["unavailable", true],
  PROTOCOL_MISMATCH: ["bad_request", true],
  EXPIRED: ["bad_request", true],
};

/** 옛 오류 이름을 새 주소의 `code` 와 `reason` 으로. 본문 크기·형식처럼 400 이 아닌 VALIDATION 은 `bad_request` 다 */
export function problemOf(code: ErrorCode, status: number): { code: ProblemCode; reason?: string } {
  if (code === "VALIDATION" && status !== 400) return { code: "bad_request" };
  const [problem, hasReason] = PROBLEM[code];
  return { code: problem, ...(hasReason ? { reason: code.toLowerCase() } : {}) };
}

const Problem = z.object({
  code: z.string(),
  title: z.string(),
  detail: z.string().optional(),
  reason: z.string().optional(),
  userMessage: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** 새 주소의 오류를 앱이 쓰는 모양으로. 오류 본문이 아니면 null — 모르는 `code` 는 INTERNAL 로 본다 */
export function apiErrorOfProblem(body: unknown): ApiError | null {
  const parsed = Problem.safeParse(body);
  if (!parsed.success) return null;
  const { code, reason, title, detail, userMessage, params } = parsed.data;
  const named = ErrorCode.safeParse(reason?.toUpperCase());
  const plain = ErrorCode.options.find((c) => PROBLEM[c][0] === code && !PROBLEM[c][1]);
  return {
    code: named.success ? named.data : (plain ?? (code === "bad_request" ? "VALIDATION" : "INTERNAL")),
    message: userMessage ?? detail ?? title,
    ...(params === undefined ? {} : { details: params }),
  };
}
