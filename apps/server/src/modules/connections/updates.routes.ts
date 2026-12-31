/**
 * 업데이트할 연결을 모아 보고 한 번에 줄에 둔다(작은 개선 셋 스펙 2장). 보는 것도 고르는 것도 부르는 사람이 관리하는 연결뿐이다 — 자기
 * 연결, admin 이상은 모두. 판정은 하나씩 누르는 「업데이트」 와 같은 정책(authorizeConnectionManage)이다
 */
import {
  compareVersions,
  type ConnectionUpdate,
  Id,
  type RemoteUpdateSupport,
  type SetupStatus,
  updateBlockOf,
  UpdateKind,
  type UpdateRef,
  UpdatesBody,
  type UpdatesResponse,
  type UpdatesStarted,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeConnectionManage } from "../../auth/policies";
import { requireSession } from "../../auth/roles";
import { sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { users } from "../../db/schema";
import { apiError, HttpError } from "../../http/errors";
import { inSection } from "../../http/in-section";
import { parseBody, parseParams } from "../../http/validate";
import type { Logger } from "../../logger";
import type { BackgroundService } from "../runs/background";
import type { LatestRunnerVersion } from "../runners/latest";
import type { RunnerLiveApi } from "../runners/live";
import { listRunnerTokens } from "../runners/tokens";
import { connectionOwners, isOwner } from "./owner";
import { type RemoteUpdates, runnerSupport } from "./remote-updates";
import { type UpdateQueue, updateKey } from "./update-queue";

export type UpdateRouteContext = {
  auth: Auth;
  db: Db;
  workspaceId: string;
  logger: Logger;
  updateQueue: UpdateQueue;
  runners: RunnerLiveApi | null;
  status(): Promise<SetupStatus>;
  latestRunner: LatestRunnerVersion;
  remoteUpdates: RemoteUpdates;
  background: Pick<BackgroundService, "taskCount">;
  sentRuns(connectionId: string): Promise<number>;
  /** 최신 버전을 새로 알았다 — 웹이 다시 받게 */
  changed(): Promise<void>;
};

type Reason = Pick<ConnectionUpdate, "state" | "reason" | "reasonText">;
const bySupport = (support: RemoteUpdateSupport | undefined): Reason =>
  support === "on" ? { state: "ready" } : { state: "manual", reason: support ?? "unsupported" };

export function registerUpdateRoutes(fastify: FastifyInstance, ctx: UpdateRouteContext): void {
  const session = { preHandler: requireSession(ctx), config: { orgOnly: true } };

  /** 하나라도 없거나 관리할 수 없으면 던진다 — 아무것도 하기 전에 */
  const assertManageable = async (request: FastifyRequest, refs: readonly UpdateRef[]): Promise<void> => {
    const user = sessionUser(request);
    const owners = await connectionOwners(ctx.db, ctx.workspaceId);
    for (const { kind, id } of refs) {
      const map = kind === "runner" ? owners.runners : owners.gateways;
      if (!map.has(id)) throw apiError("NOT_FOUND", "connection not found");
      authorizeConnectionManage({
        role: user.role,
        ownsConnection: isOwner(map.get(id) ?? null, user.id),
      });
    }
  };

  fastify.get(
    "/api/v1/orgs/:orgSlug/updates",
    session,
    inSection(ctx.db, async (request): Promise<UpdatesResponse> => {
      const user = sessionUser(request);
      const owners = await connectionOwners(ctx.db, ctx.workspaceId);
      const manages = (owner: string | null): boolean => {
        try {
          authorizeConnectionManage({ role: user.role, ownsConnection: isOwner(owner, user.id) });
          return true;
        } catch {
          return false;
        }
      };
      const names = new Map(
        (
          await ctx.db
            .select({ id: users.id, name: users.displayName })
            .from(users)
            .where(eq(users.workspaceId, ctx.workspaceId))
        ).map((row) => [row.id, row.name]),
      );
      const ownerOf = (id: string | null) => {
        const name = id === null ? undefined : names.get(id);
        return id === null || name === undefined ? null : { id, name };
      };
      const queue = await ctx.updateQueue.views();
      // 레지스트리를 기다리지 않는다 — 낡았으면 뒤에서 묻고, 바뀌면 연결 변경으로 웹이 다시 받는다(GET /runners 와 같다)
      const peeked = ctx.latestRunner.peek();
      if (!peeked.fresh)
        void ctx.db.detached(async () => {
          if ((await ctx.latestRunner.get()) !== peeked.value) await ctx.db.section(ctx.changed);
        });
      const latest = peeked.value ?? null;
      const status = await ctx.status();
      const plugin = status.pluginRelease?.state === "available" ? status.pluginRelease.version : null;
      const items: ConnectionUpdate[] = [];
      const add = async (
        item: Omit<ConnectionUpdate, "queued" | "activeRuns" | "backgroundTasks">,
        backgroundTasks = 0,
      ) => {
        const key = updateKey(item);
        const queued = queue.get(key) ?? null;
        let { update } = item;
        // 실패한 뒤 손으로 올렸거나 늦게 성공했다 — 더는 할 것이 없다
        if (item.state === "current" && update?.state === "failed") {
          ctx.remoteUpdates.forget(key);
          update = null;
        }
        if (item.state === "current" && queued === null && update === null) return;
        items.push({ ...item, update, queued, activeRuns: await ctx.sentRuns(item.id), backgroundTasks });
      };

      for (const gateway of status.gateways) {
        const owner = owners.gateways.get(gateway.id) ?? null;
        if (!gateway.enabled || !gateway.approved || !manages(owner)) continue;
        const p = gateway.bridge.plugin;
        const npm = p?.npmUpdate === true;
        const behind =
          p !== null &&
          (npm
            ? plugin !== null && compareVersions(plugin, p.version) > 0
            : status.pluginFile.available && gateway.pluginMatches !== true);
        const blocked = npm && gateway.pluginNpm?.installable === false ? gateway.pluginNpm.reason : null;
        const block = updateBlockOf(gateway.bridge.install);
        const reason: Reason = !p
          ? { state: "offline" }
          : !behind
            ? { state: "current" }
            : block !== null
              ? { state: "manual", reason: block }
              : blocked !== null
                ? { state: "manual", reason: "blocked", reasonText: blocked }
                : bySupport(p.remoteUpdate);
        await add({
          kind: "gateway",
          id: gateway.id,
          name: gateway.name,
          owner: ownerOf(owner),
          version: p?.version ?? ctx.remoteUpdates.fromVersion(`gateway:${gateway.id}`),
          // npm 으로 올리지 못하는 옛 플러그인은 서버에 포함된 빌드로 올라간다. 직접 할 때의 명령은 npm 버전을 쓴다
          latest: p && !npm && reason.state === "ready" ? null : plugin,
          ...reason,
          commands: gateway.commands,
          update: gateway.update ?? null,
        });
      }
      for (const token of await listRunnerTokens(ctx.db, ctx.workspaceId, new Set())) {
        if (token.revokedAt !== null || !manages(token.ownerUserId)) continue;
        const live = ctx.runners?.runnerInfo(token.id) ?? null;
        const reason: Reason = !live
          ? { state: "offline" }
          : latest === null || !(compareVersions(latest, live.runnerVersion) > 0)
            ? { state: "current" }
            : bySupport(runnerSupport((c) => ctx.runners?.hasCapability(token.id, c) ?? false));
        await add(
          {
            kind: "runner",
            id: token.id,
            name: token.label,
            owner: ownerOf(token.ownerUserId),
            version: live?.runnerVersion ?? ctx.remoteUpdates.fromVersion(`runner:${token.id}`),
            latest,
            ...reason,
            update: ctx.remoteUpdates.runnerView(token.id, live),
          },
          ctx.background.taskCount(token.id),
        );
      }
      return { latest: { runner: latest, plugin }, items };
    }),
  );

  fastify.post(
    "/api/v1/orgs/:orgSlug/updates",
    session,
    inSection(ctx.db, async (request, reply): Promise<UpdatesStarted> => {
      const { items } = parseBody(UpdatesBody, request.body);
      await assertManageable(request, items);
      const userId = sessionUser(request).id;
      ctx.logger.info({ userId, items }, "remote updates requested");
      const errors = await ctx.updateQueue.request(items, userId);
      const refused = items.flatMap(({ kind, id }) => {
        const err = errors.get(updateKey({ kind, id }));
        if (err === undefined) return [];
        const message = err instanceof HttpError ? err.body.message : "업데이트를 시작하지 못했습니다";
        return [{ kind, id, message }];
      });
      return reply.status(202).send({ refused });
    }),
  );

  fastify.post(
    "/api/v1/orgs/:orgSlug/updates/resume",
    session,
    inSection(ctx.db, async (request, reply) => {
      const { items } = parseBody(UpdatesBody, request.body);
      await assertManageable(request, items);
      await ctx.updateQueue.resume(items);
      return reply.status(204).send();
    }),
  );

  fastify.delete(
    "/api/v1/orgs/:orgSlug/updates/:kind/:id",
    session,
    inSection(ctx.db, async (request, reply) => {
      const ref = parseParams(z.object({ kind: UpdateKind, id: Id }), request.params);
      await assertManageable(request, [ref]);
      if (!(await ctx.updateQueue.cancel(ref))) throw apiError("NOT_FOUND", "no queued update");
      return reply.status(204).send();
    }),
  );
}
