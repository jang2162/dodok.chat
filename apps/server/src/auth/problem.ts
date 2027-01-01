import { HttpProblem } from "@sillplate/http";
import { apiError, HttpError } from "../http/errors";

/** 로그인 패키지의 오류를 이 앱의 모양으로 — `/api/auth/*` 밖의 주소가 쓴다. 까닭마다의 말은 부르는 쪽이 먼저 가른다 */
export function toHttpError(problem: HttpProblem): HttpError {
  const message = problem.userMessage ?? problem.errors?.[0]?.userMessage;
  switch (problem.status) {
    case 400: {
      const field = problem.errors?.[0]?.path;
      return apiError("VALIDATION", message ?? "입력한 값을 확인하세요", field ? { field } : undefined);
    }
    case 401:
      return apiError("UNAUTHORIZED", message ?? "로그인이 필요합니다");
    case 403:
      // MEMBER_DEACTIVATED 의 기본 상태는 409(가입) — 로그인은 403 이라 상태를 직접 준다
      return problem.reason === "account_blocked"
        ? new HttpError(403, { code: "MEMBER_DEACTIVATED", message: message ?? "비활성화된 계정입니다" })
        : apiError("FORBIDDEN", message ?? "허용되지 않는 요청입니다");
    case 404:
      return apiError("NOT_FOUND", message ?? "찾을 수 없습니다");
    case 409:
      return apiError("CONFLICT", message ?? "지금은 할 수 없는 요청입니다");
    case 429:
      return apiError("RATE_LIMITED", message ?? "요청이 너무 많습니다. 잠시 뒤 다시 시도하세요.");
    default:
      return apiError("INTERNAL", "internal error");
  }
}

export const isProblem = (err: unknown, reason?: string): err is HttpProblem =>
  err instanceof HttpProblem && (reason === undefined || err.reason === reason);
