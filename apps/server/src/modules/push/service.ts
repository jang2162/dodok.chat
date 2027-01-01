/** 푸시 구독 저장(스펙 5.1)·발송(5.4)·버스 배선 */
import { isChannelLike, isPlainChannel, membersOnly } from "../../auth/channel-access";
import { filterAsync } from "../../async";
import { approvalDeciders } from "../approvals/deciders";
import { isClosed } from "../board/rules";
import { currentConversation, itemOfConversation, linksOf } from "../board/store";
import type { PushCapabilities, PushPayload, PushSubscriptionInput } from "@dodok/shared";
import { and, asc, eq, gt, or } from "drizzle-orm";
import { createHash } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import { loginSessionJoin } from "../../db/core-schema";
import { type Db, type DbOrTx, one } from "../../db/client";
import { agents, automations, channels, pushSubscriptions, runs, session, users } from "../../db/schema";
import type { SessionRef } from "../../auth/roles";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { withoutValues } from "../../safe-error";
import { channelParticipants, getChannel, isChannelArchived } from "../channels/service";
import type { OpsService } from "../ops/service";
import { deleteDeviceById, listDevices } from "./devices";
import type { Presence } from "./presence";
import type {
  DeviceTarget,
  PushNotification,
  PushTransports,
  TransportResult,
  WebTarget,
} from "./transports/types";
import {
  type PushTarget,
  type TriggerLookups,
  targetsForApproval,
  targetsForBoardAttention,
  targetsForMessage,
  targetsForSubsessionAttention,
} from "./triggers";

/** 알림 받을 기기를 등록한 사람과 그 세션. 그 세션이 끝나면 함께 지워진다 */
export type PushOwner = { userId: string } & SessionRef;

/** 세션의 표가 둘이라 칸도 둘이다. 하나만 채운다 — 까닭은 스키마 pushSubscriptions 주석 */
export const boundTo = ({ sessionId, script }: SessionRef) =>
  script ? { sessionId, loginSessionId: null } : { sessionId: null, loginSessionId: sessionId };

/**
 * endpoint 로 upsert. 이미 다른 사용자에게 묶여 있으면 지금 사용자로 옮긴다 — 같은 브라우저에서 사람이 바뀌면
 * 앞 사람에게 뒷사람의 알림이 가지 않게(Review Focus 1). 등록한 세션도 지금 세션으로 옮긴다 — 구독은 그 세션이 사는 동안만
 * 쓰인다(스키마 pushSubscriptions 주석). 행 id 는 처음 것을 그대로 둔다
 */
export async function upsertSubscription(
  db: DbOrTx,
  owner: PushOwner,
  input: PushSubscriptionInput,
  userAgent?: string,
): Promise<void> {
  const { userId } = owner;
  const bound = boundTo(owner);
  const now = new Date();
  const userAgentValue = userAgent ?? null;
  await db.login
    .insert(pushSubscriptions)
    .values({
      id: uuidv7(),
      userId,
      ...bound,
      endpoint: input.endpoint,
      keys: input.keys,
      userAgent: userAgentValue,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: { userId, ...bound, keys: input.keys, userAgent: userAgentValue, createdAt: now },
    });
}

/** 세션 사용자의 것만 지운다 — 남의 endpoint·없는 endpoint 는 아무 일도 없다(멱등) */
export async function removeSubscription(db: DbOrTx, userId: string, endpoint: string): Promise<void> {
  await db.login
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)));
}

/**
 * 발송 대상 — 등록한 세션이 아직 만료 전인 구독만. 만료 세션 행은 청소(sweepSessions)가 지울 때 구독도 함께 지워지지만,
 * 청소 주기 사이에도 만료된 세션의 기기로는 보내지 않는다
 */
export async function listSubscriptions(
  db: DbOrTx,
  userId: string,
  now: Date = new Date(),
): Promise<Array<{ id: string; endpoint: string; keys: { p256dh: string; auth: string } }>> {
  return db.login
    .select({ id: pushSubscriptions.id, endpoint: pushSubscriptions.endpoint, keys: pushSubscriptions.keys })
    .from(pushSubscriptions)
    .leftJoin(session, eq(session.id, pushSubscriptions.sessionId))
    .leftJoin(loginSessionJoin, eq(loginSessionJoin.id, pushSubscriptions.loginSessionId))
    .where(
      and(
        eq(pushSubscriptions.userId, userId),
        or(gt(session.expiresAt, now), gt(loginSessionJoin.expiresAt, now)),
      ),
    )
    .orderBy(asc(pushSubscriptions.id));
}

/** 발송이 404·410 을 받았을 때 그 구독 하나를 지운다 */
export async function deleteSubscriptionById(db: DbOrTx, id: string): Promise<void> {
  await db.login.delete(pushSubscriptions).where(eq(pushSubscriptions.id, id));
}

/** 푸시 서비스가 보관하는 시간(초). 한 시간 넘게 꺼져 있던 기기에는 지난 알림을 띄우지 않는다 — 통로마다 같은 값을 쓴다 */
export const PUSH_TTL_SECONDS = 3600;
/** 한 번의 발송 요청 상한 — 응답 없는 푸시 서비스가 소켓을 붙잡지 않게. 통로마다 같은 값을 쓴다 */
export const PUSH_SEND_TIMEOUT_MS = 10_000;
/** 로그에 싣는 사유 문자열 상한 */
const REASON_MAX = 200;

/**
 * 알림 tag → 접기 키(32자 이하 url-safe base64 — 웹 푸시 Topic 헤더, RFC 8030 5.4). 같은 tag 의 아직 안 간 알림을
 * 푸시 서비스가 바꿔 끼운다. 네이티브 통로의 접기 키(APNs collapse-id·FCM collapse_key)도 이 값이다
 */
export function pushTopic(tag: string): string {
  return createHash("sha256").update(tag).digest("base64url").slice(0, 32);
}

/** 켜진 통로 → `GET /push/capabilities`. 꺼진 플랫폼의 기기 등록은 PUSH_UNAVAILABLE 이 된다 */
export function pushCapabilities(transports: PushTransports): PushCapabilities {
  return {
    webpush: transports.webpush !== undefined,
    ios: transports.apns !== undefined,
    android: transports.fcm !== undefined,
  };
}

export type PushDispatcher = {
  /** 던지지 않는다 — 실패는 로그로만 남긴다. 버스 처리기는 기다리지 않는다(void) */
  dispatch(targets: PushTarget[]): Promise<void>;
  /** 진행 중인 발송을 최대 timeoutMs 기다린다(앱 종료 — db 를 닫기 전에) */
  drain(timeoutMs: number): Promise<void>;
};

/** 기기 플랫폼 → 통로 */
const DEVICE_TRANSPORT = { ios: "apns", android: "fcm" } as const;

/**
 * 받는 사람마다: 그 채널을 보고 있으면 건너뛰고(스펙 5.3), 아니면 웹 구독과 기기마다 그 통로로 보낸다(사용자·대상 병렬, 재시도 없음).
 * 결과 처리는 TransportResult 주석. 그 플랫폼 통로가 꺼져 있는데 기기 행이 남아 있으면 건너뛰고 debug.
 * 거르면 debug 한 줄 — 실연이 「걸렀다·보냈다·보냈는데 안 왔다」를 서버 로그로 가르게(p4-c1, LOG_LEVEL=debug 일 때만).
 * 로그에는 userId·채널 id·구독 id 또는 기기 id·통로·kind·결과·짧은 사유만 싣는다 — endpoint·keys·기기 토큰·페이로드 본문·
 * 오류 객체는 싣지 않는다(리뷰 D6)
 */
export function createPushDispatcher(deps: {
  db: Db;
  logger: Pick<Logger, "debug" | "info" | "warn" | "error">;
  transports: PushTransports;
  presence: Pick<Presence, "isWatching">;
  /** 방해 금지(프로필 스펙 3.5) — 접속과 상관없다. 만료가 지났으면 active 가 아니다(profile/status.ts dndState) */
  dnd: (userId: string) => Promise<{ active: boolean; allowApprovals: boolean }>;
  ops: Pick<OpsService, "record">;
  /**
   * 거르기를 지난 알림 하나마다 — 웹 구독·기기가 없어도 부른다. app.ts 가 그 사람의 wire 로 보낸다(me.notify, 데스크톱 스펙 6.5).
   * 던지면 warn 한 줄만 — 발송을 막지 않는다
   */
  onDeliver?: (userId: string, payload: PushPayload) => Promise<void>;
}): PushDispatcher {
  const { db, logger, transports, presence, ops } = deps;
  const inflight = new Set<Promise<void>>();

  const sendOne = async (
    userId: string,
    target: WebTarget | DeviceTarget,
    n: PushNotification,
  ): Promise<void> => {
    const transport =
      target.kind === "web" ? transports.webpush : transports[DEVICE_TRANSPORT[target.platform]];
    const ctx =
      target.kind === "web"
        ? { userId, subscriptionId: target.id, kind: n.payload.kind }
        : { userId, deviceId: target.id, kind: n.payload.kind };
    if (transport === undefined) {
      logger.debug(ctx, "push skipped — transport off");
      return;
    }
    const at = { ...ctx, transport: transport.kind };
    let result: TransportResult;
    try {
      result = await transport.send(target, n);
    } catch (err) {
      logger.warn({ ...at, reason: shortReason(err) }, "push send failed");
      return;
    }
    switch (result) {
      case "ok":
        logger.debug({ ...at, result }, "push sent");
        return;
      case "gone":
        if (target.kind === "web") {
          await db.section(() => deleteSubscriptionById(db, target.id));
          logger.info({ ...at, result }, "push subscription gone — removed");
        } else {
          await db.section(() => deleteDeviceById(db, target.id));
          logger.info({ ...at, result }, "push device gone — removed");
        }
        return;
      case "rejected":
        logger.error({ ...at, result }, "push rejected");
        return;
      case "credentials":
        // 키가 폐기·만료된 것 — 기기 탓이 아니라 행은 둔다. 같은 통로의 사건은 운영 사건 묶기 규칙으로 한 줄이 된다
        logger.error({ ...at, result }, "push credentials rejected");
        await ops.record({
          kind: "push_credentials_invalid",
          key: `push:${transport.kind}`,
          severity: "error",
        });
        return;
      case "retry":
        logger.warn({ ...at, result }, "push send failed");
        return;
    }
  };

  /** 보낼지 가르고 받을 기기를 읽는다 — 구역 하나. 보내기는 그 밖에서 기다린다(푸시 서비스가 느려도 줄을 막지 않는다) */
  const plan = async (
    target: PushTarget,
  ): Promise<{ to: (WebTarget | DeviceTarget)[]; n: PushNotification } | undefined> => {
    const { userId, conversationId, payload } = target;
    if (presence.isWatching(userId, conversationId)) {
      logger.debug(
        { userId, channelId: payload.channelId, conversationId, kind: payload.kind },
        "push skipped — watching",
      );
      return;
    }
    // 멈추는 것은 푸시뿐 — 배지·타임라인·앱 안 승인 알림은 그대로다. 승인은 옵션이 켜져 있으면 보낸다(놓치면 런이 멈춰 기다린다)
    const dnd = await deps.dnd(userId);
    if (dnd.active && !(payload.kind === "approval" && dnd.allowApprovals)) {
      logger.debug(
        { userId, channelId: payload.channelId, conversationId, kind: payload.kind },
        "push skipped — dnd",
      );
      return;
    }
    if (deps.onDeliver !== undefined) {
      try {
        await deps.onDeliver(userId, payload);
      } catch (err) {
        logger.warn({ userId, kind: payload.kind, reason: shortReason(err) }, "push onDeliver failed");
      }
    }
    const n: PushNotification = { payload, urgency: payload.kind === "approval" ? "high" : "normal" };
    const webTargets = (await listSubscriptions(db, userId)).map((s): WebTarget => ({ kind: "web", ...s }));
    const deviceTargets = (await listDevices(db, userId)).map((d): DeviceTarget => ({
      kind: "device",
      id: d.id,
      platform: d.platform,
      token: d.token,
      appId: d.appId,
      ...(d.environment === null ? {} : { environment: d.environment }),
    }));
    return { to: [...webTargets, ...deviceTargets], n };
  };

  const forUser = async (target: PushTarget): Promise<void> => {
    const planned = await db.section(() => plan(target));
    if (!planned) return;
    await Promise.all(planned.to.map((t) => sendOne(target.userId, t, planned.n)));
  };

  const run = async (targets: PushTarget[]): Promise<void> => {
    await Promise.all(
      targets.map((t) =>
        forUser(t).catch((err: unknown) =>
          logger.error(
            { userId: t.userId, kind: t.payload.kind, reason: shortReason(err) },
            "push dispatch failed",
          ),
        ),
      ),
    );
  };

  return {
    dispatch(targets) {
      if (targets.length === 0) return Promise.resolve();
      // 이벤트를 낸 구역에 바로 잇는다 — 보고 있는지·방해 금지는 그 이벤트 때의 것으로 가른다
      const work = db.follow(() => run(targets)).finally(() => inflight.delete(work));
      inflight.add(work);
      return work;
    },
    async drain(timeoutMs) {
      if (inflight.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      });
      await Promise.race([Promise.all(inflight), deadline]).finally(() => clearTimeout(timer));
    },
  };
}

/** 오류를 통째로 싣지 않는다 — 이름·메시지만, 상한까지. 글자로 풀면 로거가 오류인지 알 수 없으므로 값은 여기서 뺀다 */
function shortReason(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${withoutValues(err).message}` : typeof err;
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1)}…` : text;
}

/** 발송 직전 거름(attachPushTriggers, 사람 간 DM 스펙 7.1)이 쓰는 풀기 — directParticipants 는 빠지면 안 된다 */
export type PushLookups = TriggerLookups &
  Required<Pick<TriggerLookups, "directParticipants" | "userName">> & {
    /** 그 채널을 읽는 사람 — 누구나면 null. 모르는 채널과 모르는 kind 는 아무도(빈 목록) */
    readers(channelId: string): Promise<string[] | null>;
  };

/** 트리거가 부르는 이름 풀기 — 서버의 풀기라 트리거가 쓰는 것을 모두 채운다. DB 에서 매번 읽는다(이벤트마다 몇 줄) */
export function createTriggerLookups(
  db: DbOrTx,
  workspaceId: string,
): Required<TriggerLookups> & PushLookups {
  return {
    channelName: async (id) => (await getChannel(db, id, workspaceId))?.name,
    userHandle: async (id) =>
      (await one(db.select({ handle: users.handle }).from(users).where(eq(users.id, id))))?.handle,
    userName: async (id) =>
      (await one(db.select({ name: users.displayName }).from(users).where(eq(users.id, id))))?.name,
    agentHandle: async (id) =>
      (await one(db.select({ handle: agents.handle }).from(agents).where(eq(agents.id, id))))?.handle,
    automationName: async (id) =>
      (
        await one(
          db
            .select({ name: automations.name })
            .from(automations)
            .where(and(eq(automations.id, id), eq(automations.workspaceId, workspaceId))),
        )
      )?.name,
    humanMembers: async (channelId) =>
      (await channelParticipants(db, channelId)).filter((p) => p.type === "user").map((p) => p.id),
    approvalDeciders: async (approval) => {
      const channel = await getChannel(db, approval.channelId, workspaceId);
      return channel ? approvalDeciders(db, workspaceId, approval, channel) : [];
    },
    channelArchived: async (id) => isChannelArchived(db, id),
    dmOwner: async (id) => {
      const channel = await getChannel(db, id, workspaceId);
      return channel?.kind === "dm" ? (channel.dmOwnerId ?? "") : null;
    },
    dmAgent: async (id) => {
      const channel = await getChannel(db, id, workspaceId);
      return channel?.kind === "dm" ? channel.dmAgentId : null;
    },
    runFacts: async (runId) =>
      one(
        db
          .select({ agentId: runs.agentId, requestedBy: runs.requestedBy })
          .from(runs)
          .where(eq(runs.id, runId)),
      ),
    boardSponsor: async (conversationId) => {
      const item = await itemOfConversation(db, conversationId);
      // 다시 맡긴 뒤 앞의 서브세션이 물으면 항목의 알림이 없다 — 그때는 거르지 않는다
      if (!item || currentConversation(await linksOf(db, item.id)) !== conversationId) return undefined;
      return item.assigneeType === "agent" && !isClosed(item.status)
        ? (item.sponsorUserId ?? undefined)
        : undefined;
    },
    directParticipants: async (id) => {
      // kind 는 행에서 바로 읽는다 — getChannel 은 모르는 kind 의 행에서 던진다
      const row = await one(
        db
          .select({ kind: channels.kind })
          .from(channels)
          .where(and(eq(channels.id, id), eq(channels.workspaceId, workspaceId))),
      );
      if (row === undefined || isChannelLike(row) || row.kind === "dm") return null;
      if (row.kind !== "direct") return [];
      return (await channelParticipants(db, id)).filter((p) => p.type === "user").map((p) => p.id);
    },
    readers: async (id) => {
      const row = await one(
        db
          .select({ kind: channels.kind, dmOwnerId: channels.dmOwnerId })
          .from(channels)
          .where(and(eq(channels.id, id), eq(channels.workspaceId, workspaceId))),
      );
      if (row === undefined) return [];
      if (isPlainChannel(row)) return null;
      if (row.kind === "dm") return row.dmOwnerId === null ? [] : [row.dmOwnerId];
      if (!membersOnly(row)) return [];
      return (await channelParticipants(db, id)).filter((p) => p.type === "user").map((p) => p.id);
    },
  };
}

/** 같은 승인이 버스에 두 번 실린다(두 프레임 병합, approvals/service `announce:false`) — 이만큼 최근 id 를 기억해 한 번만 보낸다 */
const SEEN_APPROVALS_MAX = 1000;

/**
 * 버스 → 트리거 → 발송. 발송은 기다리지 않는다(void) — 버스를 부른 쓰기 경로를 막지 않는다.
 * 트리거 계산이 던져도 버스로 번지지 않게 가둔다
 */
export function attachPushTriggers(
  bus: ServerBus,
  dispatcher: Pick<PushDispatcher, "dispatch">,
  lookups: PushLookups,
  logger: Pick<Logger, "error">,
): { close(): void } {
  const seenApprovals = new Set<string>();
  // 보관한 채널을 겨눈 알림은 트리거마다 따로 보지 않고 여기서 한 번 거른다 — 정본·승인이 보관과 엇갈려 와도 사람을 부르지 않게.
  // 그 채널을 읽는 사람 말고는 모두 걷는다 — 어느 트리거 갈래가 받을 사람을 잘못 골라도 남에게 DM 이나 비공개 채널이 드러나지 않게(PD7,
  // 사람 간 DM 스펙 7.1)
  const reachable = async (t: PushTarget) => {
    const readers = await lookups.readers(t.payload.channelId);
    return readers === null || readers.includes(t.userId);
  };
  const guard = async (event: string, targets: () => Promise<PushTarget[]>) => {
    try {
      void dispatcher.dispatch(
        await filterAsync(
          await targets(),
          async (t) => !(await lookups.channelArchived(t.payload.channelId)) && (await reachable(t)),
        ),
      );
    } catch (err) {
      logger.error({ event, reason: shortReason(err) }, "push trigger failed");
    }
  };
  const offs = [
    bus.on("message.created", async ({ message, silent }) => {
      if (silent) return;
      await guard("message.created", async () => targetsForMessage(message, lookups));
    }),
    bus.on("subsession.attention", async ({ conversation, userIds }) => {
      await guard("subsession.attention", async () =>
        targetsForSubsessionAttention(conversation, userIds, lookups),
      );
    }),
    bus.on("board.attention", async (attention) => {
      await guard("board.attention", async () => targetsForBoardAttention(attention, lookups));
    }),
    bus.on("approval.requested", async ({ approval }) => {
      if (seenApprovals.has(approval.id)) return;
      seenApprovals.add(approval.id);
      if (seenApprovals.size > SEEN_APPROVALS_MAX) {
        const oldest = seenApprovals.values().next().value;
        if (oldest !== undefined) seenApprovals.delete(oldest);
      }
      await guard("approval.requested", async () => targetsForApproval(approval, lookups));
    }),
  ];
  return {
    close() {
      for (const off of offs.splice(0)) off();
    },
  };
}
