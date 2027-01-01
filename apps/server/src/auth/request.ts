import type { AuthRequest, AuthResponse } from "@sillplate/auth";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Auth } from "./index";

/** 로그인 패키지가 읽는 모양. `remoteAddress` 는 바로 앞의 상대다 — `request.ip` 는 이미 X-Forwarded-For 를 푼 값이다 */
export const toAuthRequest = (request: FastifyRequest): AuthRequest => ({
  method: request.method,
  path: request.url.split("?", 1)[0]!,
  headers: request.headers,
  ...(request.socket.remoteAddress === undefined ? {} : { remoteAddress: request.socket.remoteAddress }),
  encrypted: "encrypted" in request.socket && request.socket.encrypted === true,
  body: request.body,
});

/** `/api/auth/*` 의 처리기를 이 앱의 주소에서 부른다 — 판단과 시도 제한이 두 벌이 되지 않게. 실패는 `HttpProblem` 으로 던진다 */
export function callAuth(
  auth: Auth,
  request: FastifyRequest,
  path: string,
  body?: unknown,
): Promise<AuthResponse> {
  const route = auth.routes.find((r) => r.method === "POST" && r.path === path);
  if (!route) throw new Error(`로그인 패키지에 없는 주소입니다: ${path}`);
  return route.handle({ ...toAuthRequest(request), method: "POST", path, body });
}

export function sendCookies(reply: FastifyReply, { cookies }: AuthResponse): void {
  reply.header("cache-control", "no-store");
  for (const cookie of cookies) reply.header("set-cookie", cookie);
}
