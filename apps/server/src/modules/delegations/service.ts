import { everyAsync, mapAsync } from "../../async";
import { type Message, RelayPolicy, type Run, type RunState } from "@dodok/shared";
import { and, desc, eq } from "drizzle-orm";
import { type Db, one } from "../../db/client";
import { channels, componentInteractions, messages } from "../../db/schema";
import type { ServerBus } from "../../realtime/bus";
import { getAgent, isAgentActive } from "../agents/service";
import { getConversation } from "../conversations/store";
import { getMessage, hydrateForClient } from "../messages/service";
import type { RunPlan } from "../router/decide";
import type { EnqueueTrigger, OrchestratorLogger } from "../runs/orchestrator";
import { DELETED_MESSAGE_TEXT } from "../runs/context";
import { getRun, getRunRequestedBy } from "../runs/store";
import { subsessionStateOf } from "../subsessions/store";
import { buildResultText, type ResultMember } from "./result";
import {
  isOpen,
  isTerminal,
  MAX_HOPS,
  memberSettled as memberSettledIn,
  runSettled as runSettledIn,
} from "./summary";

export { delegationSummary } from "./summary";
import {
  type Delegation,
  type DelegationMember,
  delegationByWakeRun,
  delegationsOfMemberRun,
  delegationsOfSubsession,
  delegationsOpenedByRun,
  getDelegation,
  insertDelegation,
  listMembers,
  listOpenDelegations,
  type NewMember,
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
  }): Promise<void>;
  /**
   * 서브세션 서비스가 서브세션을 연 뒤(서브세션 스펙 「열기 — 에이전트」) — 위임 id 는 앵커 글 id, 구성원은 서브세션 칸(+막힘 칸).
   * 라우터 경로와 달리 실패를 삼키지 않는다(부른 제어 도구가 실패를 받는다)
   */
  openSubsessionDelegation(input: {
    anchor: Message;
    sourceRun: Run;
    subsessionIds: { agentId: string; conversationId: string }[];
    blocked: { agentId: string; reason: string }[];
  }): Promise<void>;
  /**
   * 서브세션이 닫힌 뒤 — 그 서브세션을 구성원으로 둔 모으는 중 위임을 다시 잰다. 그런 위임이 없으면(이미 정리로 넘어갔거나 닫힘, 사람이 연
   * 서브세션) delegationOpen 이 false — 서브세션 서비스가 본 세션에 결과 시스템 글을 쓴다
   */
  onSubsessionClosed(conversationId: string): Promise<{ delegationOpen: boolean }>;
  /** 「지금까지로 정리」 — 모으는 중이면 그 시점 결과로 곧장 깨운다(시간 초과와 같은 길). 누른 사람을 남긴다. 그 밖이면 아무것도 안 한다 */
  gatherNow(delegationId: string, byUserId: string): Promise<void>;
  /** 열린 위임을 깨우지 않고 stopped 로 닫는다 — 큐에 선 정리 런도 멈춘다(부모 세션 연쇄 닫기) */
  closeWithoutWake(delegationId: string): Promise<void>;
  /** 이 글(sourceRun 의 글)이 targetAgentId 를 부른 것을 억제할까 — sourceRun 이 target 이 연 열린 위임의 아래에 있으면 true */
  suppressesRelay(sourceRun: Run, targetAgentId: string): Promise<boolean>;
  /** run.state 구독자 — 종료면 그 대화의 열린 위임을 다시 잰다. queued 이고 parentRunId 가 구성원이면 칸을 갈아 끼운다 */
  onRunState(run: RunState): Promise<void>;
  recoverOnBoot(): Promise<void>;
  stop(): void;
};

const BLOCKED_TEXT: Record<string, string> = {
  pair_not_allowed: "허용하지 않은 짝",
  repeat: "같은 글 반복",
  disabled: "꺼진 에이전트",
  run_limit: "일일 실행 한도",
  dm_access: "DM 접근 불가",
  not_member: "이 세션의 에이전트가 아님",
  open_failed: "서브세션을 열지 못함",
};

export function createDelegationService(deps: {
  db: Db;
  workspaceId: string;
  bus: ServerBus;
  enqueue: GatherEnqueue;
  /** 오케스트레이터의 abort — 위임자 런을 중지하면 아직 큐에 있는 깨우기 런을 멈춘다(스펙 「사람이 중지할 때」) */
  abortRun: (runId: string) => Promise<void>;
  /** 정리 런이 서지 못했거나 곧바로 끝났다 — 그 대화에는 이것을 알리는 run.state 가 없다 */
  onIdle?: (conversationId: string) => Promise<void>;
  logger: OrchestratorLogger;
  now?: () => Date;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}): DelegationService {
  const { db, bus, logger, workspaceId } = deps;
  const now = deps.now ?? (() => new Date());
  // 부를 때 고른다 — 시험의 가짜 타이머가 서비스를 만든 뒤에 깔려도 따른다
  const setTimer = (fn: () => void, ms: number) => (deps.setTimer ?? setTimeout)(fn, ms);
  const clearTimer = (h: ReturnType<typeof setTimeout>) => (deps.clearTimer ?? clearTimeout)(h);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const policyOf = async (channelId: string) => {
    const row = await one(
      db
        .select({ relayPolicy: channels.relayPolicy, archivedAt: channels.archivedAt })
        .from(channels)
        .where(eq(channels.id, channelId)),
    );
    const parsed = RelayPolicy.safeParse(row?.relayPolicy ?? {});
    return {
      policy: parsed.success ? parsed.data : RelayPolicy.parse({}),
      archived: row?.archivedAt != null,
    };
  };

  const emitUpdated = async (id: string) => {
    try {
      const m = await getMessage(db, id);
      const [message] = m ? await hydrateForClient(db, [m]) : [];
      if (message) await bus.emit("message.updated", { message });
    } catch (err) {
      logger.error({ err, delegationId: id }, "delegation message emit failed");
    }
  };

  const runSettled = async (runId: string) => runSettledIn(db, runId);
  const memberSettled = async (m: DelegationMember) => memberSettledIn(db, m);

  /** 그 런 아래(구성원·중첩 정리 런)의 가장 깊은 relayDepth */
  const deepest = async (runId: string, hops = 0): Promise<number> => {
    const run = await getRun(db, runId);
    if (!run) return 0;
    let depth = run.relayDepth;
    if (hops > MAX_HOPS) return depth;
    for (const d of await delegationsOpenedByRun(db, run.id)) {
      if (d.wakeRunId) depth = Math.max(depth, await deepest(d.wakeRunId, hops + 1));
      for (const m of await listMembers(db, d.id)) {
        if (m.runId) depth = Math.max(depth, await deepest(m.runId, hops + 1));
      }
    }
    return depth;
  };

  /** 스펙 「깨우기」 — 위임 한 번 = 릴레이 한 턴. 아래 런이 하나도 없으면(전부 막힘) 위임자 런 + 1 */
  const wakeDepth = async (d: Delegation): Promise<number> => {
    let depth = ((await getRun(db, d.delegatorRunId))?.relayDepth ?? 0) + 1;
    for (const m of await listMembers(db, d.id)) {
      if (m.runId) depth = Math.max(depth, await deepest(m.runId));
    }
    return depth;
  };

  /** 중첩이면 그 런이 연 마지막 위임의 정리 런(다시 중첩이면 그 정리 런) */
  const finalRunOf = async (run: Run, hops = 0): Promise<Run> => {
    if (hops > MAX_HOPS) return run;
    const woken = (await delegationsOpenedByRun(db, run.id)).filter((d) => d.wakeRunId !== null);
    const last = woken.at(-1);
    const wake = last?.wakeRunId ? await getRun(db, last.wakeRunId) : undefined;
    return wake ? await finalRunOf(wake, hops + 1) : run;
  };

  /** 그 런의 마지막 답 — 지워졌으면 에이전트 쪽 다른 자리처럼 「(삭제된 메시지)」(메시지 수정·삭제 스펙 5.4) */
  const lastAgentBody = async (runId: string): Promise<string | undefined> => {
    const row = await one(
      db
        .select({ bodyMd: messages.bodyMd, deletedAt: messages.deletedAt })
        .from(messages)
        .where(and(eq(messages.runId, runId), eq(messages.kind, "normal")))
        .orderBy(desc(messages.seq))
        .limit(1),
    );
    return row?.deletedAt ? DELETED_MESSAGE_TEXT : row?.bodyMd;
  };

  /** 서브세션 칸 — 닫혔으면 그 결과, 아니면(「지금까지로 정리」·마감) 확인 필요 또는 진행 중 */
  const subsessionResultOf = async (handle: string, conversationId: string): Promise<ResultMember> => {
    const c = await getConversation(db, conversationId);
    if (!c) return { handle, state: "error", reason: "서브세션을 찾을 수 없음" };
    if (c.closedAt !== undefined) {
      const body = c.subsession?.resultText;
      return { handle, state: "closed", subsessionTitle: c.title, ...(body ? { body } : {}) };
    }
    const reason = (await subsessionStateOf(db, c)) === "needs_attention" ? "확인 필요" : "진행 중";
    return { handle, state: "timed_out", subsessionTitle: c.title, reason };
  };

  const resultOf = async (m: DelegationMember, maxRelayTurns: number): Promise<ResultMember> => {
    const handle = (await getAgent(db, m.agentId))?.handle ?? m.agentId;
    if (m.subsessionId !== null) return subsessionResultOf(handle, m.subsessionId);
    if (m.runId === null) {
      const reason =
        m.blockedReason === "max_turns"
          ? `릴레이 한도(${maxRelayTurns}턴)`
          : (BLOCKED_TEXT[m.blockedReason ?? ""] ?? m.blockedReason ?? undefined);
      return { handle, state: "blocked", ...(reason ? { reason } : {}) };
    }
    const run = await getRun(db, m.runId);
    if (!run) return { handle, state: "error", reason: "실행을 찾을 수 없음" };
    if (!(await runSettled(run.id))) {
      return {
        handle,
        state: "timed_out",
        reason: isTerminal(run.status) ? "아래 일 기다리는 중" : "아직 실행 중",
      };
    }
    const final = await finalRunOf(run);
    const body = (await lastAgentBody(final.id)) ?? (await lastAgentBody(run.id));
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
    // 마감 없는 위임은 타이머를 걸지 않는다 — 구성원이 모두 끝나거나 사람이 「지금까지로 정리」를 눌러야 깨운다
    if (d.deadlineAt === null) return;
    const ms = Math.max(0, d.deadlineAt.getTime() - now().getTime());
    timers.set(
      d.id,
      setTimer(() => {
        timers.delete(d.id);
        db.later(
          async () => {
            await evaluateConversation(d.conversationId);
            const after = await getDelegation(db, d.id);
            if (after?.status === "gathering") arm(after);
          },
          (err) => logger.error({ err, delegationId: d.id }, "delegation deadline failed"),
        );
      }, ms),
    );
  };

  const close = async (id: string, patch: Parameters<typeof updateDelegation>[2]) => {
    disarm(id);
    await updateDelegation(db, id, { ...patch, closedAt: now() });
    await emitUpdated(id);
  };

  /**
   * 스펙 「사람이 중지할 때」 — 위임자 런이 중지됐는데 깨우기 런이 아직 세션 큐에서 그 뒤에 서 있으면(구성원이 위임자보다 먼저 끝난 경우)
   * 위임을 stopped 로 닫고 그 런을 멈춘다. 닫기를 먼저 한다 — 멈춘 런의 종료가 위임을 failed 로 닫지 않게. 이미 돌기 시작한 깨우기
   * 런은 건드리지 않는다. 멈췄으면 true
   */
  const stopQueuedWake = async (d: Delegation): Promise<boolean> => {
    if (d.status !== "summarizing" || !d.wakeRunId) return false;
    if ((await getRun(db, d.delegatorRunId))?.status !== "aborted") return false;
    const wakeRunId = d.wakeRunId;
    if ((await getRun(db, wakeRunId))?.status !== "queued") return false;
    await close(d.id, { status: "stopped" });
    db.detached(() => deps.abortRun(wakeRunId)).catch((err: unknown) => {
      logger.error({ err, delegationId: d.id, runId: wakeRunId }, "delegation wake abort failed");
    });
    return true;
  };

  /**
   * 정리 런을 관문으로 넣는다 — 이미 summarizing 으로 잡아 둔 뒤라 겹친 재평가가 둘째 깨우기를 만들지 않는다. 지금 구역에 바로 이어 띄우고
   * 기다리지 않는다: 안에서 기다리면 끝의 재평가가 부른 쪽의 반복 안에서 돌아, 그 반복이 쥔 낡은 목록이 같은 위임을 또 깨운다
   */
  const sendWake = (d: Delegation, text: string) => {
    db.follow(() => db.section(() => enqueueWake(d, text))).catch((err: unknown) => {
      logger.error({ err, delegationId: d.id }, "delegation wake failed");
    });
  };

  const enqueueWake = async (d: Delegation, text: string) => {
    const delegator = await getRun(db, d.delegatorRunId);
    const plan: RunPlan & { channelId: string; conversationId: string } = {
      agentId: d.delegatorAgentId,
      triggerKind: "gather",
      rootMessageId: delegator?.rootMessageId ?? d.id,
      relayDepth: await wakeDepth(d),
      channelId: d.channelId,
      conversationId: d.conversationId,
      ...(d.threadRootId ? { threadRootId: d.threadRootId } : {}),
    };
    const trigger: GatherTrigger = {
      gather: { delegationId: d.id, messageId: d.id, text },
      requestedBy: await getRunRequestedBy(db, d.delegatorRunId),
    };
    let run: Run | null = null;
    try {
      run = await deps.enqueue(plan, trigger);
    } catch (err) {
      logger.error({ err, delegationId: d.id }, "delegation wake enqueue failed");
    }
    try {
      // enqueue 를 기다리는 사이 깨우지 않고 닫혔다(closeWithoutWake — 부모 세션 연쇄 닫기) — 선 런은 멈추고 닫힌 상태를 덮지 않는다
      if ((await getDelegation(db, d.id))?.status !== "summarizing") {
        if (run) {
          const stray = run.id;
          db.detached(() => deps.abortRun(stray)).catch((err: unknown) => {
            logger.error({ err, delegationId: d.id, runId: stray }, "delegation wake abort failed");
          });
        }
        return;
      }
      if (run) {
        const recorded = await updateDelegation(db, d.id, { wakeRunId: run.id });
        await emitUpdated(d.id);
        // enqueue 를 기다리는 사이 위임자 런이 중지됐을 수 있다
        await stopQueuedWake(recorded);
        // 관문이 enqueue 안에서 런을 곧바로 끝냈으면(러너 끊김·ADAPTER_UNAVAILABLE) 그 종료 run.state 는 wakeRunId 가 비어 있을 때
        // 지나갔다 — 여기서 다시 재지 않으면 위임이 summarizing 에 갇히고 위 위임도 마감까지 막힌다
        await evaluateConversation(d.conversationId);
      } else {
        await close(d.id, { status: "wake_blocked" });
        // 닫힌 위임이 위 위임을 풀 수 있다
        await evaluateConversation(d.conversationId);
      }
      await deps.onIdle?.(d.conversationId);
    } catch (err) {
      logger.error({ err, delegationId: d.id }, "delegation wake record failed");
    }
  };

  /** 구성원이 모두 처음부터 막혔다(막힘 사유는 무엇이든) — 아무도 일하지 않았다. 서브세션 칸은 막힘이 아니다 */
  const allBlocked = async (d: Delegation) =>
    (await listMembers(db, d.id)).every((m) => m.blockedReason !== null);

  /**
   * 전부 막힌 위임은 위임자를 한 번 깨워 막힘을 알린다(스펙 「위임과 구성원」). 그 정리 런이 다시 위임해 또 전부 막히면 더 깨우지 않는다 —
   * 막힌 위임의 깨우기는 깊이(RA + 1)만 늘 뿐 같은 한도·허용 목록에 늘 다시 막혀 끝없이 돈다. 사람은 카드의 이어가기·멘션으로 잇는다
   */
  const loopsOnBlocked = async (d: Delegation) => {
    if (!(await allBlocked(d))) return false;
    const previous = await delegationByWakeRun(db, d.delegatorRunId);
    return previous !== undefined && (await allBlocked(previous));
  };

  /**
   * 위임을 연 대화가 이미 닫혔으면 깨우지 않고 stopped 로 닫는다 — 닫힌 대화(연쇄로 닫힌 서브세션 등)에 정리 런이 서지 않게. 닫았으면 true
   */
  const stopIfConversationClosed = async (d: Delegation, timedOut = false): Promise<boolean> => {
    if ((await getConversation(db, d.conversationId))?.closedAt === undefined) return false;
    await close(d.id, { status: "stopped", ...(timedOut ? { timedOut } : {}) });
    return true;
  };

  const wake = async (d: Delegation, timedOut: boolean) => {
    if (await stopIfConversationClosed(d, timedOut)) return;
    const agent = await getAgent(db, d.delegatorAgentId);
    const { policy, archived } = await policyOf(d.channelId);
    if (!agent || !isAgentActive(agent) || archived) {
      await close(d.id, { status: "no_delegator", ...(timedOut ? { timedOut } : {}) });
      await deps.onIdle?.(d.conversationId);
      return;
    }
    if (await loopsOnBlocked(d)) {
      await close(d.id, { status: "wake_blocked" });
      await deps.onIdle?.(d.conversationId);
      return;
    }
    const text = buildResultText({
      delegationMessage: { bodyMd: (await getMessage(db, d.id))?.bodyMd ?? "" },
      members: await mapAsync(await listMembers(db, d.id), async (m) => resultOf(m, policy.maxRelayTurns)),
    });
    disarm(d.id);
    const claimed = await updateDelegation(db, d.id, {
      status: "summarizing",
      resultText: text,
      ...(timedOut ? { timedOut } : {}),
    });
    await emitUpdated(d.id);
    sendWake(claimed, text);
  };

  /** gathering 위임 하나를 잰다 — 상태가 바뀌었으면 true */
  const evaluateGathering = async (d: Delegation): Promise<boolean> => {
    if ((await getRun(db, d.delegatorRunId))?.status === "aborted") {
      await close(d.id, { status: "stopped" });
      return true;
    }
    if (await everyAsync(await listMembers(db, d.id), memberSettled)) {
      await wake(d, false);
      return true;
    }
    if (d.deadlineAt !== null && now().getTime() >= d.deadlineAt.getTime()) {
      await wake(d, true);
      return true;
    }
    return false;
  };

  /**
   * 그 대화의 열린 위임을 다시 잰다 — 정리 런이 끝난 위임을 먼저 닫고(중첩: 그래야 위 위임이 풀린다), 닫힘이 위 위임을 풀 수 있어
   * 바뀐 것이 없을 때까지 돈다
   */
  async function evaluateConversation(conversationId: string) {
    for (const d of await listOpenDelegations(db, { conversationId })) {
      if (d.status !== "summarizing" || !d.wakeRunId) continue;
      const wakeRun = await getRun(db, d.wakeRunId);
      if (wakeRun && isTerminal(wakeRun.status)) {
        await close(d.id, { status: wakeRun.status === "done" ? "done" : "failed" });
      }
    }
    for (let pass = 0; pass <= MAX_HOPS; pass++) {
      let changed = false;
      for (const d of await listOpenDelegations(db, { conversationId })) {
        if (d.status === "gathering" && (await evaluateGathering(d))) changed = true;
      }
      if (!changed) return;
    }
  }

  /**
   * 스펙 「이어지는 런」 — relay_limit 카드의 이어가기로 선 continue 런은, 카드가 가리키는 위임자 런(systemMeta.relay.sourceRunId)이 연
   * 모으는 중 위임에서 그 에이전트가 루프 보호(max_turns·repeat)로 막힌 칸을 갈아 끼운다. 여럿이면 가장 늦은 위임. 끼웠으면 true
   */
  const fillBlockedSlot = async (runId: string): Promise<boolean> => {
    const run = await getRun(db, runId);
    if (run?.triggerKind !== "continue" || run.triggerInteractionId === undefined) return false;
    const cardId = (
      await one(
        db
          .select({ messageId: componentInteractions.messageId })
          .from(componentInteractions)
          .where(eq(componentInteractions.id, run.triggerInteractionId)),
      )
    )?.messageId;
    const relay = cardId === undefined ? undefined : (await getMessage(db, cardId))?.systemMeta?.relay;
    if (!relay || relay.toAgentId !== run.agentId) return false;
    for (const d of (await delegationsOpenedByRun(db, relay.sourceRunId)).reverse()) {
      if (d.status !== "gathering") continue;
      const slot = (await listMembers(db, d.id)).find(
        (m) =>
          m.runId === null &&
          m.agentId === run.agentId &&
          (m.blockedReason === "max_turns" || m.blockedReason === "repeat"),
      );
      if (!slot) continue;
      await replaceMemberRun(db, d.id, slot.position, run.id);
      await emitUpdated(d.id);
      return true;
    }
    return false;
  };

  /** 채널 정책의 모아 받기 시간 — 없으면 마감 없음(null, 서브세션 스펙 「시간 초과」) */
  const deadlineFor = async (channelId: string, createdAt: Date): Promise<Date | null> => {
    const minutes = (await policyOf(channelId)).policy.gatherTimeoutMinutes;
    return minutes === undefined ? null : new Date(createdAt.getTime() + minutes * 60_000);
  };

  /** 위임 글 M 으로 위임을 만들고 곧바로 잰다(전부 막힘이면 바로 깨운다) — 이미 있거나 구성원이 없으면 아무것도 안 한다 */
  const createDelegation = async (
    message: Message,
    sourceRun: Run,
    members: Omit<NewMember, "position">[],
  ) => {
    if (members.length === 0 || (await getDelegation(db, message.id))) return;
    const createdAt = now();
    const d = await insertDelegation(
      db,
      {
        id: message.id,
        channelId: message.channelId,
        conversationId: message.conversationId,
        threadRootId: message.threadRootId ?? null,
        delegatorAgentId: sourceRun.agentId,
        delegatorRunId: sourceRun.id,
        deadlineAt: await deadlineFor(message.channelId, createdAt),
        createdAt,
      },
      members.map((m, position) => ({ ...m, position })),
    );
    await emitUpdated(d.id);
    await evaluateConversation(d.conversationId);
    const after = await getDelegation(db, d.id);
    if (after?.status === "gathering") arm(after);
  };

  const guarded = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      logger.error({ err }, what);
    }
  };

  return {
    async onRouted({ message, sourceRun, runs: memberRuns, blocked }) {
      await guarded("delegation create failed", async () => {
        await createDelegation(message, sourceRun, [
          ...memberRuns.map((r) => ({ agentId: r.agentId, runId: r.id, blockedReason: null })),
          ...blocked.map((b) => ({ agentId: b.agentId, runId: null, blockedReason: b.reason })),
        ]);
      });
    },

    async openSubsessionDelegation({ anchor, sourceRun, subsessionIds, blocked }) {
      await createDelegation(anchor, sourceRun, [
        ...subsessionIds.map((x) => ({
          agentId: x.agentId,
          runId: null,
          subsessionId: x.conversationId,
          blockedReason: null,
        })),
        ...blocked.map((b) => ({ agentId: b.agentId, runId: null, blockedReason: b.reason })),
      ]);
    },

    async onSubsessionClosed(conversationId) {
      let delegationOpen = false;
      await guarded("delegation subsession close failed", async () => {
        for (const d of await delegationsOfSubsession(db, conversationId)) {
          if (d.status !== "gathering") continue;
          delegationOpen = true;
          // 끝난 칸 수가 바뀌었다 — 깨우기로 넘어가지 않아도 상태 줄을 갈아 끼운다
          await emitUpdated(d.id);
          await evaluateConversation(d.conversationId);
        }
      });
      return { delegationOpen };
    },

    async gatherNow(delegationId, byUserId) {
      await guarded("delegation gather now failed", async () => {
        const d = await getDelegation(db, delegationId);
        if (d?.status !== "gathering") return;
        if ((await getRun(db, d.delegatorRunId))?.status === "aborted") {
          await close(d.id, { status: "stopped" });
          return;
        }
        await wake(await updateDelegation(db, d.id, { gatheredBy: byUserId }), false);
      });
    },

    async closeWithoutWake(delegationId) {
      const d = await getDelegation(db, delegationId);
      if (!d || !isOpen(d)) return;
      await close(d.id, { status: "stopped" });
      const wakeRunId = d.wakeRunId;
      if (wakeRunId === null) return;
      const wakeRun = await getRun(db, wakeRunId);
      if (!wakeRun || isTerminal(wakeRun.status)) return;
      db.detached(() => deps.abortRun(wakeRunId)).catch((err: unknown) => {
        logger.error({ err, delegationId: d.id, runId: wakeRunId }, "delegation wake abort failed");
      });
    },

    async suppressesRelay(sourceRun, targetAgentId) {
      const queue = [sourceRun.id];
      const seen = new Set<string>();
      for (let hops = 0; queue.length > 0 && hops <= MAX_HOPS; hops++) {
        const id = queue.shift() as string;
        if (seen.has(id)) continue;
        seen.add(id);
        for (const d of await delegationsOfMemberRun(db, id)) {
          if (d.status === "gathering" && d.delegatorAgentId === targetAgentId) return true;
          queue.push(d.delegatorRunId);
        }
        const woken = await delegationByWakeRun(db, id);
        if (woken) queue.push(woken.delegatorRunId);
        const run = id === sourceRun.id ? sourceRun : await getRun(db, id);
        if (run?.backgroundOriginRunId) queue.push(run.backgroundOriginRunId);
        if (run?.parentRunId) queue.push(run.parentRunId);
      }
      return false;
    },

    async onRunState(run) {
      await guarded("delegation run state failed", async () => {
        if (run.status === "queued" && !run.parentRunId && (await fillBlockedSlot(run.id))) return;
        if (run.status === "queued" && run.parentRunId) {
          const parentRunId = run.parentRunId;
          for (const d of await delegationsOfMemberRun(db, parentRunId)) {
            if (d.status !== "gathering") continue;
            const slot = (await listMembers(db, d.id)).find((m) => m.runId === parentRunId);
            if (!slot) continue;
            await replaceMemberRun(db, d.id, slot.position, run.id);
            await emitUpdated(d.id);
          }
          return;
        }
        if (run.status === "aborted") {
          for (const d of await delegationsOpenedByRun(db, run.id)) await stopQueuedWake(d);
        }
        if (isTerminal(run.status)) await evaluateConversation(run.conversationId);
      });
    },

    async recoverOnBoot() {
      return db.section(async () => {
        const open = await listOpenDelegations(db, { workspaceId });
        for (const d of open) {
          // 깨우기를 잡아 둔 채 꺼졌다 — 런이 기록되지 않았으니 같은 본문으로 다시 넣는다
          if (d.status === "summarizing" && !d.wakeRunId && d.resultText !== null) {
            await guarded("delegation wake resend failed", async () => {
              if (!(await stopIfConversationClosed(d))) sendWake(d, d.resultText as string);
            });
          }
        }
        for (const conversationId of new Set(open.map((d) => d.conversationId))) {
          await guarded("delegation recover failed", async () => evaluateConversation(conversationId));
        }
        for (const d of await listOpenDelegations(db, { workspaceId })) {
          if (d.status === "gathering") arm(d);
        }
      });
    },

    stop() {
      for (const h of timers.values()) clearTimer(h);
      timers.clear();
    },
  };
}
