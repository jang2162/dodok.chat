import {
  AddChannelMemberBody,
  ChangeVisibilityBody,
  CreateChannelBody,
  Id,
  type TeamRole,
  UpdateChannelBody,
  UpdateChannelMemberBody,
} from "@dodok/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AdapterRegistry } from "../../adapters/registry";
import type { Auth } from "../../auth";
import {
  authorizeChannelAgentPatch,
  authorizeChannelArchive,
  authorizeChannelCreate,
  authorizeChannelMemberAdd,
  authorizeChannelMemberRemove,
  authorizeChannelPatch,
  authorizeChannelUnarchive,
  authorizeRead,
  authorizeSessionManagers,
} from "../../auth/policies";
import { requirePolicy } from "../../auth/roles";
import { requireSession, sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { parseBody, parseParams, parseQuery } from "../../http/validate";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { assertDmPatchBody, assertDmWritable, assertNotDm } from "../dms/service";
import type { Orchestrator } from "../runs/orchestrator";
import {
  addChannelMemberAndNotify,
  archiveChannelAndNotify,
  createChannelAndNotify,
  patchChannelAndNotify,
  removeChannelMemberAndNotify,
  unarchiveChannelAndNotify,
  updateChannelAgentAndNotify,
  notifyHidden,
} from "./actions";
import {
  assertChannelWritable,
  type ChannelRecord,
  hideArchivedChannels,
  hideChannel,
  listChannels,
  listMembers,
  loadReadableChannel,
  setSessionManager,
  toWireChannel,
} from "./service";
import { inSection } from "../../http/in-section";
import { isPrivateChannel } from "../../auth/channel-access";
import {
  abandonedChannels,
  assertMayRemove,
  changeVisibility,
  dropAbandoned,
  markedChannels,
  roleInChannel,
  visibilityInfo,
} from "./seats";

export type ChannelRouteContext = {
  auth: Auth;
  db: Db;
  bus: ServerBus;
  logger: Logger;
  workspaceId: string;
  /** 채널 프롬프트 동기화는 OpenClaw 어댑터로 */
  registry: Pick<AdapterRegistry, "forProvider">;
  /** 보관이 그 채널의 열린 런을 멈출 때 */
  orchestrator: Pick<Orchestrator, "activeRuns" | "abort">;
  /** 비공개 채널을 만들고 비공개로 바꾸는 길이 열렸는가 */
  privateChannels: boolean;
};

const ChannelParams = z.object({ id: Id });
const MemberParams = z.object({ id: Id, memberId: Id });
const ManagerParams = z.object({ id: Id, userId: Id });
/** 기본은 살아 있는 채널, archived=1 이면 보관한 채널(누구나 — 읽기는 막지 않는다) */
const ListQuery = z.object({ archived: z.literal("1").optional() });

export function registerChannelRoutes(fastify: FastifyInstance, ctx: ChannelRouteContext): void {
  const read = { preHandler: requirePolicy(ctx, authorizeRead) };
  /** 본문을 보는 정책은 파싱 뒤 핸들러가 부른다(authorizeBody) */
  const authed = { preHandler: requireSession(ctx) };
  /** 새 주소 — 조직 주소로만 연다 */
  const orgOnly = { ...authed, config: { orgOnly: true } };
  /** 필드별 역할 검사 — 파싱 뒤, 어떤 쓰기보다 먼저 부른다(403 이면 아무 필드도 안 바뀐다). 모르는 키도 세도록 원래 본문을 넘긴다 */
  const authorizeBody = (request: FastifyRequest, policy: (role: TeamRole, body: unknown) => void) =>
    policy(sessionUser(request).role, request.body);

  /**
   * 요청자 워크스페이스의 채널이고 요청자가 읽을 수 있어야 한다 — 아니면 404(남의 DM 도 없는 채널과 같다). 역할 정책보다 먼저 부른다:
   * 남의 DM 에 403 을 내면 있다는 것이 드러난다(auth/channel-access.ts). 그래서 역할을 보는 경로도 preHandler 는 세션만 보고
   * 정책은 핸들러가 이 다음에 부른다
   */
  const loadChannel = async (request: FastifyRequest, id: string): Promise<ChannelRecord> => {
    const user = sessionUser(request);
    return loadReadableChannel(ctx.db, id, user.workspaceId, user.id);
  };

  /** 쓰기 경로 — 접근 판정 다음, 보관한 채널이면 409 CHANNEL_ARCHIVED(계획 판정 PC1) */
  const loadWritable = async (request: FastifyRequest, id: string): Promise<ChannelRecord> => {
    await loadChannel(request, id);
    return assertChannelWritable(ctx.db, id, sessionUser(request).workspaceId);
  };

  /** DM 에 맞지 않는 관리 경로 — 접근 판정(남은 404) 다음, 역할 정책보다 먼저 VALIDATION(에이전트 DM 계획 판정 PD9) */
  const loadManageable = async (request: FastifyRequest, id: string): Promise<ChannelRecord> => {
    const channel = await loadChannel(request, id);
    assertNotDm(channel);
    return channel;
  };

  /** preHandler 정책을 접근 판정 뒤로 미룬 경로 — 역할만 보는 정책 */
  const authorizeRole = (request: FastifyRequest, policy: (role: TeamRole) => void) =>
    policy(sessionUser(request).role);

  /** 그 채널에서의 역할로 보는 정책 — 비공개 채널의 채널 관리자는 그 채널에서 관리자와 같다(seats.ts roleInChannel) */
  const authorizeRoleIn = async (
    request: FastifyRequest,
    channel: ChannelRecord,
    policy: (role: TeamRole | undefined) => void,
  ) => policy(await roleInChannel(ctx.db, channel, sessionUser(request)));
  const authorizeBodyIn = async (
    request: FastifyRequest,
    channel: ChannelRecord,
    policy: (role: TeamRole | undefined, body: unknown) => void,
  ) => policy(await roleInChannel(ctx.db, channel, sessionUser(request)), request.body);

  fastify.get(
    "/api/v1/orgs/:orgSlug/channels",
    read,
    inSection(ctx.db, async (request) => {
      const { archived } = parseQuery(ListQuery, request.query);
      return {
        channels: (
          await listChannels(ctx.db, sessionUser(request).workspaceId, {
            archived: archived === "1",
            reader: sessionUser(request).id,
          })
        ).map(toWireChannel),
      };
    }),
  );

  fastify.post(
    "/api/v1/orgs/:orgSlug/channels",
    authed,
    inSection(ctx.db, async (request, reply) => {
      const user = sessionUser(request);
      const body = parseBody(CreateChannelBody, request.body);
      authorizeBody(request, authorizeChannelCreate);
      const channel = await createChannelAndNotify(ctx, body, user.workspaceId, user.id);
      return reply.code(201).send({ channel: toWireChannel(channel) });
    }),
  );

  fastify.get(
    "/api/v1/orgs/:orgSlug/channels/:id",
    read,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      return { channel: toWireChannel(await loadChannel(request, id)) };
    }),
  );

  /**
   * DM 은 prompt(「이 DM 의 지시」)만, 주인이면 역할과 무관하게(접근 판정이 주인만 들인다 — 에이전트 DM 계획 판정 PD9). 읽기 전용 DM 이면
   * 409 DM_READ_ONLY. 일반 채널도 DM 도 아니면(direct 포함) 바꿀 것이 없다 — VALIDATION(사람 간 DM 스펙 4.3)
   */
  fastify.patch(
    "/api/v1/orgs/:orgSlug/channels/:id",
    authed,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      const channel = await loadWritable(request, id);
      if (channel.kind === "dm") assertDmPatchBody(request.body);
      else assertNotDm(channel);
      const patch = parseBody(UpdateChannelBody, request.body);
      if (channel.kind === "dm") await assertDmWritable(ctx.db, channel, sessionUser(request).role);
      else await authorizeBodyIn(request, channel, authorizeChannelPatch);
      return { channel: toWireChannel(await patchChannelAndNotify(ctx, id, patch)) };
    }),
  );

  fastify.get(
    "/api/v1/orgs/:orgSlug/channels/:id/members",
    read,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      await loadChannel(request, id);
      return { members: await listMembers(ctx.db, id) };
    }),
  );

  fastify.post(
    "/api/v1/orgs/:orgSlug/channels/:id/members",
    authed,
    inSection(ctx.db, async (request, reply) => {
      const { id } = parseParams(ChannelParams, request.params);
      const channel = await loadWritable(request, id);
      assertNotDm(channel);
      const body = parseBody(AddChannelMemberBody, request.body);
      await authorizeBodyIn(request, channel, authorizeChannelMemberAdd);
      const member = await addChannelMemberAndNotify(ctx, id, body);
      return reply.code(201).send({ member });
    }),
  );

  fastify.patch(
    "/api/v1/orgs/:orgSlug/channels/:id/members/:memberId",
    authed,
    inSection(ctx.db, async (request) => {
      const { id, memberId } = parseParams(MemberParams, request.params);
      const channel = await loadWritable(request, id);
      assertNotDm(channel);
      const patch = parseBody(UpdateChannelMemberBody, request.body);
      await authorizeBodyIn(request, channel, authorizeChannelAgentPatch);
      return { member: await updateChannelAgentAndNotify(ctx, id, memberId, patch) };
    }),
  );

  fastify.delete(
    "/api/v1/orgs/:orgSlug/channels/:id/members/:memberId",
    authed,
    inSection(ctx.db, async (request) => {
      const { id, memberId } = parseParams(MemberParams, request.params);
      const channel = await loadManageable(request, id);
      authorizeRole(request, authorizeChannelMemberRemove);
      const me = sessionUser(request).id;
      await assertMayRemove(ctx.db, channel, me, memberId);
      // 보관한 비공개 채널에서도 나갈 수 있다 — 남기면 그 사람의 목록에서 뺄 길이 없다
      if (!(isPrivateChannel(channel) && memberId === me)) await loadWritable(request, id);
      return { members: await removeChannelMemberAndNotify(ctx, id, memberId) };
    }),
  );

  /** 바꾸기 전에 보일 것(누가 계속 보나, 무엇이 드러나나)과 지금 바꿀 수 있는가 */
  fastify.get(
    "/api/v1/orgs/:orgSlug/channels/:id/visibility",
    orgOnly,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      const channel = await loadManageable(request, id);
      return visibilityInfo(ctx.db, channel, sessionUser(request), { available: ctx.privateChannels });
    }),
  );

  fastify.post(
    "/api/v1/orgs/:orgSlug/channels/:id/visibility",
    orgOnly,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      const channel = await loadManageable(request, id);
      const body = parseBody(ChangeVisibilityBody, request.body);
      const after = await changeVisibility(ctx, channel, sessionUser(request), body, {
        available: ctx.privateChannels,
      });
      return { channel: toWireChannel(after) };
    }),
  );

  /** 앞 버전에서 비공개 표시만 남은 채널 — 어느 쪽인지 고를 사람에게만 */
  fastify.get(
    "/api/v1/orgs/:orgSlug/channels/marked",
    orgOnly,
    inSection(ctx.db, async (request) =>
      markedChannels(ctx.db, sessionUser(request).workspaceId, sessionUser(request)),
    ),
  );

  /** 활성 참여자가 없는 비공개 채널(admin) — 이름 없이 */
  fastify.get(
    "/api/v1/orgs/:orgSlug/channels/abandoned",
    orgOnly,
    inSection(ctx.db, async (request) => {
      authorizeRole(request, authorizeChannelArchive);
      return abandonedChannels(ctx.db, sessionUser(request).workspaceId);
    }),
  );

  fastify.delete(
    "/api/v1/orgs/:orgSlug/channels/abandoned/:id",
    orgOnly,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      authorizeRole(request, authorizeChannelArchive);
      await dropAbandoned(ctx, sessionUser(request).workspaceId, id);
      return { ok: true };
    }),
  );

  /** 보관(admin) — 이미 보관했으면 200 그대로 */
  fastify.post(
    "/api/v1/orgs/:orgSlug/channels/:id/archive",
    authed,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      await authorizeRoleIn(request, await loadManageable(request, id), authorizeChannelArchive);
      return {
        channel: toWireChannel(await archiveChannelAndNotify(ctx, id, sessionUser(request).workspaceId)),
      };
    }),
  );

  /** 보관 해제(admin) — 살아 있으면 200 그대로 */
  fastify.post(
    "/api/v1/orgs/:orgSlug/channels/:id/unarchive",
    authed,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      await authorizeRoleIn(request, await loadManageable(request, id), authorizeChannelUnarchive);
      return {
        channel: toWireChannel(await unarchiveChannelAndNotify(ctx, id, sessionUser(request).workspaceId)),
      };
    }),
  );

  /**
   * 목록에서 지우기(비활성 항목 숨김 스펙 4.3) — 보관을 풀 수 있는 사람(admin). 보관한 채널만(살아 있으면 409). 지운 채널은 누구에게나
   * 없는 채널이 된다 — 링크·검색·파일함·보관 해제도 404
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/channels/:id/hide",
    authed,
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      const channel = await loadManageable(request, id);
      await authorizeRoleIn(request, channel, authorizeChannelUnarchive);
      await hideChannel(ctx.db, id, sessionUser(request).workspaceId);
      // 다른 사람의 화면에서도 빠지고 그 채널 룸의 구독이 끝난다(realtime/events.ts)
      await notifyHidden(ctx, [channel]);
      return { ok: true };
    }),
  );

  /** 보관한 채널 모두 지우기 — 그 순간 보관한 것 가운데 읽을 수 있는 채널만 */
  fastify.post(
    "/api/v1/orgs/:orgSlug/channels/hide-inactive",
    authed,
    inSection(ctx.db, async (request) => {
      authorizeRole(request, authorizeChannelUnarchive);
      const { workspaceId, id } = sessionUser(request);
      const hidden = await hideArchivedChannels(ctx.db, workspaceId, id);
      await notifyHidden(ctx, hidden);
      return { hidden: hidden.length };
    }),
  );

  /**
   * 세션 관리자 지정·해제(admin — 채널 세션 계획 판정 PS8). 지정은 채널에 없는 사람이면 참여시킨다, 해제는 역할만 member 로(채널에는
   * 남는다). 보관한 채널이면 409
   */
  for (const [method, on] of [
    ["put", true],
    ["delete", false],
  ] as const) {
    fastify[method](
      "/api/v1/orgs/:orgSlug/channels/:id/session-managers/:userId",
      authed,
      inSection(ctx.db, async (request) => {
        const { id, userId } = parseParams(ManagerParams, request.params);
        await authorizeRoleIn(request, await loadManageable(request, id), authorizeSessionManagers);
        await loadWritable(request, id);
        const member = await setSessionManager(ctx.db, id, userId, on);
        await ctx.bus.emit("channel.member.changed", {
          channelId: id,
          members: await listMembers(ctx.db, id),
        });
        return { member };
      }),
    );
  }
}
