import { Id, SessionLayout } from "@dodok/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { requireSession, sessionUser } from "../../auth/roles";
import type { Db } from "../../db/client";
import { parseBody, parseParams } from "../../http/validate";
import type { ServerBus } from "../../realtime/bus";
import { loadReadableChannel } from "../channels/service";
import { getSessionLayout, saveSessionLayout } from "./store";
import { inSection } from "../../http/in-section";

export type SessionLayoutRouteContext = { auth: Auth; db: Db; bus: ServerBus; workspaceId: string };

const ChannelParams = z.object({ id: Id });

/** 세션 고정과 그룹(세션 그룹 스펙 G2) — 그 채널을 읽을 수 있는 누구나, 자기 배치만. 보관한 채널에서도 된다. 남의 배치를 읽는 길은 없다 */
export function registerSessionLayoutRoutes(fastify: FastifyInstance, ctx: SessionLayoutRouteContext): void {
  fastify.get(
    "/api/v1/orgs/:orgSlug/channels/:id/session-layout",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      const me = sessionUser(request);
      await loadReadableChannel(ctx.db, id, me.workspaceId, me.id);
      return getSessionLayout(ctx.db, me.id, id);
    }),
  );

  fastify.put(
    "/api/v1/orgs/:orgSlug/channels/:id/session-layout",
    { preHandler: requireSession(ctx) },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ChannelParams, request.params);
      const body = parseBody(SessionLayout, request.body);
      const me = sessionUser(request);
      await loadReadableChannel(ctx.db, id, me.workspaceId, me.id);
      const layout = await saveSessionLayout(ctx.db, me.id, id, body);
      // 본인의 다른 탭·기기(보낸 탭도 받는다 — 걷은 배치로 맞춘다)
      await ctx.bus.emit("me.sessionLayout", { userId: me.id, channelId: id, layout });
      return layout;
    }),
  );
}
