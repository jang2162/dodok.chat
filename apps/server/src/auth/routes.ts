import { LocalLoginBody, type User } from "@dodok/shared";
import type { SignInResult } from "@sillplate/auth";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest, onRequestHookHandler } from "fastify";
import { shownEmail } from "../accounts/owner-email";
import { type Db, one } from "../db/client";
import { memberships, users, workspaces } from "../db/schema";
import { apiError } from "../http/errors";
import type { Logger } from "../logger";
import { readMyStatus } from "../modules/profile/status";
import { recordRateLimit } from "../modules/ops/http-limits";
import type { OpsService } from "../modules/ops/service";
import type { Auth } from "./index";
import { previousToken } from "./previous-token";
import { isProblem } from "./problem";
import { callAuth, sendCookies } from "./request";
import { requireRole, requireSession, sessionUser } from "./roles";
import { inSection } from "../http/in-section";

// 라우트 모듈들이 이 경로로 가져온다 — 정의는 auth/roles.ts
export { requireSession, sessionUser };

export type AuthRouteContext = {
  auth: Auth;
  db: Db;
  logger: Logger;
  workspaceId: string;
  /** /api/v1/auth/local 의 IP 버킷(createIpLimit, LIMITS.localLoginPerMin) — me/password 와 같이 쓴다 */
  loginLimit: onRequestHookHandler;
  /** 로그아웃 뒤 그 세션의 열린 wire 소켓을 끊는다(realtime/socket.ts disconnectSessions) */
  disconnectSessions(sessionIds: readonly string[]): void;
};

/** 이메일 모양 로그인 실패는 까닭(없는 이메일·틀린 비밀번호)을 가르지 않는다 */
const WRONG_LOGIN = "이메일 또는 비밀번호가 맞지 않습니다";
/** 업데이트하기 전에 열어 둔 화면에는 새 로그인의 칸이 없다 */
export const RELOAD_TO_SIGN_IN = "화면이 업데이트되었습니다. 새로고침한 뒤 로그인하세요.";

/**
 * 여러 경로가 같이 쓰는 IP 당 분당 상한 하나 — 로그인(LIMITS.localLoginPerMin)·초대 경로(LIMITS.invitePublicPerMin)가 하나씩 만든다.
 * route config.rateLimit 은 경로마다 저장소를 새로 만들어 버킷이 갈린다(@fastify/rate-limit LocalStore.child) — 경로를 옮겨 다니며
 * 대입하지 못하게 fastify.rateLimit 핸들러 하나를 여러 경로의 onRequest 에 건다. 이 함수를 부를 때마다 저장소가 따로 생긴다
 */
export function createIpLimit(
  fastify: FastifyInstance,
  opts: { perMin: number; ops: Pick<OpsService, "record"> },
): onRequestHookHandler {
  return fastify.rateLimit({
    max: opts.perMin,
    timeWindow: "1 minute",
    onExceeded: (request: FastifyRequest) => recordRateLimit(opts.ops, request),
  });
}

export function registerAuthRoutes(fastify: FastifyInstance, ctx: AuthRouteContext): void {
  /**
   * 0.21 까지의 로그인 주소. 새 화면은 `/api/auth/sign-in` 을 쓴다.
   * - `{ email, password }`: 업데이트하기 전에 열어 둔 화면. 로그인은 새 것과 같은 처리기가 한다.
   * - `{ token }`: 옛 로컬 토큰을 쓰는 스크립트. 쿠키를 주지 않고 `Authorization` 에서만 통하는 값을 준다. 브라우저가 보냈으면 옛 화면의
   *   「소유자 로컬 토큰으로 로그인」이다 — 이 길로는 웹에 들어올 수 없으니 새로고침하라고 답한다.
   */
  fastify.post("/api/v1/auth/local", { onRequest: ctx.loginLimit }, async (request, reply) => {
    const body = LocalLoginBody.safeParse(request.body);
    if (!body.success) throw apiError("VALIDATION", "token 또는 email과 password가 필요합니다");
    if ("token" in body.data) {
      const until = await previousToken.verify(ctx.db.pg.pool, body.data.token);
      if (!until) throw apiError("UNAUTHORIZED", "토큰이 맞지 않습니다");
      if (request.headers["sec-fetch-site"] !== undefined || request.headers.origin !== undefined)
        throw apiError("CONFLICT", RELOAD_TO_SIGN_IN);
      const owner = await ctx.db.section(() => ownerIdOf(ctx.db, ctx.workspaceId));
      if (!owner) throw apiError("UNAUTHORIZED", "토큰이 맞지 않습니다");
      const session = await ctx.auth.old.openScript(owner, until);
      reply.header("cache-control", "no-store");
      return { sessionToken: session.value, user: await ctx.db.section(() => loadUser(ctx.db, owner)) };
    }
    const { email, password } = body.data;
    const signed = await callAuth(ctx.auth, request, "/api/auth/sign-in", { login: email, password }).catch(
      (err: unknown) => {
        throw isProblem(err, "invalid_credentials") ? apiError("UNAUTHORIZED", WRONG_LOGIN) : err;
      },
    );
    const result = signed.body as SignInResult;
    if (result.status !== "signed_in") throw apiError("CONFLICT", RELOAD_TO_SIGN_IN);
    sendCookies(reply, signed);
    return { user: await ctx.db.section(() => loadUser(ctx.db, result.user.id)) };
  });

  fastify.get(
    "/api/v1/auth/me",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => ({
      user: await loadUser(ctx.db, sessionUser(request).id),
      // workspaceId 는 기존 클라이언트를 위해 남긴다 — 이름이 필요한 화면은 workspace 를 본다
      workspaceId: ctx.workspaceId,
      workspace: await loadWorkspace(ctx.db, ctx.workspaceId),
      // 그 워크스페이스 membership 의 역할 — 웹이 역할별 진입점을 가른다. 행이 없으면 requireSession 이 이미 401 로 막았다
      role: sessionUser(request).role,
      // 본인의 상태 — 수동 모드·만료·방해 금지 옵션은 여기와 user 룸 me.status 로만 간다(프로필 스펙 2장)
      status: await readMyStatus(ctx.db, sessionUser(request).id, new Date()),
    })),
  );

  // 같은 쿠키를 쓰는 다른 탭의 소켓도 이 세션이다 — 세션을 지운 뒤 그 세션의 소켓을 모두 끊는다
  fastify.post("/api/v1/auth/logout", { preHandler: requireSession(ctx) }, async (request, reply) => {
    const { sessionId, script } = sessionUser(request);
    if (script) ctx.disconnectSessions(await ctx.auth.old.end(sessionId));
    else sendCookies(reply, await callAuth(ctx.auth, request, "/api/auth/sign-out"));
    return { ok: true };
  });
}

/** owner 세션만 통과시키는 preHandler(설정 마법사 결정 6) — requireRole(ctx, "owner") 의 이름 */
export function requireOwner(ctx: { auth: Auth; db: Db; workspaceId: string }) {
  return requireRole(ctx, "owner");
}

/** 이 워크스페이스의 소유자. 첫 설정을 마치기 전이면 없다 */
export async function ownerIdOf(db: Db, workspaceId: string): Promise<string | undefined> {
  const row = await one(
    db
      .select({ id: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, "owner"))),
  );
  return row?.id;
}

export async function loadWorkspace(db: Db, id: string): Promise<{ id: string; name: string }> {
  const row = await one(
    db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.id, id)),
  );
  // 부팅이 ensureWorkspace 로 보장한다 — 없으면 DB 가 갈린 것이다
  if (!row) throw apiError("INTERNAL", "workspace not found");
  return row;
}

export async function loadUser(db: Db, id: string): Promise<User> {
  const row = await one(db.select().from(users).where(eq(users.id, id)));
  // 로그인은 했는데 users 행이 없으면 dodok 사용자가 아니다
  if (!row) throw apiError("UNAUTHORIZED", "사용자를 찾을 수 없습니다");
  const email = shownEmail(row.email);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    handle: row.handle,
    displayName: row.displayName,
    ...(email ? { email } : {}),
    authProvider: row.authProvider as User["authProvider"],
    ...(row.avatarUrl ? { avatarUrl: row.avatarUrl } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}
