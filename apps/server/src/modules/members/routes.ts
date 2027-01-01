/**
 * 초대·재설정 링크·「내 계정」 REST(팀 스펙 3.2~3.5). 원문 토큰은 발급 응답에만 싣고 그 응답은 `Cache-Control: no-store`.
 * lookup·accept·reset 은 로그인 없이 열려 있어 셋이 한 IP 버킷(invitePublicLimit)을 지난다 — 로그인 버킷과는 따로다.
 */
import {
  AcceptInviteBody,
  ChangePasswordBody,
  Id,
  type InviteLookup,
  IssueInviteBody,
  type IssuedInvite,
  IssueResetLinkBody,
  type LocalTokenStatus,
  TokenBody,
  UpdateMeBody,
} from "@dodok/shared";
import type { SignInResult } from "@sillplate/auth";
import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestHookHandler } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { previousToken } from "../../auth/previous-token";
import { isProblem } from "../../auth/problem";
import { callAuth, sendCookies } from "../../auth/request";
import { loadUser, loadWorkspace } from "../../auth/routes";
import { refuseScript, requireRole, requireSession, roleOf, sessionUser } from "../../auth/roles";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { parseBody, parseParams } from "../../http/validate";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { recordRateLimit } from "../ops/http-limits";
import type { Limits } from "../ops/limits";
import { KeyedLimiter } from "../ops/ratelimit";
import type { OpsService } from "../ops/service";
import { acceptInvite, inviteNotFound, normalizeEmail } from "./accept";
import { updateDisplayName } from "./account";
import {
  canIssueResetLink,
  findValidInvite,
  getPendingInvite,
  issueInvite,
  listPendingInvites,
  recordResetLink,
  revokeInvite,
} from "./invites";
import { broadcastPeople } from "./people";
import { inSection } from "../../http/in-section";
import { released } from "../../db/section";

export type MemberRouteContext = {
  auth: Auth;
  db: Db;
  /** 가입·표시 이름 바꾸기 뒤 people.changed(people.ts broadcastPeople) */
  bus: ServerBus;
  logger: Logger;
  workspaceId: string;
  /** 링크 url 의 앞부분(`<PUBLIC_URL>/join/<token>`) */
  appOrigin: string;
  limits: Pick<Limits, "inviteIssuePerMin">;
  /** 로그인과 같이 쓰는 IP 버킷(auth/routes.ts createIpLimit, LIMITS.localLoginPerMin) — me/password 가 지난다 */
  loginLimit: onRequestHookHandler;
  /** lookup·accept·reset 이 같이 쓰는 IP 버킷(createIpLimit, LIMITS.invitePublicPerMin) */
  invitePublicLimit: onRequestHookHandler;
  ops: Pick<OpsService, "record">;
  /** 레이트리밋 시계 — app.ts 의 limitClock */
  limitNow: () => number;
  /** 만료 판정 시계(기본 new Date) */
  now?: () => Date;
};

const IdParams = z.object({ id: Id });
const UserParams = z.object({ userId: Id });

export function registerMemberRoutes(fastify: FastifyInstance, ctx: MemberRouteContext): void {
  const now = ctx.now ?? (() => new Date());
  const admin = requireRole(ctx, "admin");
  const acceptDeps = {
    db: ctx.db,
    auth: ctx.auth,
    workspaceId: ctx.workspaceId,
    logger: ctx.logger,
    now,
  };
  const issueLimiter = new KeyedLimiter({ perMin: ctx.limits.inviteIssuePerMin, now: ctx.limitNow });
  // 초대와 재설정 링크가 한 버킷 — 링크를 대량으로 찍어 두는 것을 막는다(스펙 7장)
  const issueLimit = async (request: FastifyRequest): Promise<void> => {
    if (issueLimiter.take(sessionUser(request).id)) return;
    recordRateLimit(ctx.ops, request);
    throw apiError("RATE_LIMITED", "링크 발급 요청이 너무 많습니다");
  };
  const joinUrl = (token: string) => `${ctx.appOrigin.replace(/\/+$/, "")}/join/${token}`;
  const issued = (reply: FastifyReply, result: IssuedInvite) =>
    reply.status(201).header("cache-control", "no-store").send(result);

  fastify.post(
    "/api/v1/invites",
    { preHandler: [admin, issueLimit] },
    inSection(ctx.db, async (request, reply) => {
      const { role } = parseBody(IssueInviteBody, request.body);
      const me = sessionUser(request);
      if (role === "admin" && me.role !== "owner")
        throw apiError("FORBIDDEN", "관리자 초대는 소유자만 할 수 있습니다");
      if (role === "admin") refuseScript(request);
      const { invite, token } = await issueInvite(ctx.db, {
        workspaceId: ctx.workspaceId,
        role,
        createdBy: me.id,
        now: now(),
      });
      ctx.logger.info({ inviteId: invite.id, role, by: me.id }, "invite issued");
      return issued(reply, { invite, token, url: joinUrl(token) });
    }),
  );

  fastify.get(
    "/api/v1/invites",
    { preHandler: admin },
    inSection(ctx.db, async () => ({
      invites: await listPendingInvites(ctx.db, ctx.workspaceId, now()),
    })),
  );

  fastify.delete(
    "/api/v1/invites/:id",
    { preHandler: admin },
    inSection(ctx.db, async (request, reply) => {
      const { id } = parseParams(IdParams, request.params);
      const me = sessionUser(request);
      const at = now();
      const pending = await getPendingInvite(ctx.db, ctx.workspaceId, id, at);
      if (!pending) throw apiError("NOT_FOUND", "대기 중인 초대를 찾을 수 없습니다");
      if (pending.role === "admin" && me.role !== "owner")
        throw apiError("FORBIDDEN", "관리자 초대는 소유자만 폐기할 수 있습니다");
      if (!(await revokeInvite(ctx.db, ctx.workspaceId, id, at)))
        throw apiError("NOT_FOUND", "대기 중인 초대를 찾을 수 없습니다");
      ctx.logger.info({ inviteId: id, by: me.id }, "invite revoked");
      return reply.status(204).send();
    }),
  );

  fastify.post(
    "/api/v1/members/:userId/reset-link",
    { preHandler: [admin, issueLimit] },
    inSection(ctx.db, async (request, reply) => {
      const { userId } = parseParams(UserParams, request.params);
      refuseScript(request);
      const { resetSecondFactor } = parseBody(IssueResetLinkBody, request.body ?? {});
      const me = sessionUser(request);
      // 관리자가 비밀번호와 2단계 인증을 둘 다 풀 수 있으면 그 멤버로 로그인해 DM 을 읽을 수 있다
      if (resetSecondFactor && me.role !== "owner")
        throw apiError("FORBIDDEN", "2단계 인증 초기화는 소유자만 할 수 있습니다");
      const target = await roleOf(ctx.db, ctx.workspaceId, userId);
      if (!target) throw apiError("NOT_FOUND", "member not found");
      if (!canIssueResetLink(me.role, target))
        throw apiError(
          "FORBIDDEN",
          target === "owner"
            ? "소유자는 재설정 링크를 받을 수 없습니다"
            : "관리자는 멤버의 재설정 링크만 만들 수 있습니다",
        );
      const { key, url } = await ctx.auth.createRecoveryLink(await ctx.auth.usernameOf(userId), {
        resetSecondFactor,
      });
      const invite = await recordResetLink(ctx.db, {
        workspaceId: ctx.workspaceId,
        targetUserId: userId,
        createdBy: me.id,
        now: now(),
      });
      ctx.logger.info(
        { inviteId: invite.id, targetUserId: userId, by: me.id, resetSecondFactor },
        "reset link issued",
      );
      return issued(reply, { invite, token: key, url });
    }),
  );

  fastify.post(
    "/api/v1/invites/lookup",
    { onRequest: ctx.invitePublicLimit },
    inSection(ctx.db, async (request) => {
      const { token } = parseBody(TokenBody, request.body);
      const invite = await findValidInvite(ctx.db, token, now());
      // 0.21 까지의 재설정 링크는 더 받지 않는다 — 쓰면 바로 로그인시켜 2단계 인증을 건너뛰는 길이었다
      if (!invite || invite.kind !== "invite" || invite.workspaceId !== ctx.workspaceId)
        throw inviteNotFound();
      const required = await released(async () => (await ctx.auth.signInPolicy()).policy !== "password");
      const result: InviteLookup = {
        workspaceName: (await loadWorkspace(ctx.db, ctx.workspaceId)).name,
        kind: invite.kind,
        ...(invite.role ? { role: invite.role } : {}),
        ...(required ? { secondFactor: true } : {}),
      };
      return result;
    }),
  );

  fastify.post("/api/v1/invites/accept", { onRequest: ctx.invitePublicLimit }, async (request, reply) => {
    const body = parseBody(AcceptInviteBody, request.body);
    const { userId } = await acceptInvite(acceptDeps, body);
    await ctx.db.section(() => broadcastPeople(ctx.bus, ctx.db, ctx.workspaceId));
    const user = await ctx.db.section(() => loadUser(ctx.db, userId));
    // 방금 정한 이름과 비밀번호로 로그인한다. 2단계 인증이 필수면 여기서 세션이 나오지 않고 등록이 이어진다. 로그인하지 못해도(같은
    // 주소에서 시도가 너무 많았다) 가입은 끝났다 — 오류로 답하면 다시 가입하려다 「이미 가입된 이메일」을 본다
    const signed = await callAuth(ctx.auth, request, "/api/auth/sign-in", {
      login: normalizeEmail(body.email),
      password: body.password,
    }).catch((err: unknown) => {
      if (isProblem(err)) return null;
      throw err;
    });
    if (signed) sendCookies(reply, signed);
    return { user, signIn: (signed?.body ?? null) as SignInResult | null };
  });

  const localToken = { preHandler: requireRole(ctx, "owner"), config: { orgOnly: true } };
  fastify.get("/api/v1/orgs/:orgSlug/local-token", localToken, async (request): Promise<LocalTokenStatus> => {
    const { usable, isPassword } = await previousToken.status(ctx.db.pg.pool, sessionUser(request).id);
    return {
      usable: usable && {
        expiresAt: usable.expiresAt.toISOString(),
        lastUsedAt: usable.lastUsedAt?.toISOString() ?? null,
      },
      isPassword,
    };
  });
  fastify.delete("/api/v1/orgs/:orgSlug/local-token", localToken, async (request, reply) => {
    refuseScript(request);
    await previousToken.revoke(ctx.db.pg.pool);
    ctx.logger.info({ by: sessionUser(request).id }, "local token revoked");
    return reply.status(204).send();
  });

  // 업데이트하기 전에 열어 둔 재설정 화면 — 새 링크는 `/recover` 다
  fastify.post("/api/v1/invites/reset", { onRequest: ctx.invitePublicLimit }, async () => {
    throw inviteNotFound();
  });

  fastify.patch(
    "/api/v1/me",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => {
      const { displayName } = parseBody(UpdateMeBody, request.body);
      const me = sessionUser(request);
      await updateDisplayName(ctx.db, me.id, displayName);
      await broadcastPeople(ctx.bus, ctx.db, ctx.workspaceId);
      return { user: await loadUser(ctx.db, me.id) };
    }),
  );

  /**
   * 업데이트하기 전에 열어 둔 화면의 비밀번호 변경. 새 화면은 `/api/auth/change-password` 를 쓴다. 틀린 현재 비밀번호는 401 이 아니라
   * 400 field "current" — 그 화면은 401 을 「세션 끝남」으로 읽는다
   */
  fastify.post(
    "/api/v1/me/password",
    { onRequest: ctx.loginLimit, preHandler: requireSession(ctx) },
    async (request, reply) => {
      refuseScript(request);
      const { current, next } = parseBody(ChangePasswordBody, request.body);
      const changed = await callAuth(ctx.auth, request, "/api/auth/change-password", {
        currentPassword: current,
        newPassword: next,
      }).catch((err: unknown) => {
        if (isProblem(err, "invalid_credentials"))
          throw apiError("VALIDATION", "현재 비밀번호가 맞지 않습니다", { field: "current" });
        throw err;
      });
      sendCookies(reply, changed);
      return reply.status(204).send();
    },
  );
}
