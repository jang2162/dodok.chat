import { isPlainChannel, membersOnly } from "../auth/channel-access";
import type { Message, RunEvent, RunState, TeamRole } from "@dodok/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { type Db, type DbOrTx, one } from "../db/client";
import { channels, memberships } from "../db/schema";
import type { Logger } from "../logger";
import { channelParticipants, toWireChannel } from "../modules/channels/service";
import { connectionOwners, readableConnections } from "../modules/connections/owner";
import {
  hydrateForClient,
  withAnsweredBy,
  withAutomationNames,
  withInteractions,
  withRunRoots,
} from "../modules/messages/service";
import { setupStatusFor } from "../modules/setup/status";
import { withReactions } from "../modules/reactions/service";
import { withSurfaces } from "../modules/surfaces/store";
import { TERMINAL_STATUSES } from "../modules/runs/machine";
import { getRun, toRunState, withoutAttribution } from "../modules/runs/store";
import type { BusEvents, ServerBus } from "./bus";
import { orgRooms } from "./rooms";
import type { WireServer, WireSocket } from "./types";

/** 소켓별 미전송 큐 상한(계약 스펙 7.3, 서버 코어 제약 「소켓 미전송 큐 상한 500 이벤트」) */
export const WIRE_MAX_PENDING = 500;

export type WireFanoutOptions = {
  logger: Logger;
  /** message.created·updated 를 내보내기 직전 상호작용 기록(components 설계 「붙이는 자리」 절)·리액션 집계(리액션 설계 「`modules/reactions/`」 절)·자동화 이름을 붙일 때 읽는다 */
  db: Db;
  /** people.changed·agents.changed 의 룸(`workspace:<id>`)·역할 룸을 고르는 워크스페이스 — attachWire 의 `ctx.workspaceId` 와 같은 값 */
  workspaceId: string;
  maxPending?: number | undefined;
};

/**
 * bus → Socket.IO 팬아웃. 채널 이벤트는 channel:<id> 룸, 승인 둘·channel.created·updated·channel.activity 는 channelAudience(일반 채널은
 * workspace:<id> 룸, DM 은 주인의 user 룸, direct 는 사람 참여자들의 user 룸), channel.hidden 은 그 채널 룸을 비운 뒤 workspace 룸,
 * people.changed·agents.changed 는 workspace 룸, conversation.read 는 그 사용자의 user 룸,
 * adapter.status 는 전체, system.notice 는 userId 가 있으면 그 사람의 user 룸·없으면 전체, setup.status 는 owner·admin 에게 전체·member
 * 에게는 그 사람의 연결만(연결 탭 통합 스펙 5.3), connections.changed 는 workspace 룸, ops.event 는 owner·admin 사용자 룸에만(설정 마법사
 * 결정 6·팀 스펙 「역할과 권한」 표).
 * message.created·updated 는 여기서 상호작용 기록·리액션 집계를 붙인다 — 버스 페이로드는 가볍게 두고, 클라이언트가 보는 Message 는
 * wire 경계에서 한 번 하이드레이션한다(components 설계 「붙이는 자리」 절 「클라이언트가 볼 Message 는 항상 하이드레이션을 거친다」).
 * run.event 만 백프레셔를 본다: 소켓의 미전송 큐가 maxPending 이상이면 그 소켓엔 델타를 버리고
 * 런별로 한 번 run.state { resync: true } 를 보낸다. 큐가 풀리면 다시 델타를 보내고, 다음 막힘에 또 resync 한다.
 * 소속 칸을 안다고 알리지 않은 소켓(옛 웹)에는 서브에이전트 안의 활동을 보내지 않는다 — 본 답에 섞는다(서브에이전트 보기 스펙 S17).
 */
export function attachWireFanout(io: WireServer, bus: ServerBus, opts: WireFanoutOptions): { close(): void } {
  const maxPending = opts.maxPending ?? WIRE_MAX_PENDING;
  const rooms = orgRooms(opts.workspaceId);
  /** runId → bus 가 마지막으로 본 RunState (종료되면 지운다) */
  const lastState = new Map<string, RunState>();
  /** runId → 이번 막힘에서 이미 resync 를 받은 socket id */
  const resynced = new Map<string, Set<string>>();

  const storedState = async (runId: string): Promise<RunState | undefined> => {
    const run = await getRun(opts.db, runId);
    return run && toRunState(run);
  };

  /**
   * 저장된 뒤에 보낸다 — 받은 쪽이 곧바로 다시 읽어도 같은 것을 보고, 되돌린 일은 알리지 않는다. 구역 밖의 알림(접속 점 등)은 바로 나간다.
   * 순서는 저장된 순서와 같다(db/section.ts afterCommit)
   */
  const sendTo = (to: string | string[]): Pick<ReturnType<WireServer["to"]>, "emit"> => ({
    emit: (...args) => {
      opts.db.afterCommit(() => void io.to(to).emit(...args));
      return true;
    },
  });

  const fanoutRunEvent = async (event: RunEvent, channelId: string): Promise<void> => {
    if (!io.sockets.adapter.rooms.has(rooms.channel(channelId))) return;
    // 끝난 런은 lastState 에 없다 — 그 뒤에 이어 붙은 서브에이전트 활동이면 저장된 상태로 이어 받게 한다
    const run = lastState.get(event.runId) ?? (await storedState(event.runId));
    opts.db.afterCommit(() => sendRunEvent(event, channelId, run));
  };
  const sendRunEvent = (event: RunEvent, channelId: string, run: RunState | undefined): void => {
    const room = rooms.channel(channelId);
    const members = io.sockets.adapter.rooms.get(room);
    if (!members) return;
    const legacy = withoutAttribution(event);
    const congested: WireSocket[] = [];
    const unaware: WireSocket[] = [];
    for (const id of members) {
      const socket = io.sockets.sockets.get(id);
      if (!socket) continue;
      const aware = legacy === event || socket.data.features.has("subagentAttribution");
      if (!aware && legacy === undefined) {
        unaware.push(socket);
        continue;
      }
      if (pendingPackets(socket) >= maxPending) {
        congested.push(socket);
        continue;
      }
      resynced.get(event.runId)?.delete(id);
      if (aware) continue;
      unaware.push(socket);
      if (legacy) socket.emit("run.event", { event: legacy });
    }
    const skip = [...congested, ...unaware].map((socket) => socket.id);
    (skip.length === 0 ? io.to(room) : io.to(room).except(skip)).emit("run.event", { event });
    if (congested.length === 0) return;
    let sent = resynced.get(event.runId);
    if (!sent) {
      sent = new Set();
      resynced.set(event.runId, sent);
    }
    for (const socket of congested) {
      if (sent.has(socket.id)) continue;
      sent.add(socket.id);
      if (!run) {
        opts.logger.warn(
          { runId: event.runId, socketId: socket.id },
          "run.event dropped without known run.state",
        );
        continue;
      }
      socket.emit("run.state", { run, resync: true });
    }
  };

  // 팬아웃 예외가 bus.emit 을 부른 쓰기 경로(서비스·오케스트레이터)로 번지지 않게 가둔다
  const on = <K extends keyof BusEvents>(event: K, handler: (payload: BusEvents[K]) => Promise<unknown>) =>
    bus.on(event, async (payload) => {
      try {
        await handler(payload);
      } catch (err) {
        opts.logger.error({ err, event }, "wire fanout failed");
      }
    });

  // 받을 사람은 보낼 때마다 membership 에서 읽는다 — 역할이 바뀌면 재접속 없이 다음 이벤트부터 따른다. 없으면 아무에게도 안 간다
  const roleRooms = async (roles: TeamRole[]): Promise<string[]> => (await roleUsers(roles)).map(rooms.user);
  const roleUsers = async (roles: TeamRole[]): Promise<string[]> =>
    (
      await opts.db
        .select({ userId: memberships.userId })
        .from(memberships)
        .where(
          and(
            eq(memberships.workspaceId, opts.workspaceId),
            inArray(memberships.role, roles),
            isNull(memberships.deactivatedAt),
          ),
        )
    ).map((row) => row.userId);

  // 채널 사실(존재·이름·활동·승인)을 실을 룸 — 페이로드에 채널 행이 없는 이벤트는 매번 읽는다. 없는 채널이면 아무에게도 안 보낸다
  const audienceRow = async (channelId: string) =>
    one(
      opts.db
        .select({
          id: channels.id,
          workspaceId: channels.workspaceId,
          kind: channels.kind,
          dmOwnerId: channels.dmOwnerId,
        })
        .from(channels)
        .where(eq(channels.id, channelId)),
    );
  const audienceOf = async (channelId: string): Promise<string[]> => {
    const row = await audienceRow(channelId);
    return row ? await channelAudience(opts.db, row) : [];
  };
  /** 참여자만 읽는 채널의 룸에서 지금 읽지 못하는 사람을 내보낸다 — 어느 길로 참여자에서 빠졌든 */
  const evictStrangers = async (channelId: string): Promise<void> => {
    const row = await audienceRow(channelId);
    if (row === undefined || !membersOnly(row)) return;
    const readers = new Set(await humanParticipantIds(opts.db, channelId));
    const room = rooms.channel(channelId);
    opts.db.afterCommit(() => {
      for (const id of io.sockets.adapter.rooms.get(room) ?? []) {
        const socket = io.sockets.sockets.get(id);
        if (socket && !readers.has(socket.data.userId)) void socket.leave(room);
      }
    });
  };
  // 룸이 비면 io.to([]) 는 전체로 내보낸다 — 받을 사람이 없으면 아예 내지 않는다
  const toAudience = (to: string[]) => (to.length > 0 ? sendTo(to) : undefined);

  // 자동화 이름도 붙인다 — 안 붙이면 member 화면의 새 자동화 글이 다시 불러오기 전까지 「⚙ 자동화」로만 보인다. 런 루트(runRoot)도 —
  // 웹이 run.state 를 못 받은 탭(오프라인 사본 복원 직후 등)에서도 실시간 답을 루트 아래 묶는다(답 묶음 설계). 답한
  // 프로그램과 모델(answeredBy)도 — 안 붙이면 새로고침하기 전까지 배지가 없다. 대상이 아니면 질의 없음.
  // 루트 글의 rootRuns 는 싣지 않는다 — 새 글에는 아직 런이 없고 뒤 상태는 run.state 가 맡는다
  const hydrate = async (message: Message): Promise<Message> =>
    (
      await withAnsweredBy(
        opts.db,
        await withRunRoots(
          opts.db,
          await withAutomationNames(
            opts.db,
            await withReactions(
              opts.db,
              await withInteractions(opts.db, await withSurfaces(opts.db, [message])),
            ),
          ),
        ),
      )
    )[0] ?? message;
  // 갱신은 루트일 수 있다(카드 상호작용 등) — 요약을 빼고 보내면 웹 칩이 사라진다. 새 메시지는 답글이 있을 수 없어 요약을 보지 않는다
  const hydrateUpdated = async (message: Message): Promise<Message> =>
    (await hydrateForClient(opts.db, [message]))[0] ?? message;

  const offs = [
    on("message.created", async ({ message }) => {
      // 하이드레이션(카드·상호작용·리액션 질의)이 던지면 원본으로 낸다 — 방금 저장한 글이라 잃는 것은 A2UI 카드뿐이고(다시 불러오면 보인다), 안 내면
      // 채널 룸 구독자는 그 글을 다시 불러오기 전까지 못 본다
      let hydrated: Message;
      try {
        hydrated = await hydrate(message);
      } catch (err) {
        opts.logger.warn(
          { err, messageId: message.id },
          "message.created hydration failed — sent unhydrated",
        );
        hydrated = message;
      }
      sendTo(rooms.channel(message.channelId)).emit("message.created", { message: hydrated });
    }),
    // 구독하지 않은 채널의 새 글을 사이드바가 알도록 본문 없는 신호를 channelAudience 로 낸다. silent 메시지도 저장된 것이라 안 읽은 것이다.
    // 위와 따로 등록한다 — 위 처리기의 다른 예외(룸 emit 등)가 이 신호를 막지 않게. 버스는 등록 순서대로 부르므로 순서는 위가 먼저다
    on("message.created", async ({ message }) => {
      const { authorType } = message;
      if (
        message.kind !== "normal" ||
        (authorType !== "user" && authorType !== "agent" && authorType !== "automation")
      )
        return;
      if (!message.authorId) return;
      const row = await audienceRow(message.channelId);
      if (row === undefined) return;
      // DM 의 mentions 는 늘 비지만 에이전트의 보통 메시지는 주인을 부른 것으로 센다 — 스냅숏(reads/store.ts unreadFor)과 같은
      // 규칙이라야 배지가 새로고침 전후로 같다(에이전트 DM 계획 판정 PD10). DM 에는 스레드가 없어 답글 갈래는 따로 두지 않는다.
      // direct 는 남이 쓴 보통 글 모두가 「나를 부른 글」이다 — 작성자를 뺀 사람 참여자 전원(사람 간 DM 스펙 7.2)
      const mentionedUserIds =
        row.kind === "dm" && authorType === "agent" && row.dmOwnerId !== null
          ? [row.dmOwnerId]
          : row.kind === "direct"
            ? (await humanParticipantIds(opts.db, row.id)).filter((id) => id !== message.authorId)
            : message.mentions.users;
      toAudience(await channelAudience(opts.db, row))?.emit("channel.activity", {
        channelId: message.channelId,
        conversationId: message.conversationId,
        seq: message.seq,
        ...(message.threadRootId ? { threadRootId: message.threadRootId } : {}),
        ...(message.alsoInChannel ? { alsoInChannel: true as const } : {}),
        authorType,
        authorId: message.authorId,
        mentionedUserIds,
      });
    }),
    // 누가 답해야 하는지는 본인에게만 간다 — 나머지에게는 needsReply 가 거짓인 같은 값이고, needs 자체는 싣지 않는다
    on("channel.work", async ({ channelId, agentIds, needs, only }) => {
      const audience = await audienceOf(channelId);
      const readable = (userId: string) =>
        audience.includes(rooms.everyone) || audience.includes(rooms.user(userId));
      const mine = needs.filter(readable);
      const to = (only ?? mine).filter((id) => mine.includes(id)).map(rooms.user);
      const rest = only === undefined ? audience : only.filter(readable).map(rooms.user);
      const others = rest.filter((room) => !to.includes(room));
      toAudience(to)?.emit("channel.work", { channelId, agentIds, needsReply: true });
      if (others.length > 0)
        opts.db.afterCommit(
          () =>
            void io.to(others).except(to).emit("channel.work", { channelId, agentIds, needsReply: false }),
        );
    }),
    on("conversation.read", async ({ userId, ...update }) =>
      sendTo(rooms.user(userId)).emit("conversation.read", update),
    ),
    on("message.updated", async (p) =>
      sendTo(rooms.channel(p.message.channelId)).emit("message.updated", {
        ...p,
        message: await hydrateUpdated(p.message),
      }),
    ),
    on("run.state", async (p) => {
      if (TERMINAL_STATUSES.has(p.run.status)) {
        lastState.delete(p.run.id);
        resynced.delete(p.run.id);
      } else {
        lastState.set(p.run.id, p.run);
      }
      sendTo(rooms.channel(p.run.channelId)).emit("run.state", p);
    }),
    on("run.event", async ({ event, channelId }) => {
      await fanoutRunEvent(event, channelId);
      // 끝난 런에는 종료 run.state 가 다시 오지 않는다 — 늦은 활동은 서브에이전트의 끝으로 닫히므로 그때 지운다
      const ended = event.type === "SUBAGENT_FINISHED" || event.type === "SUBAGENT_ERROR";
      if (ended && !lastState.has(event.runId)) resynced.delete(event.runId);
    }),
    on("tasks.updated", async (p) => sendTo(rooms.channel(p.channelId)).emit("tasks.updated", p)),
    // 승인은 채널 룸이 아니다 — 웹은 한 번에 한 채널만 구독하므로 채널 룸이면 다른 채널을 보고 있을 때 승인 카드도 알림도 아예
    // 닿지 않는다(브라우저 검증 D1·판정 7). 일반 채널은 워크스페이스 룸이어도 노출이 늘지 않는다: 누구나 그 채널을 구독해 같은
    // 페이로드를 받을 수 있다. DM 은 주인만, direct 는 참여자만 구독할 수 있으므로 그들에게만(channelAudience)
    on("approval.requested", async (p) =>
      toAudience(await audienceOf(p.approval.channelId))?.emit("approval.requested", p),
    ),
    on("approval.resolved", async (p) =>
      toAudience(await audienceOf(p.approval.channelId))?.emit("approval.resolved", p),
    ),
    on("channel.created", async (p) =>
      toAudience(await channelAudience(opts.db, p.channel))?.emit("channel.created", {
        channel: toWireChannel(p.channel),
      }),
    ),
    // 구독하지 않은 탭의 사이드바에도 닿게(채널 보관 스펙 「채널 보관」 절의 API). 일반 채널은 channel.created 와 목록 REST 가 이미
    // 워크스페이스의 모든 채널을 주므로 노출이 늘지 않는다
    on("channel.updated", async (p) =>
      toAudience(await channelAudience(opts.db, p.channel))?.emit("channel.updated", {
        channel: toWireChannel(p.channel),
      }),
    ),
    // 구독은 subscribe 때만 판정하므로 룸에 남은 소켓은 그 채널의 이벤트를 계속 받는다 — 룸을 먼저 비우고 알린다. 누구나 읽던 채널이면
    // 모두를, 비공개 채널이면 그 사람들만 내보내고 그 사람들에게만 알린다(채널 id 도 남에게는 알리지 않는다)
    on("channel.hidden", async ({ channelIds, to }) => {
      if (channelIds.length === 0 || to?.length === 0) return;
      const hidden = channelIds.map(rooms.channel);
      const from = to?.map(rooms.user) ?? hidden;
      opts.db.afterCommit(() => io.in(from).socketsLeave(hidden));
      sendTo(to === undefined ? rooms.everyone : to.map(rooms.user)).emit("channel.hidden", { channelIds });
    }),
    on("channel.member.changed", async (p) => {
      await evictStrangers(p.channelId);
      sendTo(rooms.channel(p.channelId)).emit("channel.member.changed", p);
    }),
    on("conversation.created", async (p) =>
      sendTo(rooms.channel(p.conversation.channelId)).emit("conversation.created", p),
    ),
    on("conversation.agent_settings", async (p) =>
      sendTo(rooms.channel(p.channelId)).emit("conversation.agent_settings", p),
    ),
    on("conversation.agents", async (p) => sendTo(rooms.channel(p.channelId)).emit("conversation.agents", p)),
    on("conversation.updated", async (p) =>
      sendTo(rooms.channel(p.conversation.channelId)).emit("conversation.updated", p),
    ),
    on("document.changed", async (p) => sendTo(rooms.channel(p.channelId)).emit("document.changed", p)),
    on("board.changed", async (p) => sendTo(rooms.channel(p.channelId)).emit("board.changed", p)),
    on("people.changed", async (p) => sendTo(rooms.everyone).emit("people.changed", p)),
    on("me.status", async ({ userId, ...p }) => sendTo(rooms.user(userId)).emit("me.status", p)),
    on("me.sidebar", async ({ userId, ...p }) => sendTo(rooms.user(userId)).emit("me.sidebar", p)),
    on("me.sessionLayout", async ({ userId, ...p }) =>
      sendTo(rooms.user(userId)).emit("me.sessionLayout", p),
    ),
    on("me.notify", async ({ userId, ...p }) => sendTo(rooms.user(userId)).emit("me.notify", p)),
    on("presence.changed", async (p) => sendTo(rooms.everyone).emit("presence.changed", p)),
    on("agents.changed", async (p) => sendTo(rooms.everyone).emit("agents.changed", p)),
    on("typing", async (p) => sendTo(rooms.channel(p.channelId)).emit("typing", p)),
    on("adapter.status", async (p) => sendTo(rooms.everyone).emit("adapter.status", p)),
    on("system.notice", async ({ userId, ...notice }) =>
      sendTo(userId === undefined ? rooms.everyone : rooms.user(userId)).emit("system.notice", notice),
    ),
    // 연결 상태는 admin 이상에게 전체, member 에게는 그 사람의 연결만(연결 탭 통합 스펙 5.3) — 운영 화면은 admin 이상(팀 스펙 「역할과
    // 권한」 표)
    on("setup.status", async (p) => {
      const admins = await roleRooms(["owner", "admin"]);
      if (admins.length > 0) sendTo(admins).emit("setup.status", p);
      // 연결을 하나라도 가진 member 에게만 — 가진 것이 없으면 걸러진 상태가 비어 보낼 것이 없다
      const owners = await connectionOwners(opts.db, opts.workspaceId);
      const holders = new Set([...owners.gateways.values(), ...owners.runners.values()]);
      for (const userId of (await roleUsers(["member"])).filter((id) => holders.has(id)))
        sendTo(rooms.user(userId)).emit("setup.status", {
          status: setupStatusFor(p.status, readableConnections(owners, { id: userId, role: "member" })),
        });
    }),
    on("connections.changed", async (p) => sendTo(rooms.everyone).emit("connections.changed", p)),
    on("ops.event", async (p) => {
      const admins = await roleRooms(["owner", "admin"]);
      if (admins.length > 0) sendTo(admins).emit("ops.event", p);
    }),
  ];

  return {
    close() {
      for (const off of offs) off();
      lastState.clear();
      resynced.clear();
    },
  };
}

/**
 * 채널 사실을 workspace 룸으로 내던 이벤트가 갈 룸 — 일반 채널은 워크스페이스 전원, DM 은 주인 한 사람(에이전트 DM 스펙 4장, 계획 판정
 * PD4), direct 와 비공개 채널은 비활성이 아닌 사람 참여자 각자(사람 간 DM 스펙 7.3), 모르는 kind 는 아무도(빈 목록). DM 이 있는지·이름·활동·승인을
 * 남에게 보내지 않는다. 채널 사실을 workspace 룸으로 내는 새 이벤트는 이 함수를 거친다 — 빈 목록이면 내보내지 않는다(io.to([]) 는 전체다)
 */
export async function channelAudience(
  db: DbOrTx,
  channel: { id: string; workspaceId: string; kind: string; dmOwnerId: string | null },
): Promise<string[]> {
  const rooms = orgRooms(channel.workspaceId);
  if (isPlainChannel(channel)) return [rooms.everyone];
  // 주인이 없는 DM 은 없다(스키마 판정). 그래도 비면 아무에게도 — workspace 룸으로 새지 않게
  if (channel.kind === "dm") return channel.dmOwnerId === null ? [] : [rooms.user(channel.dmOwnerId)];
  if (membersOnly(channel)) return (await humanParticipantIds(db, channel.id)).map(rooms.user);
  return [];
}

/** 비활성이 아닌 사람 참여자 id — 비활성 멤버는 어떤 대화도 못 읽는다(사람 간 DM 스펙 4.1) */
async function humanParticipantIds(db: DbOrTx, channelId: string): Promise<string[]> {
  return (await channelParticipants(db, channelId)).filter((p) => p.type === "user").map((p) => p.id);
}

/**
 * engine.io Socket 의 writeBuffer — transport 가 쓰기 가능해지길 기다리는 패킷 수.
 * 타입 선언상 private 이라 캐스팅한다(engine.io 6.6.10 실측). 없어지면 0 — 백프레셔 테스트(wire.test f)가 깨져 알린다.
 */
function pendingPackets(socket: WireSocket): number {
  const { writeBuffer } = socket.conn as unknown as { writeBuffer?: unknown };
  return Array.isArray(writeBuffer) ? writeBuffer.length : 0;
}
