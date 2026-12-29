import { isChannelLike, isPlainChannel } from "../../auth/channel-access";
import type { Run } from "@dodok/shared";
import { and, eq, gte, isNull, sql } from "drizzle-orm";
import { type Db, one } from "../../db/client";
import { conversations, messages } from "../../db/schema";
import { apiError } from "../../http/errors";
import type { ServerBus } from "../../realtime/bus";
import { getAgent, isAgentActive } from "../agents/service";
import { getChannel, isChannelArchived } from "../channels/service";
import { createSystemMessage } from "../messages/service";
import type { RunPlan } from "../router/decide";
import type { EnqueueTrigger, Orchestrator } from "../runs/orchestrator";
import { countRunsToday, countRunsTodayInWorkspace } from "../runs/store";
import { closePendingRunOf } from "../subsessions/store";
import type { OpsService } from "./service";
import { getOpsSettings } from "./settings";

export type LimitHit = { scope: "channel" | "workspace"; limit: number };

/** 닫기 예약 중인 서브세션에 새 런을 세우지 않을 때 남기는 글(서브세션 스펙 「닫기와 결과」) */
export const CLOSING_NOTICE = "이 서브세션은 닫는 중이라 답하지 않습니다";

/**
 * 런을 만드는 모든 경로(라우터·컴포넌트 상호작용·다시 실행)가 지나는 관문 — 일일 런 수(스펙 3.2)와 활성 에이전트(계획 판정 PS2:
 * 보관·끈 에이전트는 런을 만들지 않는다), 보관한 채널(채널 보관 계획 판정 PC2 — 보관한 채널에는 런을 만들지 않는다), 닫기 예약 중인
 * 서브세션(서브세션 스펙 「닫기와 결과」 — 글은 받되 새 런은 서지 않는다)
 */
export interface RunGate {
  /**
   * 한도 안이면 null. 넘으면 LimitHit — 그 대화에 오늘 같은 scope 의 run_limit 시스템 메시지가 없으면 그 대화에 남기고 사건
   * run_limit 을 기록한다. 한도는 채널·워크스페이스 단위다. 스레드에서 막혔으면 알림은 그 스레드에 남는다(하루 한 번은 대화 단위).
   * 대화가 없으면 NOT_FOUND 를 던진다. `announce: false` 면 판정과 사건 기록만 하고 시스템 메시지를 남기지 않는다 — 부른 쪽이
   * 사유를 말하는 자기 글을 따로 남길 때(백그라운드 추가 응답의 거절 글). 메시지를 남기지 않으므로 그 대화의 「하루 한 번」도
   * 쓰지 않는다 — 다음 사람 런이 막히면 평소 알림이 남는다
   */
  check(
    conversationId: string,
    threadRootId?: string,
    opts?: { announce?: boolean },
  ): Promise<LimitHit | null>;
  /**
   * 대상이 활성이고 채널이 보관되지 않았고 닫기 예약 중인 서브세션이 아니고 check 가 null 이면 orchestrator.enqueueRun, 아니면 null.
   * 닫기 예약 중이면 그 자리(스레드면 그 스레드)에 CLOSING_NOTICE 를 트리거 글마다 한 번 남긴다. 두 검사는 런 행을 넣는
   * enqueueRun 과 await 없이 이어진다 — 보관 쓰기와 엇갈려도 「보관 뒤 새 런」이 생기지 않는다(쓰기 전에 들어온 런은 보관이 훑어 닫는다)
   */
  enqueue(
    plan: RunPlan & { channelId: string; conversationId: string },
    trigger: EnqueueTrigger,
  ): Promise<Run | null>;
}

export function createRunGate(deps: {
  db: Db;
  bus: ServerBus;
  ops: Pick<OpsService, "record">;
  workspaceId: string;
  enqueue: Orchestrator["enqueueRun"];
  now?: () => Date;
}): RunGate {
  const { db, bus, ops, workspaceId } = deps;
  const now = deps.now ?? (() => new Date());

  // 워크스페이스 상한을 먼저 본다 — 둘 다 넘었으면 사람에게는 더 넓은 쪽이 원인이다
  async function hitOf(channelId: string, at: Date): Promise<LimitHit | null> {
    const workspaceLimit = (await getOpsSettings(db, workspaceId)).dailyRunLimit;
    if (workspaceLimit !== null && (await countRunsTodayInWorkspace(db, workspaceId, at)) >= workspaceLimit) {
      return { scope: "workspace", limit: workspaceLimit };
    }
    // 채널 한도는 일반 채널에만 — DM·direct 는 워크스페이스 상한만 센다(에이전트 DM 계획 판정 PD6). 그래서 DM 에서 막혀도 운영 사건
    // key 는 workspace 뿐이라 channel:<DM id> 가 생기지 않는다
    const channel = await getChannel(db, channelId);
    const channelLimit = channel && isChannelLike(channel) ? channel.relayPolicy.dailyRunLimit : undefined;
    if (channelLimit !== undefined && (await countRunsToday(db, channelId, at)) >= channelLimit) {
      return { scope: "channel", limit: channelLimit };
    }
    return null;
  }

  /**
   * 「하루 한 번」은 대화(세션)마다다(채널 세션 스펙 「누가 답하나」 절) — 채널 단위로 세면 처음 막힌 세션에만 남고 다른 세션은
   * 말없이 막힌다. 스레드는 그 스레드대로 센다 — 스레드에 먼저 남은 알림만으로 최상위를 조용히 두면 최상위만 보는 사람은
   * 멘션이 왜 조용한지 모른다
   */
  async function announcedToday(
    conversationId: string,
    threadRootId: string | undefined,
    scope: LimitHit["scope"],
    at: Date,
  ): Promise<boolean> {
    const midnight = new Date(at.getFullYear(), at.getMonth(), at.getDate());
    const row = await one(
      db
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, conversationId),
            threadRootId === undefined
              ? isNull(messages.threadRootId)
              : eq(messages.threadRootId, threadRootId),
            gte(messages.createdAt, midnight),
            sql`${messages.systemMeta} ->> 'kind' = 'run_limit'`,
            sql`${messages.systemMeta} -> 'limit' ->> 'scope' = ${scope}`,
          ),
        )
        .limit(1),
    );
    return row !== undefined;
  }

  async function check(
    conversationId: string,
    threadRootId?: string,
    opts?: { announce?: boolean },
  ): Promise<LimitHit | null> {
    const at = now();
    const channelId = (
      await one(
        db
          .select({ channelId: conversations.channelId })
          .from(conversations)
          .where(eq(conversations.id, conversationId)),
      )
    )?.channelId;
    // 통과로 두면 채널 id 처럼 잘못 넘긴 id 가 조용히 「한도 안」이 된다 — check 만 부르는 자리(상호작용)는 FK 로도 못 막는다
    if (channelId === undefined) throw apiError("NOT_FOUND", "conversation not found");
    const hit = await hitOf(channelId, at);
    if (!hit) return null;
    if (opts?.announce !== false && !(await announcedToday(conversationId, threadRootId, hit.scope, at))) {
      const prefix = hit.scope === "channel" ? "이 채널의 " : "";
      await createSystemMessage(db, bus, {
        conversationId,
        ...(threadRootId === undefined ? {} : { threadRootId }),
        kind: "run_limit",
        bodyMd: `${prefix}오늘 실행 한도(${hit.limit})에 도달했습니다. 내일 0시부터 다시 실행할 수 있습니다`,
        systemMeta: { kind: "run_limit", limit: hit },
        createdAt: at,
      });
    }
    await ops.record({
      kind: "run_limit",
      // 운영 기록은 참여하지 않은 관리자도 본다 — 비공개 채널이면 어느 채널인지 적지 않는다
      key:
        hit.scope === "workspace"
          ? "workspace"
          : isPlainChannel(await getChannel(db, channelId))
            ? `channel:${channelId}`
            : "channel",
      severity: "warn",
      detail: { limit: hit.limit },
    });
    return hit;
  }

  // 닫는 중 알림을 이미 남긴 트리거(대화 → 트리거 글) — 한 글이 여럿을 불러도 한 줄. 프로세스 안에서만 센다(재시작 뒤 한 줄 더는
  // 해롭지 않다). 그 서브세션이 닫히거나 예약이 풀리면(닫기·다시 열기는 모두 conversation.updated 를 낸다) 그 대화의 항목을 지운다
  const closingNoticed = new Map<string, Set<string>>();
  bus.on("conversation.updated", ({ conversation }) => {
    if (conversation.subsession?.state !== "closing") closingNoticed.delete(conversation.id);
  });
  async function announceClosing(plan: RunPlan & { conversationId: string }, trigger: EnqueueTrigger) {
    const key = trigger.message?.id ?? plan.rootMessageId;
    const noticed = closingNoticed.get(plan.conversationId) ?? new Set<string>();
    if (noticed.has(key)) return;
    noticed.add(key);
    closingNoticed.set(plan.conversationId, noticed);
    await createSystemMessage(db, bus, {
      conversationId: plan.conversationId,
      ...(plan.threadRootId === undefined ? {} : { threadRootId: plan.threadRootId }),
      kind: "info",
      bodyMd: CLOSING_NOTICE,
      systemMeta: { kind: "info" },
    });
  }

  return {
    check,
    async enqueue(plan, trigger) {
      return db.section(async () => {
        const agent = await getAgent(db, plan.agentId);
        if (agent && !isAgentActive(agent)) return null;
        if (await isChannelArchived(db, plan.channelId)) return null;
        if ((await closePendingRunOf(db, plan.conversationId)) !== undefined) {
          await announceClosing(plan, trigger);
          return null;
        }
        if (await check(plan.conversationId, plan.threadRootId)) return null;
        return deps.enqueue(plan, trigger);
      });
    },
  };
}
