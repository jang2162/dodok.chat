import {
  type ApiError,
  ApprovalResolve,
  type ChannelWork,
  type Conversation,
  ConversationRead,
  ChannelSubscribe,
  ComponentInteract,
  SurfaceAction,
  Id,
  type Message,
  MessageSend,
  type PresenceEntry,
  PresenceUpdate,
  ReactionSet,
  type Result,
  RunAbort,
  RunEventsReplay,
  TaskStop,
  Typing,
  WIRE_CLIENT_FEATURES,
  WIRE_PROTOCOL,
  DEFAULT_ORG_SLUG,
} from "@dodok/shared";
import { orgRooms, sessionRoom } from "./rooms";
import { z } from "zod";
import { fromIncoming } from "@sillplate/auth";
import type { IncomingMessage } from "node:http";
import type { Auth } from "../auth";
import { isProblem } from "../auth/problem";
import { roleOf } from "../auth/roles";
import type { Db } from "../db/client";
import { apiError, HttpError } from "../http/errors";
import { isAllowedOrigin } from "../http/origins";
import { parsePayload } from "../http/validate";
import type { Logger } from "../logger";
import { approvalJudge } from "../modules/approvals/deciders";
import { getApproval } from "../modules/approvals/store";
import { canReadChannel } from "../auth/channel-access";
import type { AdapterRegistry } from "../adapters/registry";
import { syncPromptToGateway } from "../modules/channels/prompt-sync";
import {
  assertChannelWritable,
  channelGatewayIds,
  getChannel,
  loadReadableChannel,
} from "../modules/channels/service";
import {
  assertInvitableAgent,
  assertInviteSeat,
  INVITED_VERB,
  inviteNoticeBody,
} from "../modules/conversations/invite-policy";
import { insertInvite } from "../modules/conversations/invited-agents";
import { emitInvited } from "../modules/conversations/invited-agents.routes";
import { assertDmWritable } from "../modules/dms/service";
import { assertSettingsWritable, upsertSettings } from "../modules/conversations/agent-settings";
import { resolveSendConversation } from "../modules/conversations/service";
import type { RunnerLiveApi } from "../modules/runners/live";
import { getConversation } from "../modules/conversations/store";
import { ipPrefix } from "../modules/ops/ip";
import { LIMITS, type Limits } from "../modules/ops/limits";
import { monotonicNow, TokenBucket } from "../modules/ops/ratelimit";
import type { OpsService } from "../modules/ops/service";
import type { Presence } from "../modules/push/presence";
import { setReaction } from "../modules/reactions/service";
import { channelLastSeq } from "../modules/messages/seq";
import { markRead } from "../modules/reads/store";
import {
  findUserMessage,
  listMessages,
  MESSAGE_PAGE_MAX,
  sendUserMessage,
  storeSystemMessage,
  threadRootsOf,
} from "../modules/messages/service";
import type { ServerBus } from "./bus";
import type { RunsFacade, WireServer, WireSocket } from "./types";

export type WireContext = {
  auth: Auth;
  db: Db;
  bus: ServerBus;
  logger: Logger;
  workspaceId: string;
  /** 새로 저장한 사람 메시지를 라우터로 넘긴다 — ack 뒤에 부르고 예외는 로그만 남긴다 */
  route: (message: Message) => Promise<void>;
  /** 없으면 런 핸들러는 ADAPTER_UNAVAILABLE */
  runs: RunsFacade | null;
  /** 새 세션 첫 글의 agentSettings 를 러너 상한과 대조한다(세션 설정 스펙 5.3). 없으면 대조를 건너뛴다 */
  runners?: Pick<RunnerLiveApi, "runnerInfo" | "hasCapability" | "settingsReport"> | null;
  /** 새 세션 첫 글의 초대로 새 Gateway 가 그 채널에 들어오면 채널 프롬프트를 한 번(세션 에이전트 초대 I20). 없으면 건너뛴다 */
  registry?: Pick<AdapterRegistry, "forProvider">;
  /** 쿠키 인증을 받을 출처(PUBLIC_URL). 핸드셰이크 Origin 이 같을 때만 쿠키를 읽는다 */
  appOrigin: string;
  /** 푸시 거르기(스펙 5.3) — 소켓별 「보이는가·보는 채널」. 없으면 presence.update 를 버린다 */
  presence?: Pick<Presence, "set" | "drop">;
  /** 접속 점 전체(프로필 스펙 3.3) — 연결 직후 그 소켓에 presence.snapshot 으로 보낸다. 없으면 보내지 않는다 */
  presenceSnapshot?: () => Promise<PresenceEntry[]>;
  /** 그 사람이 읽을 수 있는 채널에서 도는 일 — 연결 직후 그 소켓에 channel.work.snapshot 으로 보낸다. 없으면 보내지 않는다 */
  workSnapshot?: (userId: string) => Promise<ChannelWork[]>;
  /** wire 레이트리밋(운영 보강 스펙 4.2). 없으면 LIMITS */
  limits?: Pick<Limits, "wire" | "socketsPerUser">;
  /** 버킷의 시계(ms) — 테스트 주입. 기본 단조 시계(monotonicNow) */
  now?: () => number;
  /** 레이트리밋에 걸리면 ratelimit 사건을 남긴다 */
  ops?: Pick<OpsService, "record">;
  /** 사건 detail.ipPrefix 의 주소. 기본 handshake.address — 프록시 뒤면 app.ts 가 TRUST_PROXY 를 따르는 함수를 준다 */
  clientAddress?: (handshake: {
    address: string;
    headers: Record<string, string | string[] | undefined>;
  }) => string;
};

/** wire 이벤트 → 소켓 버킷(스펙 4.2 표, run.events.replay 만 자기 버킷 — limits.ts). 여기 없는 이벤트(구독·구독 해제)는 상한이 없다 */
export const WIRE_BUCKET = {
  "message.send": "heavy",
  "component.interact": "heavy",
  "surface.action": "heavy",
  "run.abort": "heavy",
  "task.stop": "heavy",
  "run.events.replay": "replay",
  "approval.resolve": "approval",
  typing: "chatter",
  "presence.update": "chatter",
  "conversation.read": "chatter",
  "reaction.set": "chatter",
} as const satisfies Record<string, keyof Limits["wire"]>;

const RATE_LIMITED: Result<never> = {
  ok: false,
  error: { code: "RATE_LIMITED", message: "too many requests" },
};

const ChannelUnsubscribe = z.object({ channelId: Id });

/**
 * 그 사용자의 열린 wire 소켓을 서버가 끊는다(비활성화·재설정 수락). 클라이언트는 「io server disconnect」를 받는다. 세션 행을 지우거나
 * membership 을 비활성으로 쓴 뒤에 부른다 — 핸드셰이크를 지나던 소켓은 connection 에서 membership·세션을 다시 본다
 */
export function disconnectUser(io: WireServer, workspaceId: string, userId: string): void {
  io.in(orgRooms(workspaceId).user(userId)).disconnectSockets(true);
}

/** 그 세션들의 열린 wire 소켓만 끊는다(me/password — 이 세션을 뺀 본인 세션, 팀 스펙 3.5). 세션 행을 지운 뒤에 부른다 */
export function disconnectSessions(io: WireServer, sessionIds: readonly string[]): void {
  if (sessionIds.length === 0) return;
  io.in(sessionIds.map(sessionRoom)).disconnectSockets(true);
}

/** 악수가 확인한 사람. 세션을 늘리지도 옛 쿠키를 바꾸지도 않는다 — 악수의 응답에는 쿠키를 실을 수 없다 */
type Admitted = { userId: string; sessionId: string; via: "login" | "old" | "script" };

/**
 * 토큰이 오면 토큰(스크립트), 없으면 쿠키(브라우저). 쿠키는 이 앱의 화면이 연 연결에만 통한다 — 브라우저는 악수에 `Origin` 을 꼭 싣고, 그것이
 * 포트까지 같아야 한다. 로그인 패키지는 호스트만 견주는데, 쿠키는 같은 호스트의 다른 포트에도 실려 간다
 */
async function admit(
  { auth, appOrigin }: Pick<WireContext, "auth" | "appOrigin">,
  handshake: IncomingMessage,
  token: unknown,
): Promise<Admitted | null> {
  if (typeof token === "string") {
    const script = await auth.old.byBearer(token);
    return script && { userId: script.userId, sessionId: script.id, via: "script" };
  }
  const { origin } = handshake.headers;
  if (origin !== undefined && !isAllowedOrigin({ PUBLIC_URL: appOrigin }, origin)) return null;
  const request = fromIncoming(handshake);
  try {
    const person = await auth.peekSession(request);
    if (!person) return null;
    if (person.session) return { userId: person.user.id, sessionId: person.session.id, via: "login" };
    const old = await auth.old.byCookie(request);
    return old && { userId: old.userId, sessionId: old.id, via: "old" };
  } catch (err) {
    if (isProblem(err)) return null;
    throw err;
  }
}

/** 그 가운데 지금은 통하지 않는 것. 로그인 세션은 질의 하나로 묻는다 */
async function gone(
  ctx: Pick<WireContext, "auth" | "appOrigin">,
  sockets: readonly WireSocket[],
): Promise<WireSocket[]> {
  const live = await ctx.auth.liveSessions(
    sockets.flatMap(({ data }) => (data.via === "login" ? [data.sessionId] : [])),
  );
  const checked = await Promise.all(
    sockets.map(async (socket) => {
      const { via, sessionId } = socket.data;
      if (via === "login") return live.has(sessionId) ? [] : [socket];
      const { token } = (socket.handshake.auth ?? {}) as { token?: unknown };
      return (await admit(ctx, socket.request, via === "script" ? token : undefined)) ? [] : [socket];
    }),
  );
  return checked.flat();
}

/**
 * 끝난 세션의 소켓을 끊는다 — 소켓은 핸드셰이크·connection 에서만 세션을 보므로, REST 없이 wire 만 쓰는 탭은 이것이 없으면 만료 뒤에도
 * 산다. 명령(`admin sign-in-policy`)처럼 다른 프로세스가 끊은 것도 여기서 드러난다. 만료된 줄도 이때 지운다.
 * 앱이 SESSION_SWEEP_INTERVAL_MS 마다 부른다. 끊은 수를 돌려준다
 */
export async function sweepSessions(
  io: WireServer,
  ctx: Pick<WireContext, "auth" | "appOrigin">,
): Promise<number> {
  for (const table of ["public.session", "core.session"])
    await ctx.auth.old.pool.query(`DELETE FROM ${table} WHERE expires_at <= now()`);
  const ended = await gone(ctx, [...io.sockets.sockets.values()]);
  for (const socket of ended) socket.disconnect(true);
  return ended.length;
}

/** 기본 네임스페이스에 인증 미들웨어와 클라이언트 → 서버 핸들러를 붙인다(계약 스펙 7장). 팬아웃은 events.ts. */
export function attachWire(io: WireServer, ctx: WireContext): void {
  const rooms = orgRooms(ctx.workspaceId);
  const limits = ctx.limits ?? LIMITS;
  const now = ctx.now ?? monotonicNow;
  const addressOf = (handshake: Parameters<NonNullable<WireContext["clientAddress"]>>[0]): string => {
    if (!ctx.clientAddress) return handshake.address;
    try {
      return ctx.clientAddress(handshake);
    } catch {
      return handshake.address;
    }
  };
  // key 는 이벤트 이름만 — 채널 id 같은 값을 넣으면 줄이 폭증한다. 폭주는 OpsService 가 묶는다
  const recordLimited = (event: string, handshake: Parameters<typeof addressOf>[0]): void => {
    void ctx.ops?.record({
      kind: "ratelimit",
      key: `wire:${event}`,
      severity: "info",
      detail: { ipPrefix: ipPrefix(addressOf(handshake)) },
    });
  };

  io.use(async (socket, next) => {
    const { token, protocol, features, org } = (socket.handshake.auth ?? {}) as Record<
      "token" | "protocol" | "features" | "org",
      unknown
    >;
    // 프로토콜 → 토큰 순서. 토큰 값은 로그에 싣지 않는다
    if (protocol !== WIRE_PROTOCOL) {
      return next(connectError("PROTOCOL_MISMATCH", `wire protocol ${String(protocol)} != ${WIRE_PROTOCOL}`));
    }
    const user = await admit(ctx, socket.request, token).catch((err: unknown) => {
      ctx.logger.error({ err }, "wire session check failed");
      return null;
    });
    if (!user) return next(connectError("UNAUTHORIZED", "invalid session"));
    // membership 이 없거나 비활성인 세션은 REST 처럼 401 이다(roleOf)
    if (!(await ctx.db.section(() => roleOf(ctx.db, ctx.workspaceId, user.userId))))
      return next(connectError("UNAUTHORIZED", "not a member"));
    // 옛 웹과 wire-cli 는 조직을 싣지 않는다 — 기본 조직이다
    if (org !== undefined && org !== DEFAULT_ORG_SLUG) return next(connectError("NOT_FOUND", "no such org"));
    // 방에는 connection 에서 들어간다 — 동시에 도착한 핸드셰이크는 서로를 못 봐 상한을 조금 넘길 수 있다(느슨한 상한)
    const open = await io.in(rooms.user(user.userId)).fetchSockets();
    if (open.length >= limits.socketsPerUser) {
      recordLimited("connect", socket.handshake);
      return next(connectError("RATE_LIMITED", "too many connections"));
    }
    socket.data.userId = user.userId;
    socket.data.sessionId = user.sessionId;
    socket.data.via = user.via;
    // 모르는 값은 버린다 — 새 웹이 이 서버가 모르는 기능을 알려도 붙는다
    socket.data.features = new Set(
      WIRE_CLIENT_FEATURES.filter((f) => Array.isArray(features) && features.includes(f)),
    );
    next();
  });

  io.on("connection", (socket) => {
    const { userId, sessionId } = socket.data;
    // 미들웨어의 membership·세션 확인과 여기 사이에 다른 일이 돈다 — 그 사이 비활성화됐거나 세션이 지워졌으면(재설정·비밀번호 변경)
    // disconnectUser·disconnectSessions 가 아직 방에 없는 이 소켓을 못 본다. 그래서 방에 먼저 들고 다시 확인한다: 지우기가 확인보다
    // 먼저면 확인이 거르고, 나중이면 끊는 쪽이 방에서 찾는다(끊는 쪽은 쓴 뒤에 끊는다)
    const admission = ctx.db.section(async () => {
      try {
        void socket.join([rooms.user(userId), sessionRoom(sessionId)]);
        if (!(await roleOf(ctx.db, ctx.workspaceId, userId)) || (await gone(ctx, [socket])).length > 0) {
          socket.disconnect(true);
          return false;
        }
        // 서버는 워크스페이스 하나만 섬긴다 — 접속한 소켓은 모두 그 워크스페이스 소속이다
        void socket.join(rooms.everyone);
        // 재접속 포함 — 웹은 통째로 바꾼다. 끊긴 동안 놓친 presence.changed 를 이것으로 맞춘다
        if (ctx.presenceSnapshot) socket.emit("presence.snapshot", { entries: await ctx.presenceSnapshot() });
        if (ctx.workSnapshot)
          socket.emit("channel.work.snapshot", { channels: await ctx.workSnapshot(userId) });
        return true;
      } catch (err) {
        ctx.logger.error({ err }, "wire admission failed");
        socket.disconnect(true);
        return false;
      }
    });
    /** 처리기는 곧바로 붙이고(먼저 온 이벤트를 잃지 않게) 들어온 것이 확인된 뒤에 부른다. 확인에서 떨어진 소켓의 이벤트는 버린다 */
    const on = (
      event: keyof typeof WIRE_BUCKET | "channel.subscribe" | "channel.unsubscribe",
      handler: (raw: unknown, ack: unknown) => void | Promise<void>,
    ) =>
      socket.on(event, async (raw: unknown, ack?: unknown) => {
        if (await admission) await handler(raw, ack);
      });

    const buckets: Record<keyof Limits["wire"], TokenBucket> = {
      heavy: new TokenBucket({ ...limits.wire.heavy, now }),
      replay: new TokenBucket({ ...limits.wire.replay, now }),
      approval: new TokenBucket({ ...limits.wire.approval, now }),
      chatter: new TokenBucket({ ...limits.wire.chatter, now }),
    };
    /** 핸들러 맨 앞에서 부른다 — true 면 그 이벤트를 처리하지 않는다(ack 있는 이벤트는 RATE_LIMITED 로 답한다) */
    const limited = (event: keyof typeof WIRE_BUCKET): boolean => {
      if (buckets[WIRE_BUCKET[event]].take()) return false;
      recordLimited(event, socket.handshake);
      return true;
    };

    const runs = (): RunsFacade => {
      if (!ctx.runs) throw apiError("ADAPTER_UNAVAILABLE", "runs are not available");
      return ctx.runs;
    };

    on("channel.subscribe", async (raw: unknown, ack: unknown) => {
      const res = await ctx.db.section(() =>
        settle(ctx.logger, "channel.subscribe", async () => {
          const { channelId, lastSeq } = parsePayload(ChannelSubscribe, raw);
          // workspaceId 를 꼭 넘긴다 — 빠뜨리면 다른 워크스페이스 채널도 구독된다. 남의 DM 은 룸에 들이지 않는다 — 채널 룸 팬아웃
          // (메시지·런·세션)은 이 판정 하나가 지킨다(auth/channel-access.ts)
          const channel = await loadReadableChannel(ctx.db, channelId, ctx.workspaceId, userId);
          // 룸에 먼저 들어간 뒤 읽는다 — 그 사이 메시지는 페이지와 이벤트에 겹칠 수는 있어도 빠지지 않는다
          await socket.join(rooms.channel(channel.id));
          // 처음 구독은 이벤트만 — 세션의 첫 페이지는 대화 REST 로 받는다(채널 세션 계획 판정 PS5). lastSeq 재동기화는 끊긴 사이의
          // 채널 전체(모든 세션·스레드 답글) — 웹이 conversationId·threadRootId 로 캐시를 나눈다
          const page =
            lastSeq === undefined
              ? { messages: [], hasMore: false }
              : await listMessages(ctx.db, channel.id, {
                  afterSeq: lastSeq,
                  limit: MESSAGE_PAGE_MAX,
                  scope: "all",
                });
          return {
            messages: page.messages,
            hasMore: page.hasMore,
            latestSeq: await channelLastSeq(ctx.db, channel.id),
            activeRuns: (await ctx.runs?.activeRuns(channel.id)) ?? [],
            pendingApprovals: (await ctx.runs?.pendingApprovals(channel.id)) ?? [],
            tasks: ctx.runs?.backgroundTasks(channel.id) ?? [],
            // 끊긴 사이 옛 루트에 붙은 답글이면 그 루트의 새 요약 — 루트 message.updated 를 못 받았다
            ...(lastSeq === undefined
              ? {}
              : { threadRoots: await threadRootsOf(ctx.db, channel.id, page.messages) }),
          };
        }),
      );
      reply(ack, res);
    });

    on("channel.unsubscribe", async (raw: unknown, ack: unknown) => {
      const res = await settle(ctx.logger, "channel.unsubscribe", async () => {
        const { channelId } = parsePayload(ChannelUnsubscribe, raw);
        await socket.leave(rooms.channel(channelId));
        return null;
      });
      reply(ack, res);
    });

    on("message.send", async (raw: unknown, ack: unknown) => {
      // 저장·라우팅 전에 막는다 — 같은 clientMsgId 로 다시 보내면 그때 한 번 저장된다
      if (limited("message.send")) return reply(ack, RATE_LIMITED);
      // 저장·읽음이 한 구역이고 라우팅이 바로 잇는다 — 라우터가 이 글을 보기 전에 뒤의 글이 끼지 않는다
      await ctx.db.section(async () => {
        const res = await settle(ctx.logger, "message.send", async () => sendMessage(ctx, userId, raw));
        reply(
          ack,
          res.ok
            ? {
                ok: true,
                data: {
                  message: res.data.message,
                  ...(res.data.conversation ? { conversation: res.data.conversation } : {}),
                },
              }
            : res,
        );
        // 멱등 재전송은 다시 라우팅하지 않는다(에이전트 런이 두 번 뜬다)
        if (!res.ok || !res.data.created) return;
        // 최상위를 보내면 작성자 읽음이 그 세션에서 그 seq 까지 오른다 — 스레드 답글은 세션 끝을 보지 않고도 쓸 수 있어 올리지 않는다
        if (res.data.message.threadRootId === undefined) {
          try {
            const { channelId, conversationId, seq } = res.data.message;
            const lastReadSeq = await markRead(
              ctx.db,
              ctx.workspaceId,
              userId,
              conversationId,
              seq,
              new Date(),
            );
            await ctx.bus.emit("conversation.read", { userId, conversationId, channelId, lastReadSeq });
          } catch (err) {
            ctx.logger.warn({ err, messageId: res.data.message.id }, "author read mark failed");
          }
        }
        const { message } = res.data;
        // 라우팅은 바로 이어 돈다. 여기서 기다리지 않는다 — 라우팅이 바깥 일에 걸려도 다른 사람의 글이 막히지 않게
        void ctx.db.follow(async () => {
          try {
            await ctx.route(message);
          } catch (err) {
            ctx.logger.error({ err, messageId: message.id }, "route failed");
          }
        });
      });
    });

    // 보관한 채널·닫힌 세션도 받는다 — 읽기는 막지 않으므로 assertChannelWritable·assertConversationWritable 을 쓰지 않는다
    on("conversation.read", async (raw: unknown, ack: unknown) => {
      if (limited("conversation.read")) return reply(ack, RATE_LIMITED);
      const res = await ctx.db.section(() =>
        settle(ctx.logger, "conversation.read", async () => {
          const { conversationId, seq } = parsePayload(ConversationRead, raw);
          const lastReadSeq = await markRead(
            ctx.db,
            ctx.workspaceId,
            userId,
            conversationId,
            seq,
            new Date(),
          );
          const channelId = (await getConversation(ctx.db, conversationId, ctx.workspaceId))?.channelId;
          if (channelId)
            await ctx.bus.emit("conversation.read", { userId, conversationId, channelId, lastReadSeq });
          return { lastReadSeq };
        }),
      );
      reply(ack, res);
    });

    // 보관한 채널·시스템 메시지·다른 워크스페이스 거절은 서비스가 한다(리액션 스펙 「오류 처리」 절). 상태가 바뀌었을 때만 message.updated
    on("reaction.set", async (raw: unknown, ack: unknown) => {
      if (limited("reaction.set")) return reply(ack, RATE_LIMITED);
      const res = await ctx.db.section(() =>
        settle(ctx.logger, "reaction.set", async () => {
          await setReaction(
            ctx.db,
            ctx.bus,
            ctx.workspaceId,
            userId,
            parsePayload(ReactionSet, raw),
            new Date(),
          );
          return null;
        }),
      );
      reply(ack, res);
    });

    on("typing", (raw: unknown) => {
      if (limited("typing")) return;
      const parsed = Typing.safeParse(raw);
      if (!parsed.success) return;
      const room = rooms.channel(parsed.data.channelId);
      // 구독(워크스페이스 확인을 거친 룸 참가)한 채널로만 중계한다
      if (!socket.rooms.has(room)) return;
      // 대화가 이 채널 것인지는 보지 않는다 — 같은 채널 룸 안의 표시일 뿐이고, 틀린 값은 아무 세션에도 보이지 않는다
      const { channelId, conversationId } = parsed.data;
      socket.to(room).emit("typing", { channelId, conversationId, actorType: "user", actorId: userId });
    });

    // 채널 id 가 이 워크스페이스 채널인지는 보지 않는다 — 거르기에만 쓰여 틀린 값은 「안 보고 있음」이 될 뿐이다
    on("presence.update", (raw: unknown) => {
      if (limited("presence.update")) return;
      const parsed = PresenceUpdate.safeParse(raw);
      if (parsed.success) ctx.presence?.set(socket.id, userId, parsed.data);
    });
    socket.on("disconnect", () => ctx.presence?.drop(socket.id));

    on("run.abort", async (raw: unknown, ack: unknown) => {
      if (limited("run.abort")) return reply(ack, RATE_LIMITED);
      const res = await settle(ctx.logger, "run.abort", async () => {
        const { runId } = parsePayload(RunAbort, raw);
        await runs().abort(runId, userId);
        return null;
      });
      reply(ack, res);
    });

    // 백그라운드 작업 끄기 — 권한은 그 런의 중지와 같다(스펙 9장). 끈 결과는 러너의 tasks.update 로 tasks.updated 가 된다
    on("task.stop", async (raw: unknown, ack: unknown) => {
      if (limited("task.stop")) return reply(ack, RATE_LIMITED);
      const res = await settle(ctx.logger, "task.stop", async () => {
        const { runId, taskId } = parsePayload(TaskStop, raw);
        await runs().stopTask(runId, taskId, userId);
        return null;
      });
      reply(ack, res);
    });

    on("run.events.replay", async (raw: unknown, ack: unknown) => {
      if (limited("run.events.replay")) return reply(ack, RATE_LIMITED);
      const res = await ctx.db.section(() =>
        settle(ctx.logger, "run.events.replay", () => {
          const { runId, afterSeq } = parsePayload(RunEventsReplay, raw);
          return runs().replay(runId, afterSeq, userId, socket.data.features.has("subagentAttribution"));
        }),
      );
      reply(ack, res);
    });

    on("component.interact", async (raw: unknown, ack: unknown) => {
      if (limited("component.interact")) return reply(ack, RATE_LIMITED);
      const res = await settle(ctx.logger, "component.interact", () => {
        const input = parsePayload(ComponentInteract, raw);
        return runs().interact({ ...input, userId });
      });
      reply(ack, res);
    });

    on("surface.action", async (raw: unknown, ack: unknown) => {
      if (limited("surface.action")) return reply(ack, RATE_LIMITED);
      const res = await settle(ctx.logger, "surface.action", () => {
        const input = parsePayload(SurfaceAction, raw);
        return runs().pressSurface({ ...input, userId });
      });
      reply(ack, res);
    });

    on("approval.resolve", async (raw: unknown, ack: unknown) => {
      if (limited("approval.resolve")) return reply(ack, RATE_LIMITED);
      const res = await settle(ctx.logger, "approval.resolve", async () => {
        const { approvalId, decision } = parsePayload(ApprovalResolve, raw);
        await ctx.db.section(async () => {
          // 없는 승인과 남의 DM 의 승인은 역할 판정(403)보다 먼저 같은 404(승인 서비스와 같은 문구) — member 가 403·404 로 둘을 가르지
          // 못하게(auth/channel-access.ts). 다른 워크스페이스의 승인은 승인 서비스가 지금처럼 거절한다
          const approval = await getApproval(ctx.db, approvalId);
          const approvalChannel = approval && (await getChannel(ctx.db, approval.channelId, ctx.workspaceId));
          if (!approval || (approvalChannel && !(await canReadChannel(ctx.db, { userId }, approvalChannel))))
            throw apiError("NOT_FOUND", "approval not found");
          // wire 에서 역할을 보는 이벤트는 이것 하나다(팀 스펙 「역할과 권한」). 역할은 이벤트마다 다시 읽는다. 다른 워크스페이스의 승인은
          // 승인 서비스가 거절한다. 확인 카드는 이미 끝났거나 만료된 것을 먼저 알리도록 요청한 사람인지를 승인 서비스가 본다
          const role = await roleOf(ctx.db, ctx.workspaceId, userId);
          const later = approval.kind === "dodok_control" && approvalChannel?.kind !== "direct";
          const refusal =
            role === undefined
              ? "워크스페이스 멤버가 아닙니다"
              : later || approvalChannel === undefined
                ? null
                : (await approvalJudge(ctx.db, approval, approvalChannel))({ id: userId, role });
          if (refusal !== null) throw apiError("FORBIDDEN", refusal);
        });
        await runs().resolveApproval({ approvalId, decision, userId });
        return null;
      });
      reply(ack, res);
    });
  });
}

/**
 * 사람 보내기 — 재전송(같은 clientMsgId)은 대화를 고르기 전에 그 메시지로 답한다(채널 세션 계획 판정 PS9 — 새 세션 첫 메시지의 재전송이
 * 세션을 또 만들지 않는다). newConversation 보내기는 서버가 만든 그 메시지의 세션을 ack 에 함께 싣는다 — 재전송이면 처음 만든 세션이라
 * ack 를 잃은 탭도 같은 세션으로 옮겨 간다
 */
async function sendMessage(
  ctx: WireContext,
  userId: string,
  raw: unknown,
): Promise<{ message: Message; created: boolean; conversation?: Conversation }> {
  const input = parsePayload(MessageSend, raw);
  // 남의 DM 은 재전송 갈래·보관 검사보다 먼저 없는 채널과 같은 404(auth/channel-access.ts)
  await loadReadableChannel(ctx.db, input.channelId, ctx.workspaceId, userId);
  const existing = await findUserMessage(ctx.db, userId, input.clientMsgId);
  // 보관 전에 이미 저장된 메시지의 재전송(ack 를 잃은 탭)은 그 메시지로 답한다 — 새로 쓰는 것만 막는다(계획 판정 PC1)
  if (existing) {
    const conversation =
      input.newConversation === undefined
        ? undefined
        : await getConversation(ctx.db, existing.conversationId);
    return { message: existing, created: false, ...(conversation ? { conversation } : {}) };
  }
  const channel = await assertChannelWritable(ctx.db, input.channelId, ctx.workspaceId);
  const role = await roleOf(ctx.db, ctx.workspaceId, userId);
  // 읽기 전용 DM(에이전트 보관·꺼짐·허용 철회)이면 409 DM_READ_ONLY — 주인은 보낸 사람 자신이다(접근 판정이 주인만 들인다)
  await assertDmWritable(ctx.db, channel, role);
  const now = new Date();
  const gatewaysBefore = await channelGatewayIds(ctx.db, input.channelId);
  // 첨부는 서비스가 같은 트랜잭션에서 검사하고 묶는다(스펙 4.4) — 버리고 저장하면 「본문 없음 + 첨부」가 빈 메시지로 남는다
  const sent = await sendUserMessage(ctx.db, ctx.bus, {
    conversationId: async (tx) => {
      const picked = await resolveSendConversation(
        tx,
        {
          channelId: input.channelId,
          userId,
          role,
          bodyMd: input.bodyMd,
          conversationId: input.conversationId,
          newConversation: input.newConversation,
          threadRootId: input.threadRootId,
        },
        now,
      );
      // 새 세션 창에서 바꾼 러너 에이전트 설정(S11) — 대화와 같은 트랜잭션에서 저장한다. 하나라도 권한·상한을 어기면 던져 글·대화·
      // 설정이 함께 없던 일이 된다(Review Focus 1). 재전송은 이 함수를 부르지 않으므로 첫 전송의 값이 남는다(Review Focus 2)
      // 새 세션 창에서 고른 초대(세션 에이전트 초대 I20) — 설정보다 먼저 넣어 초대한 러너 에이전트의 설정도 받는다. 하나라도 어기면 던져
      // 글·대화·초대가 함께 없던 일이 된다. 알림은 첫 글보다 먼저 같은 트랜잭션에 남긴다
      const systemMessages: Message[] = [];
      if (picked.created && (input.invitedAgentIds?.length ?? 0) > 0) {
        const actor = { id: userId, role, workspaceId: ctx.workspaceId };
        await assertInviteSeat(tx, channel, actor, "add");
        for (const agentId of input.invitedAgentIds ?? []) {
          const agent = await assertInvitableAgent(tx, {
            channel,
            conversationId: picked.conversationId,
            agentId,
            actor,
          });
          await insertInvite(tx, { conversationId: picked.conversationId, agentId, invitedBy: userId });
          systemMessages.push(
            await storeSystemMessage(tx, {
              conversationId: picked.conversationId,
              kind: "info",
              bodyMd: await inviteNoticeBody(tx, {
                byUserId: userId,
                agentHandle: agent.handle,
                verb: INVITED_VERB,
              }),
            }),
          );
        }
      }
      if (picked.created) {
        for (const { agentId, ...patch } of input.agentSettings ?? []) {
          await assertSettingsWritable(
            tx,
            {
              workspaceId: ctx.workspaceId,
              channelId: input.channelId,
              conversationId: picked.conversationId,
              agentId,
              user: { id: userId, role },
              patch,
              runners: ctx.runners ?? null,
            },
            () =>
              apiError("VALIDATION", "agentSettings의 에이전트가 이 채널의 러너 에이전트가 아닙니다", {
                field: "agentSettings",
              }),
          );
          await upsertSettings(tx, { conversationId: picked.conversationId, agentId, patch, userId });
        }
      }
      return { ...picked, systemMessages };
    },
    authorId: userId,
    bodyMd: input.bodyMd,
    clientMsgId: input.clientMsgId,
    attachments: input.attachments,
    replyTo: input.replyTo,
    threadRootId: input.threadRootId,
    alsoInChannel: input.alsoInChannel,
  });
  const conversation =
    sent.conversation ??
    (input.newConversation === undefined
      ? undefined
      : await getConversation(ctx.db, sent.message.conversationId));
  // 첫 글과 함께 초대했으면 채널 룸에 conversation.agents, 새로 들어온 Gateway 에 채널 프롬프트 — REST 초대와 같은 뒤처리
  if (sent.conversation && (input.invitedAgentIds?.length ?? 0) > 0) {
    const session = { channelId: input.channelId, conversationId: sent.conversation.id };
    await emitInvited(ctx, session);
    if (ctx.registry)
      for (const gatewayId of await channelGatewayIds(ctx.db, input.channelId))
        if (!gatewaysBefore.includes(gatewayId))
          await syncPromptToGateway({ ...ctx, registry: ctx.registry }, input.channelId, gatewayId);
  }
  return { message: sent.message, created: sent.created, ...(conversation ? { conversation } : {}) };
}

function connectError(code: ApiError["code"], message: string): Error & { data: ApiError } {
  return Object.assign(new Error(code), { data: { code, message } });
}

/** 핸들러 결과를 Result 로. HttpError 는 그 본문, 그 밖의 예외는 INTERNAL(원인은 로그에만). */
async function settle<T>(logger: Logger, event: string, work: () => T | Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await work() };
  } catch (err) {
    if (err instanceof HttpError) {
      // 저장값 계약 위반 같은 INTERNAL HttpError 는 서버 버그다 — REST 에러 핸들러와 같은 기준으로 남긴다
      if (err.body.code === "INTERNAL") logger.error({ err, cause: err.cause, event }, "wire handler failed");
      return { ok: false, error: err.body };
    }
    logger.error({ err, event }, "wire handler failed");
    return { ok: false, error: { code: "INTERNAL", message: "internal error" } };
  }
}

/** 클라이언트는 ack 없이 보낼 수 있다 — 함수가 아니면 버린다(부르다 던지면 unhandled rejection) */
function reply<T>(ack: unknown, res: Result<T>): void {
  if (typeof ack === "function") (ack as (res: Result<T>) => void)(res);
}
