import {
  DEFAULT_GATHER_TIMEOUT_MINUTES,
  type Message,
  RelayPolicy,
  type Run,
  type RunState,
} from "@dodok/shared";
import { and, desc, eq, notInArray } from "drizzle-orm";
import type { Db } from "../../db/client";
import { channels, componentInteractions, messages, runs } from "../../db/schema.sqlite";
import type { ServerBus } from "../../realtime/bus";
import { getAgent, isAgentActive } from "../agents/service";
import { getMessage, hydrateForClient } from "../messages/service";
import type { RunPlan } from "../router/decide";
import { TERMINAL_STATUSES } from "../runs/machine";
import type { EnqueueTrigger, OrchestratorLogger } from "../runs/orchestrator";
import { getRun, getRunRequestedBy } from "../runs/store";
import { buildResultText, type ResultMember } from "./result";
import {
  type Delegation,
  type DelegationMember,
  delegationByWakeRun,
  delegationsOfMemberRun,
  delegationsOpenedByRun,
  getDelegation,
  insertDelegation,
  listMembers,
  listOpenDelegations,
  OPEN_DELEGATION_STATUSES,
  replaceMemberRun,
  updateDelegation,
} from "./store";

/**
 * 깨우기 런의 트리거 — 관문의 EnqueueTrigger 에서 gather 칸이 꼭 있는 것. 결과 본문은 대화 글이 아니라 위임 기록에 있고 인바운드로만
 * 실린다(스펙 「깨우기」). requestedBy 는 위임자 런을 시킨 사람 — 정리 런도 같은 사람의 몫이다
 */
export type GatherTrigger = EnqueueTrigger & { gather: NonNullable<EnqueueTrigger["gather"]> };
/** 관문 RunGate["enqueue"] 가 그대로 들어간다(받는 트리거가 더 넓다) */
export type GatherEnqueue = (
  plan: RunPlan & { channelId: string; conversationId: string },
  trigger: GatherTrigger,
) => Promise<Run | null>;

export type DelegationService = {
  /** 라우터가 에이전트 글 M 의 릴레이를 만든 뒤. 구성원(런 또는 막힘)이 하나 이상일 때만 만든다 */
  onRouted(input: {
    message: Message;
    sourceRun: Run;
    runs: Run[];
    blocked: { agentId: string; reason: string }[];
  }): void;
  /** 이 글(sourceRun 의 글)이 targetAgentId 를 부른 것을 억제할까 — sourceRun 이 target 이 연 열린 위임의 아래에 있으면 true */
  suppressesRelay(sourceRun: Run, targetAgentId: string): boolean;
  /** run.state 구독자 — 종료면 그 대화의 열린 위임을 다시 잰다. queued 이고 parentRunId 가 구성원이면 칸을 갈아 끼운다 */
  onRunState(run: RunState): void;
  recoverOnBoot(): Promise<void>;
  stop(): void;
};

/** 위로 오르기·재귀 판정의 깊이 상한 — 고리나 비정상 사슬에서도 끝난다 */
const MAX_HOPS = 32;

const BLOCKED_TEXT: Record<string, string> = {
  pair_not_allowed: "허용하지 않은 짝",
  repeat: "같은 글 반복",
  disabled: "꺼진 에이전트",
  run_limit: "일일 런 한도",
  dm_access: "DM 접근 불가",
};

const isTerminal = (status: Run["status"]) => TERMINAL_STATUSES.has(status);
const isOpen = (d: Delegation) => OPEN_DELEGATION_STATUSES.includes(d.status);

export function createDelegationService(deps: {
  db: Db;
  bus: ServerBus;
  enqueue: GatherEnqueue;
  logger: OrchestratorLogger;
  now?: () => Date;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}): DelegationService {
  const { db, bus, logger } = deps;
  const now = deps.now ?? (() => new Date());
  // 부를 때 고른다 — 시험의 가짜 타이머가 서비스를 만든 뒤에 깔려도 따른다
  const setTimer = (fn: () => void, ms: number) => (deps.setTimer ?? setTimeout)(fn, ms);
  const clearTimer = (h: ReturnType<typeof setTimeout>) => (deps.clearTimer ?? clearTimeout)(h);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const policyOf = (channelId: string) => {
    const row = db
      .select({ relayPolicy: channels.relayPolicy, archivedAt: channels.archivedAt })
      .from(channels)
      .where(eq(channels.id, channelId))
      .get();
    const parsed = RelayPolicy.safeParse(row?.relayPolicy ?? {});
    return {
      policy: parsed.success ? parsed.data : RelayPolicy.parse({}),
      archived: row?.archivedAt != null,
    };
  };

  const emitUpdated = (id: string) => {
    try {
      const m = getMessage(db, id);
      const [message] = m ? hydrateForClient(db, [m]) : [];
      if (message) bus.emit("message.updated", { message });
    } catch (err) {
      logger.error({ err, delegationId: id }, "delegation message emit failed");
    }
  };

  const hasOpenBackground = (runId: string) =>
    db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.backgroundOriginRunId, runId), notInArray(runs.status, [...TERMINAL_STATUSES])))
      .get() !== undefined;

  /**
   * 스펙 「끝났다의 판정」 — 종료 상태이고, 추가 응답 런이 남지 않았고, 그 런이 연 위임이 모두 닫혔고, 그 위임들의 정리 런도 같은
   * 방식으로 끝났을 때
   */
  const runSettled = (runId: string, hops = 0): boolean => {
    if (hops > MAX_HOPS) return true;
    const run = getRun(db, runId);
    if (!run) return true;
    if (!isTerminal(run.status) || hasOpenBackground(run.id)) return false;
    for (const d of delegationsOpenedByRun(db, run.id)) {
      if (isOpen(d)) return false;
      if (d.wakeRunId && !runSettled(d.wakeRunId, hops + 1)) return false;
    }
    return true;
  };
  const memberSettled = (m: DelegationMember) => m.runId === null || runSettled(m.runId);

  /** 그 런 아래(구성원·중첩 정리 런)의 가장 깊은 relayDepth */
  const deepest = (runId: string, hops = 0): number => {
    const run = getRun(db, runId);
    if (!run) return 0;
    let depth = run.relayDepth;
    if (hops > MAX_HOPS) return depth;
    for (const d of delegationsOpenedByRun(db, run.id)) {
      if (d.wakeRunId) depth = Math.max(depth, deepest(d.wakeRunId, hops + 1));
      for (const m of listMembers(db, d.id)) {
        if (m.runId) depth = Math.max(depth, deepest(m.runId, hops + 1));
      }
    }
    return depth;
  };

  /** 스펙 「깨우기」 — 위임 한 번 = 릴레이 한 턴. 아래 런이 하나도 없으면(전부 막힘) 위임자 런 + 1 */
  const wakeDepth = (d: Delegation): number => {
    let depth = (getRun(db, d.delegatorRunId)?.relayDepth ?? 0) + 1;
    for (const m of listMembers(db, d.id)) {
      if (m.runId) depth = Math.max(depth, deepest(m.runId));
    }
    return depth;
  };

  /** 중첩이면 그 런이 연 마지막 위임의 정리 런(다시 중첩이면 그 정리 런) */
  const finalRunOf = (run: Run, hops = 0): Run => {
    if (hops > MAX_HOPS) return run;
    const woken = delegationsOpenedByRun(db, run.id).filter((d) => d.wakeRunId !== null);
    const last = woken.at(-1);
    const wake = last?.wakeRunId ? getRun(db, last.wakeRunId) : undefined;
    return wake ? finalRunOf(wake, hops + 1) : run;
  };

  const lastAgentBody = (runId: string): string | undefined =>
    db
      .select({ bodyMd: messages.bodyMd })
      .from(messages)
      .where(and(eq(messages.runId, runId), eq(messages.kind, "normal")))
      .orderBy(desc(messages.seq))
      .limit(1)
      .get()?.bodyMd;

  const resultOf = (m: DelegationMember, maxRelayTurns: number): ResultMember => {
    const handle = getAgent(db, m.agentId)?.handle ?? m.agentId;
    if (m.runId === null) {
      const reason =
        m.blockedReason === "max_turns"
          ? `릴레이 한도(${maxRelayTurns}턴)`
          : (BLOCKED_TEXT[m.blockedReason ?? ""] ?? m.blockedReason ?? undefined);
      return { handle, state: "blocked", ...(reason ? { reason } : {}) };
    }
    const run = getRun(db, m.runId);
    if (!run) return { handle, state: "error", reason: "런을 찾을 수 없음" };
    if (!runSettled(run.id)) {
      return {
        handle,
        state: "timed_out",
        reason: isTerminal(run.status) ? "아래 일 기다리는 중" : "아직 실행 중",
      };
    }
    const final = finalRunOf(run);
    const body = lastAgentBody(final.id) ?? lastAgentBody(run.id);
    const state = final.status === "done" ? "done" : final.status === "aborted" ? "aborted" : "error";
    const reason = state === "error" ? final.error?.message : undefined;
    return { handle, state, ...(body ? { body } : {}), ...(reason ? { reason } : {}) };
  };

  const disarm = (id: string) => {
    const h = timers.get(id);
    if (h !== undefined) clearTimer(h);
    timers.delete(id);
  };
  const arm = (d: Delegation) => {
    disarm(d.id);
    const ms = Math.max(0, d.deadlineAt.getTime() - now().getTime());
    timers.set(
      d.id,
      setTimer(() => {
        timers.delete(d.id);
        evaluateConversation(d.conversationId);
        const after = getDelegation(db, d.id);
        if (after?.status === "gathering") arm(after);
      }, ms),
    );
  };

  const close = (id: string, patch: Parameters<typeof updateDelegation>[2]) => {
    disarm(id);
    updateDelegation(db, id, { ...patch, closedAt: now() });
    emitUpdated(id);
  };

  /** 정리 런을 관문으로 넣는다 — 이미 summarizing 으로 잡아 둔 뒤라 겹친 재평가가 둘째 깨우기를 만들지 않는다 */
  const sendWake = (d: Delegation, text: string) => {
    const delegator = getRun(db, d.delegatorRunId);
    const plan: RunPlan & { channelId: string; conversationId: string } = {
      agentId: d.delegatorAgentId,
      triggerKind: "gather",
      rootMessageId: delegator?.rootMessageId ?? d.id,
      relayDepth: wakeDepth(d),
      channelId: d.channelId,
      conversationId: d.conversationId,
      ...(d.threadRootId ? { threadRootId: d.threadRootId } : {}),
    };
    const trigger: GatherTrigger = {
      gather: { delegationId: d.id, messageId: d.id, text },
      requestedBy: getRunRequestedBy(db, d.delegatorRunId),
    };
    void (async () => {
      let run: Run | null = null;
      try {
        run = await deps.enqueue(plan, trigger);
      } catch (err) {
        logger.error({ err, delegationId: d.id }, "delegation wake enqueue failed");
      }
      try {
        if (run) {
          updateDelegation(db, d.id, { wakeRunId: run.id });
          emitUpdated(d.id);
        } else {
          close(d.id, { status: "wake_blocked" });
          // 닫힌 위임이 위 위임을 풀 수 있다
          evaluateConversation(d.conversationId);
        }
      } catch (err) {
        logger.error({ err, delegationId: d.id }, "delegation wake record failed");
      }
    })();
  };

  /** 구성원이 모두 루프 보호(max_turns·repeat)에 막혔다 — 아무도 일하지 않았다 */
  const allLoopBlocked = (d: Delegation) =>
    listMembers(db, d.id).every(
      (m) => m.runId === null && (m.blockedReason === "max_turns" || m.blockedReason === "repeat"),
    );

  /**
   * 한도에 막힌 위임은 위임자를 한 번 깨워 막힘을 알린다. 그 정리 런이 다시 위임해 또 막히면 더 깨우지 않는다 — 막힌 위임의 깨우기는
   * 깊이(RA + 1)만 늘 뿐 늘 다시 막혀 끝없이 돈다. 사람은 relay_limit 카드의 이어가기로 잇는다
   */
  const loopsOnLimit = (d: Delegation) => {
    if (!allLoopBlocked(d)) return false;
    const previous = delegationByWakeRun(db, d.delegatorRunId);
    return previous !== undefined && allLoopBlocked(previous);
  };

  const wake = (d: Delegation, timedOut: boolean) => {
    const agent = getAgent(db, d.delegatorAgentId);
    const { policy, archived } = policyOf(d.channelId);
    if (!agent || !isAgentActive(agent) || archived) {
      close(d.id, { status: "no_delegator", ...(timedOut ? { timedOut } : {}) });
      return;
    }
    if (loopsOnLimit(d)) {
      close(d.id, { status: "wake_blocked" });
      return;
    }
    const text = buildResultText({
      delegationMessage: { bodyMd: getMessage(db, d.id)?.bodyMd ?? "" },
      members: listMembers(db, d.id).map((m) => resultOf(m, policy.maxRelayTurns)),
    });
    disarm(d.id);
    const claimed = updateDelegation(db, d.id, {
      status: "summarizing",
      resultText: text,
      ...(timedOut ? { timedOut } : {}),
    });
    emitUpdated(d.id);
    sendWake(claimed, text);
  };

  /** gathering 위임 하나를 잰다 — 상태가 바뀌었으면 true */
  const evaluateGathering = (d: Delegation): boolean => {
    if (getRun(db, d.delegatorRunId)?.status === "aborted") {
      close(d.id, { status: "stopped" });
      return true;
    }
    if (listMembers(db, d.id).every(memberSettled)) {
      wake(d, false);
      return true;
    }
    if (now().getTime() >= d.deadlineAt.getTime()) {
      wake(d, true);
      return true;
    }
    return false;
  };

  /**
   * 그 대화의 열린 위임을 다시 잰다 — 정리 런이 끝난 위임을 먼저 닫고(중첩: 그래야 위 위임이 풀린다), 닫힘이 위 위임을 풀 수 있어
   * 바뀐 것이 없을 때까지 돈다
   */
  function evaluateConversation(conversationId: string) {
    for (const d of listOpenDelegations(db, { conversationId })) {
      if (d.status !== "summarizing" || !d.wakeRunId) continue;
      const wakeRun = getRun(db, d.wakeRunId);
      if (wakeRun && isTerminal(wakeRun.status)) {
        close(d.id, { status: wakeRun.status === "done" ? "done" : "failed" });
      }
    }
    for (let pass = 0; pass <= MAX_HOPS; pass++) {
      let changed = false;
      for (const d of listOpenDelegations(db, { conversationId })) {
        if (d.status === "gathering" && evaluateGathering(d)) changed = true;
      }
      if (!changed) return;
    }
  }

  /**
   * 스펙 「이어지는 런」 — relay_limit 카드의 이어가기로 선 continue 런은, 카드가 가리키는 위임자 런(systemMeta.relay.sourceRunId)이 연
   * 모으는 중 위임에서 그 에이전트가 루프 보호(max_turns·repeat)로 막힌 칸을 갈아 끼운다. 여럿이면 가장 늦은 위임. 끼웠으면 true
   */
  const fillBlockedSlot = (runId: string): boolean => {
    const run = getRun(db, runId);
    if (run?.triggerKind !== "continue" || run.triggerInteractionId === undefined) return false;
    const cardId = db
      .select({ messageId: componentInteractions.messageId })
      .from(componentInteractions)
      .where(eq(componentInteractions.id, run.triggerInteractionId))
      .get()?.messageId;
    const relay = cardId === undefined ? undefined : getMessage(db, cardId)?.systemMeta?.relay;
    if (!relay || relay.toAgentId !== run.agentId) return false;
    for (const d of delegationsOpenedByRun(db, relay.sourceRunId).reverse()) {
      if (d.status !== "gathering") continue;
      const slot = listMembers(db, d.id).find(
        (m) =>
          m.runId === null &&
          m.agentId === run.agentId &&
          (m.blockedReason === "max_turns" || m.blockedReason === "repeat"),
      );
      if (!slot) continue;
      replaceMemberRun(db, d.id, slot.position, run.id);
      emitUpdated(d.id);
      return true;
    }
    return false;
  };

  const guarded = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (err) {
      logger.error({ err }, what);
    }
  };

  return {
    onRouted({ message, sourceRun, runs: memberRuns, blocked }) {
      guarded("delegation create failed", () => {
        const members = [
          ...memberRuns.map((r) => ({ agentId: r.agentId, runId: r.id, blockedReason: null })),
          ...blocked.map((b) => ({ agentId: b.agentId, runId: null, blockedReason: b.reason })),
        ];
        if (members.length === 0 || getDelegation(db, message.id)) return;
        const minutes =
          policyOf(message.channelId).policy.gatherTimeoutMinutes ?? DEFAULT_GATHER_TIMEOUT_MINUTES;
        const createdAt = now();
        const d = insertDelegation(
          db,
          {
            id: message.id,
            channelId: message.channelId,
            conversationId: message.conversationId,
            threadRootId: message.threadRootId ?? null,
            delegatorAgentId: sourceRun.agentId,
            delegatorRunId: sourceRun.id,
            deadlineAt: new Date(createdAt.getTime() + minutes * 60_000),
            createdAt,
          },
          members.map((m, position) => ({ ...m, position })),
        );
        emitUpdated(d.id);
        evaluateConversation(d.conversationId);
        const after = getDelegation(db, d.id);
        if (after?.status === "gathering") arm(after);
      });
    },

    suppressesRelay(sourceRun, targetAgentId) {
      const queue = [sourceRun.id];
      const seen = new Set<string>();
      for (let hops = 0; queue.length > 0 && hops <= MAX_HOPS; hops++) {
        const id = queue.shift() as string;
        if (seen.has(id)) continue;
        seen.add(id);
        for (const d of delegationsOfMemberRun(db, id)) {
          if (d.status === "gathering" && d.delegatorAgentId === targetAgentId) return true;
          queue.push(d.delegatorRunId);
        }
        const woken = delegationByWakeRun(db, id);
        if (woken) queue.push(woken.delegatorRunId);
        const run = id === sourceRun.id ? sourceRun : getRun(db, id);
        if (run?.backgroundOriginRunId) queue.push(run.backgroundOriginRunId);
        if (run?.parentRunId) queue.push(run.parentRunId);
      }
      return false;
    },

    onRunState(run) {
      guarded("delegation run state failed", () => {
        if (run.status === "queued" && !run.parentRunId && fillBlockedSlot(run.id)) return;
        if (run.status === "queued" && run.parentRunId) {
          const parentRunId = run.parentRunId;
          for (const d of delegationsOfMemberRun(db, parentRunId)) {
            if (d.status !== "gathering") continue;
            const slot = listMembers(db, d.id).find((m) => m.runId === parentRunId);
            if (!slot) continue;
            replaceMemberRun(db, d.id, slot.position, run.id);
            emitUpdated(d.id);
          }
          return;
        }
        if (isTerminal(run.status)) evaluateConversation(run.conversationId);
      });
    },

    async recoverOnBoot() {
      const open = listOpenDelegations(db);
      for (const d of open) {
        // 깨우기를 잡아 둔 채 꺼졌다 — 런이 기록되지 않았으니 같은 본문으로 다시 넣는다
        if (d.status === "summarizing" && !d.wakeRunId && d.resultText !== null) {
          guarded("delegation wake resend failed", () => sendWake(d, d.resultText as string));
        }
      }
      for (const conversationId of new Set(open.map((d) => d.conversationId))) {
        guarded("delegation recover failed", () => evaluateConversation(conversationId));
      }
      for (const d of listOpenDelegations(db)) {
        if (d.status === "gathering") arm(d);
      }
    },

    stop() {
      for (const h of timers.values()) clearTimer(h);
      timers.clear();
    },
  };
}
