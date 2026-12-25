/**
 * 「연결」 탭 러너 API(러너 스펙 5장) — 토큰 발급은 멤버 누구나(발급한 사람이 그 러너의 주인), 다시 발급·폐기는 그 러너의 주인·admin 이상
 * (연결 탭 통합 스펙 5.2 — 판정은 auth/policies.ts). 러너 tgz 만 owner 세션 또는 러너 토큰(설정 통합 스펙 「토큰으로 설치 파일 받기」 절). 토큰 원문은 발급·다시 발급 응답에만 싣고 그 응답은 `Cache-Control: no-store`.
 * 목록·상태·로그·wire 어디에도 원문은 없다(브리지 토큰 API — setup/routes.ts — 와 같은 규칙)
 */
import {
  Id,
  IssueRunnerTokenInput,
  roleAtLeast,
  type IssueRunnerTokenResult,
  type ReissueRunnerTokenResult,
  type RunnerTokenSelf,
} from "@dodok/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AdapterRegistry } from "../../adapters/registry";
import type { Auth } from "../../auth";
import { authorizeConnectionCreate, authorizeConnectionManage } from "../../auth/policies";
import { requireSession } from "../../auth/roles";
import { sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { bearerOf } from "../../http/agent-token";
import { apiError } from "../../http/errors";
import { parseBody, parseParams } from "../../http/validate";
import type { Logger } from "../../logger";
import { canReadConnection, findRunner, isOwner } from "../connections/owner";
import { requireOwnerOrToken } from "../setup/installer-auth";
import { sendPackedFile } from "../setup/routes";
import type { RunnerFile } from "./runner-file";
import {
  hideRevokedRunnerTokens,
  hideRunnerToken,
  issueRunnerToken,
  listRunnerTokens,
  reissueRunnerToken,
  revokeRunnerToken,
} from "./tokens";
import { inSection } from "../../http/in-section";

/** 러너 설정 파일의 tokenFile 권장 자리 — 원문은 설정 파일이 아니라 이 파일에 둔다 */
export const RUNNER_TOKEN_FILE = "~/.dodok-runner/token";

/** 러너 설정의 serverUrl — 브리지 공개 주소(setup/status.ts bridgePublicUrl)의 오리진을 http(s) 로. 러너는 여기에 /runner 를 붙인다 */
export function runnerServerUrl(bridgePublicUrl: string): string {
  const url = new URL(bridgePublicUrl);
  const protocol = url.protocol === "wss:" ? "https:" : "http:";
  return `${protocol}//${url.host}`;
}

export type RunnerRouteContext = {
  auth: Auth;
  db: Db;
  logger: Logger;
  workspaceId: string;
  /** 러너 어댑터(runner) — 목록의 connected·폐기 때 그 토큰의 연결 끊기. 붙지 않았으면 둘 다 할 일이 없다 */
  registry: Pick<AdapterRegistry, "forProvider">;
  /** 부팅 때 잰 품은 러너 파일(없으면 null) */
  runnerFile: RunnerFile | null;
  serverUrl: string;
  /** 러너 토큰 인증(requireAgentToken — 첨부 HTTP·핸드셰이크와 같은 실패 카운터) */
  runnerToken: (request: FastifyRequest) => Promise<void>;
  /**
   * 토큰 자기 확인 경로의 러너 토큰 인증을 만든다 — 같은 실패 카운터(requireAgentToken), 통과한 검증 결과(verifyRunnerTokenDb 의
   * { tokenId, label })를 받은 verified 에 남긴다. 세션은 받지 않는다
   */
  runnerTokenSelf: (verified: WeakMap<FastifyRequest, unknown>) => (request: FastifyRequest) => Promise<void>;
  /** 토큰 발급·다시 발급·폐기 뒤 — setup.status 를 다시 알린다 */
  changed(): Promise<void>;
};

const TokenParams = z.object({ id: Id });

/** 파일이 없을 때의 404 — 웹이 받기 대신 만드는 법을 보인다 */
const runnerFileMissing = () => apiError("NOT_FOUND", "RUNNER_FILE_MISSING");

export function registerRunnerRoutes(fastify: FastifyInstance, ctx: RunnerRouteContext): void {
  const session = { preHandler: requireSession(ctx) };
  /** 그 러너의 주인·admin 이상 — 없는 id 는 정책보다 먼저 404(다른 사람이 id 로 있는지 떠보지 못하게 판정 순서를 맞춘다) */
  const manageable = async (request: FastifyRequest, id: string) => {
    const user = sessionUser(request);
    const runner = await findRunner(ctx.db, ctx.workspaceId, id);
    if (!runner) throw apiError("NOT_FOUND", "runner token not found");
    authorizeConnectionManage({ role: user.role, ownsConnection: isOwner(runner.owner, user.id) });
  };
  const connectedTokenIds = (): ReadonlySet<string> => {
    const detail = ctx.registry.forProvider("runner")?.setupDetail();
    return new Set(detail?.provider === "runner" ? detail.runners.map((r) => r.tokenId) : []);
  };

  /** 그 사람이 볼 수 있는 러너만 — member 는 자기 것, admin 이상은 모두(연결 탭 통합 스펙 5.3) */
  fastify.get(
    "/api/v1/orgs/:orgSlug/setup/runner-tokens",
    session,
    inSection(ctx.db, async (request) => {
      const user = sessionUser(request);
      return {
        tokens: (await listRunnerTokens(ctx.db, ctx.workspaceId, connectedTokenIds())).filter((token) =>
          canReadConnection(user, token.ownerUserId),
        ),
      };
    }),
  );

  /**
   * 러너 토큰이 자기 행을 묻는다(데스크톱 앱 스펙 6.4.3) — 앱이 그 컴퓨터의 토큰 파일로 부르고, 웹은 받은 id 로 목록의 연결 여부를 본다.
   * 러너 토큰만(세션 쿠키·세션 Bearer 는 토큰 검증에서 떨어진다), 답은 id·라벨뿐
   */
  const selfVerified = new WeakMap<FastifyRequest, unknown>();
  const selfToken = ctx.runnerTokenSelf(selfVerified);
  fastify.get(
    "/api/v1/setup/runner-tokens/self",
    {
      // Bearer 가 아예 없으면 맞혀 보는 시도가 아니라 실패로 세지 않고 401(requireOwnerOrToken 과 같다) — 쿠키만 든 GET 이
      // 핸드셰이크·첨부와 같은 공용 실패 카운터를 채워 맞는 러너 토큰까지 429 로 막지 않게
      preHandler: async (request) => {
        if (!bearerOf(request)) throw apiError("UNAUTHORIZED", "러너 토큰이 필요합니다");
        await selfToken(request);
      },
    },
    inSection(ctx.db, async (request, reply) => {
      const { tokenId, label } = selfVerified.get(request) as { tokenId: string; label: string };
      const result: RunnerTokenSelf = { id: tokenId, label };
      return reply.header("cache-control", "no-store").send(result);
    }),
  );

  fastify.post(
    "/api/v1/orgs/:orgSlug/setup/runner-tokens",
    session,
    inSection(ctx.db, async (request, reply) => {
      authorizeConnectionCreate(sessionUser(request).role);
      const { label } = parseBody(IssueRunnerTokenInput, request.body);
      const { token, record } = await issueRunnerToken(
        ctx.db,
        ctx.workspaceId,
        label,
        sessionUser(request).id,
      );
      ctx.logger.info({ tokenId: record.id, label: record.label }, "runner token issued");
      await ctx.changed();
      const result: IssueRunnerTokenResult = {
        token,
        record,
        runnerConfig: { serverUrl: ctx.serverUrl, tokenFile: RUNNER_TOKEN_FILE },
      };
      // 원문을 되살릴 수 있는 캐시(브라우저·프록시)에 남기지 않는다
      return reply.status(201).header("cache-control", "no-store").send(result);
    }),
  );

  fastify.delete(
    "/api/v1/orgs/:orgSlug/setup/runner-tokens/:id",
    session,
    inSection(ctx.db, async (request, reply) => {
      const { id } = parseParams(TokenParams, request.params);
      await manageable(request, id);
      if (!(await revokeRunnerToken(ctx.db, ctx.workspaceId, id)))
        throw apiError("NOT_FOUND", "runner token not found");
      // 폐기는 이미 됐다 — 끊기가 실패해도 다음 핸드셰이크부터 거절된다. 끊긴 러너의 런은 어댑터가 ADAPTER_UNAVAILABLE 로 닫는다
      try {
        ctx.registry.forProvider("runner")?.revokeTokenSessions(id);
      } catch (err) {
        ctx.logger.warn({ err, tokenId: id }, "runner session revoke failed");
      }
      ctx.logger.info({ tokenId: id }, "runner token revoked");
      await ctx.changed();
      return reply.status(204).send();
    }),
  );

  /** 목록에서 지우기(비활성 항목 숨김 스펙 4.3) — 폐기할 수 있는 사람(그 러너의 주인·admin 이상). 폐기한 러너만(아니면 409) */
  fastify.post(
    "/api/v1/orgs/:orgSlug/setup/runner-tokens/:id/hide",
    session,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(TokenParams, request.params);
      await manageable(request, id);
      await hideRunnerToken(ctx.db, ctx.workspaceId, id);
      await ctx.changed();
      return { ok: true };
    }),
  );

  /** 폐기한 러너 모두 지우기 — admin 이상은 모두, member 는 자기 것만 */
  fastify.post(
    "/api/v1/orgs/:orgSlug/setup/runner-tokens/hide-inactive",
    session,
    inSection(ctx.db, async (request) => {
      const user = sessionUser(request);
      authorizeConnectionCreate(user.role);
      const hidden = await hideRevokedRunnerTokens(
        ctx.db,
        ctx.workspaceId,
        roleAtLeast(user.role, "admin") ? undefined : user.id,
      );
      if (hidden > 0) await ctx.changed();
      return { hidden };
    }),
  );

  /**
   * 다시 발급(러너 일반화 계획 판정 PR7) — 같은 러너(행)에 새 원문. 옛 원문의 연결은 폐기와 같은 길로 끊는다(러너는 종료 2, 열린 런은
   * 어댑터가 ADAPTER_UNAVAILABLE 로 닫는다). 프로젝트·에이전트는 그 러너에 남는다 — 머신에 새 토큰을 넣고 다시 띄우면 이어진다
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/setup/runner-tokens/:id/reissue",
    session,
    inSection(ctx.db, async (request, reply) => {
      const { id } = parseParams(TokenParams, request.params);
      await manageable(request, id);
      const { token, record } = await reissueRunnerToken(ctx.db, ctx.workspaceId, id);
      try {
        ctx.registry.forProvider("runner")?.revokeTokenSessions(id);
      } catch (err) {
        ctx.logger.warn({ err, tokenId: id }, "runner session revoke on reissue failed");
      }
      ctx.logger.info({ tokenId: id }, "runner token reissued");
      await ctx.changed();
      const result: ReissueRunnerTokenResult = {
        token,
        record,
        runnerConfig: { serverUrl: ctx.serverUrl, tokenFile: RUNNER_TOKEN_FILE },
      };
      return reply.header("cache-control", "no-store").send(result);
    }),
  );

  fastify.get(
    "/api/v1/setup/runner.tgz",
    { preHandler: requireOwnerOrToken(ctx, ctx.runnerToken) },
    async (_request, reply) =>
      sendPackedFile(reply, ctx.runnerFile, {
        missing: runnerFileMissing,
        changedMessage: "RUNNER_FILE_CHANGED: restart the server to serve the rebuilt runner",
        fileName: (sha) => `dodok-claude-runner-${sha.slice(0, 12)}.tgz`,
      }),
  );
}
