import { ApiError, apiErrorOfProblem, type ErrorCode, orgPath } from "@dodok/shared";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    /** 서버 봉투의 `details` — 가입 409·비밀번호 400 의 `field` 처럼 폼이 칸을 가를 때 본다 */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

/**
 * 응답을 받지 못한 실패(오프라인·서버 꺼짐·받다 끊김) — 원래 오류는 `cause`.
 * `ApiRequestError.code` 는 서버 계약(ErrorCode)이라 여기에 섞지 않고 따로 둔다
 */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super("서버에 연결할 수 없습니다", { cause });
    this.name = "NetworkError";
  }
}

/**
 * 앱이 쓰는 짧은 경로(`/channels`)를 서버 주소로 — 조직에 속하는 것은 조직 주소로 간다. 화면은 조직을 모른다.
 * 첨부 링크만 이것을 쓰지 않는다(features/attachments/url.ts)
 */
export const apiUrl = (path: string): string => `/api/v1${orgPath(path)}`;

/** 서버의 오류 본문 — 조직 주소는 application/problem+json, 나머지는 `{ code, message }`. 오류 본문이 아니면 null */
export function parseApiError(body: unknown): ApiError | null {
  const plain = ApiError.safeParse(body);
  return plain.success ? plain.data : apiErrorOfProblem(body);
}

/**
 * 같은 출처 REST(`apiUrl(path)`). 인증은 httpOnly 쿠키가 자동으로 붙는다 — 토큰을 다루지 않는다.
 * `signal` 은 그 호출만의 중단·시간 제한(전역 시간 제한은 없다) — 끊기면 받지 못한 것과 같게 `NetworkError`
 */
export async function api<T>(
  method: HttpMethod,
  path: string,
  body?: unknown,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  return send<T>(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  });
}

/** 바이트 본문(아바타 그림) — Content-Type 은 그 Blob 의 형식. 오류 처리는 `api` 와 같다 */
export async function apiBytes<T>(method: HttpMethod, path: string, body: Blob): Promise<T> {
  return send<T>(path, {
    method,
    credentials: "same-origin",
    headers: { "content-type": body.type || "application/octet-stream" },
    body,
  });
}

async function send<T>(path: string, init: RequestInit): Promise<T> {
  // 요청을 보내고 본문을 다 받기까지만 네트워크 실패로 본다 — 직렬화 같은 코드 오류는 그대로 올라간다
  let res: Response;
  let text: string;
  try {
    res = await fetch(apiUrl(path), init);
    text = await res.text();
  } catch (e) {
    throw new NetworkError(e);
  }
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const error = parseApiError(json);
    if (error) throw new ApiRequestError(res.status, error.code, error.message, error.details);
    // 봉투 없는 오류(프록시 502·504 등) — 영문 상태 문구 대신 한국어 일반 문구. 전역 토스트에 그대로 나간다
    const what = res.status >= 500 ? "서버가 요청을 처리하지 못했습니다" : "요청을 처리하지 못했습니다";
    throw new ApiRequestError(res.status, "INTERNAL", `${what} (${res.status})`);
  }
  return json as T;
}
