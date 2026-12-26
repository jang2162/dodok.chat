import { DEFAULT_ORG_SLUG, legacyPath, orgPath, problemOf } from "@dodok/shared";
import { HttpProblem, toProblemBody } from "@sillplate/http";
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteOptions } from "fastify";
import { type Auth } from "../auth";
import { requireSession } from "../auth/roles";
import type { Db } from "../db/client";
import { apiError, type HttpError } from "./errors";

declare module "fastify" {
  interface FastifyContextConfig {
    /** 조직 주소에만 연다. 0.2.0 뒤에 만드는 라우트는 모두 이것을 켠다 — 옛 주소는 이미 쓰던 것만 받는다 */
    orgOnly?: boolean;
  }
}

const API = "/api/v1";
const ORGS = `${API}/orgs/`;
/** 조직 리소스의 라우트는 모두 이 앞부분으로 등록한다 — 옛 주소는 아래 훅이 함께 건다 */
const ORG_ROUTE = `${ORGS}:orgSlug`;

/** 옛 주소를 폐기하기로 한 때(RFC 9745). 없애는 날은 정해지지 않아 `Sunset` 은 보내지 않는다 */
const DEPRECATED_AT = `@${Date.UTC(2026, 11, 25) / 1000}`;

/** 새 주소로 온 요청인가 — 오류를 새 모양(application/problem+json)으로 낼 자리다 */
export const isOrgRequest = (request: Pick<FastifyRequest, "url">): boolean => request.url.startsWith(ORGS);

/** 라우트 패턴에서 조직 자리를 뗀다 — 새 주소와 옛 주소의 기록이 한 줄로 묶이게 */
export const withoutOrg = (pattern: string): string => pattern.replace("/orgs/:orgSlug", "");

const TITLES: Record<ReturnType<typeof problemOf>["code"], string> = {
  unauthenticated: "Authentication required",
  permission_denied: "Permission denied",
  not_found: "Not found",
  validation_failed: "Validation failed",
  conflict: "Conflict",
  rate_limited: "Too many requests",
  unavailable: "Service unavailable",
  bad_request: "Bad request",
  internal_error: "Internal server error",
};

/** 앱의 오류를 새 모양으로. 상태 코드는 옛 주소와 같다 */
export function sendProblem(request: FastifyRequest, reply: FastifyReply, error: HttpError): FastifyReply {
  const { code, reason } = problemOf(error.body.code, error.status);
  const { status, body } = toProblemBody(
    new HttpProblem({
      status: error.status,
      code,
      title: TITLES[code],
      userMessage: error.body.message,
      ...(reason === undefined ? {} : { reason }),
      ...(error.body.details === undefined ? {} : { params: error.body.details }),
    }),
    { requestId: request.id },
  );
  return reply.status(status).type("application/problem+json").send(body);
}

const listOf = <T>(hook: T | T[] | undefined): T[] => (hook === undefined ? [] : ([hook].flat() as T[]));

/**
 * 조직 주소의 문. 라우트보다 먼저 부른다 — 이 뒤에 `/api/v1/orgs/:orgSlug/…` 로 등록하는 라우트마다 조직을 확인하고, 같은 처리기를 옛
 * 주소에도 건다. 라우트를 두 번 등록하지 않는 까닭: 레이트리밋처럼 라우트가 쥔 상태가 둘로 갈리면 한도가 두 배가 된다.
 * 옛 주소는 다음 메이저 버전(1.0.0)에서 없앤다 — `legacy` 를 부르는 줄만 지우면 된다
 */
export function registerOrgScope(
  fastify: FastifyInstance,
  ctx: { auth: Auth; db: Db; workspaceId: string },
): void {
  const session = requireSession(ctx);
  /** 본문을 받기 전에 본다. 이름이 맞으면 세션은 라우트가 확인하고, 틀리면 로그인한 사람에게만 없다고 답한다(먼저 401) */
  const orgGuard = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if ((request.params as { orgSlug?: string }).orgSlug === DEFAULT_ORG_SLUG) return;
    await session(request, reply);
    throw apiError("NOT_FOUND", "조직을 찾을 수 없습니다");
  };
  const deprecated = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const path = request.url.split("?", 1)[0]!.slice(API.length).replaceAll(/[<>"]/g, encodeURIComponent);
    reply.headers({ deprecation: DEPRECATED_AT, link: `<${API}${orgPath(path)}>; rel="successor-version"` });
  };

  const legacy = (
    scope: FastifyInstance,
    route: RouteOptions,
    onRequest: RouteOptions["onRequest"],
  ): void => {
    scope.route({
      ...route,
      url: `${API}${legacyPath(route.url.slice(ORG_ROUTE.length))}`,
      onRequest: [deprecated, ...listOf(onRequest)] as RouteOptions["onRequest"],
    });
  };

  // 없는 주소도 새 모양의 404 다. 화면(SPA)의 와일드카드보다 먼저 맞는다. 아래 훅보다 먼저 등록해 옛 주소에는 걸지 않는다
  fastify.all(
    `${ORGS}:orgSlug/*`,
    { onRequest: async (request, reply) => void (await session(request, reply)) },
    async () => {
      throw apiError("NOT_FOUND", "찾을 수 없는 주소입니다");
    },
  );

  // GET 의 HEAD 는 Fastify 가 GET 의 옵션을 베껴 따로 연다 — 옛 주소의 HEAD 도 옛 GET 을 걸 때 생긴다
  fastify.addHook("onRoute", function (route) {
    if (!route.url.startsWith(`${ORG_ROUTE}/`) || route.method === "HEAD") return;
    const own = route.onRequest;
    route.onRequest = [orgGuard, ...listOf(own)] as RouteOptions["onRequest"];
    if (!route.config?.orgOnly) legacy(this, route, own);
  });
}
