import { Id, type MemberRow, UpdateMemberRoleBody } from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeRead } from "../../auth/policies";
import { refuseScript, requirePolicy, requireRole, sessionUser } from "../../auth/roles";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { parseBody, parseParams } from "../../http/validate";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import type { OpsService } from "../ops/service";
import { broadcastPeople, listPeople } from "./people";
import {
  changeRole,
  deactivateMember,
  hideInactiveMembers,
  hideMember,
  listMembers,
  reactivateMember,
} from "./service";
import { inSection } from "../../http/in-section";
import { released } from "../../db/section";

export type MemberManageRouteContext = {
  auth: Auth;
  db: Db;
  bus: ServerBus;
  workspaceId: string;
  ops: Pick<OpsService, "record">;
  logger: Logger;
  /** 비활성화한 사람의 열린 wire 소켓을 끊는다 — app.ts 가 realtime/socket.ts disconnectUser 를 묶어 준다 */
  disconnectUser(userId: string): void;
  settleSeats(userId: string): Promise<void>;
};

const MemberParams = z.object({ userId: Id });

/** 멤버 관리(팀 스펙 「멤버 관리」 절)와 사람 목록. 초대·재설정·내 계정 경로는 members/routes.ts */
export function registerMemberManageRoutes(fastify: FastifyInstance, ctx: MemberManageRouteContext): void {
  const admin = { preHandler: requireRole(ctx, "admin") };
  const owner = { preHandler: requireRole(ctx, "owner") };
  // 로그인의 표는 조직으로 좁힌 질의로 읽을 수 없다
  const marked = async (members: MemberRow[]): Promise<MemberRow[]> => {
    const on = await released(() => ctx.auth.withSecondFactor(members.map((m) => m.id)));
    return members.map((m) => ({ ...m, secondFactor: on.has(m.id) }));
  };

  fastify.get(
    "/api/v1/orgs/:orgSlug/people",
    { preHandler: requirePolicy(ctx, authorizeRead) },
    inSection(ctx.db, async (request) => ({
      people: await listPeople(ctx.db, sessionUser(request).workspaceId),
    })),
  );

  fastify.get(
    "/api/v1/members",
    admin,
    inSection(ctx.db, async (request) => ({
      members: await marked(
        await listMembers(ctx.db, sessionUser(request).workspaceId, { visibleOnly: true }),
      ),
    })),
  );

  /** 목록에서 지우기(비활성 항목 숨김 스펙 4.3) — 다시 활성화할 수 있는 사람. 비활성 멤버만(활성이면 409). 작성자 표시는 그대로다 */
  fastify.post(
    "/api/v1/members/:userId/hide",
    admin,
    inSection(ctx.db, async (request) => {
      const { userId } = parseParams(MemberParams, request.params);
      const actor = sessionUser(request);
      await hideMember(ctx.db, actor.workspaceId, actor.id, userId);
      return { ok: true };
    }),
  );

  fastify.post(
    "/api/v1/members/hide-inactive",
    admin,
    inSection(ctx.db, async (request) => {
      const actor = sessionUser(request);
      return { hidden: await hideInactiveMembers(ctx.db, actor.workspaceId, actor.id) };
    }),
  );

  fastify.patch(
    "/api/v1/members/:userId",
    owner,
    inSection(ctx.db, async (request) => {
      const { userId } = parseParams(MemberParams, request.params);
      refuseScript(request);
      const { role } = parseBody(UpdateMemberRoleBody, request.body);
      const actor = sessionUser(request);
      const member = await changeRole(ctx, actor.workspaceId, actor.id, userId, role);
      await broadcastPeople(ctx.bus, ctx.db, actor.workspaceId);
      return { member: (await marked([member]))[0] };
    }),
  );

  /**
   * 비활성화·다시 활성화 — admin 이상이 부른다. admin 은 member 만, owner 는 owner 를 뺀 모두(service.ts assertCanManage).
   * 이미 그 상태여도 200 이고 그때도 people.changed 를 낸다(목록 전체라 같은 값이 다시 갈 뿐이다)
   */
  for (const [path, change] of [
    ["deactivate", deactivateMember],
    ["reactivate", reactivateMember],
  ] as const) {
    fastify.post(
      `/api/v1/members/:userId/${path}`,
      admin,
      inSection(ctx.db, async (request) => {
        const { userId } = parseParams(MemberParams, request.params);
        const actor = sessionUser(request);
        await change({ ...ctx, workspaceId: actor.workspaceId }, actor.id, userId);
        await broadcastPeople(ctx.bus, ctx.db, actor.workspaceId);
        const member = (await listMembers(ctx.db, actor.workspaceId)).find((m) => m.id === userId);
        if (!member) throw apiError("NOT_FOUND", "member not found");
        return { member: (await marked([member]))[0] };
      }),
    );
  }
}
