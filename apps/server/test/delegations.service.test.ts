import { released } from "../src/db/section";
import { one } from "../src/db/client";
import { mapAsync } from "../src/async";
import type { Message, Run, RunStatus } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agents, channels, componentInteractions, messages } from "../src/db/schema";
import { buildResultText, type ResultMember } from "../src/modules/delegations/result";
import {
  createDelegationService,
  type DelegationService,
  type GatherTrigger,
} from "../src/modules/delegations/service";
import { delegationSummary } from "../src/modules/delegations/summary";
import { getDelegation, listMembers, updateDelegation } from "../src/modules/delegations/store";
import { finalizeClose, insertSubsession } from "../src/modules/subsessions/store";
import { createAgentMessage, createSystemMessage } from "../src/modules/messages/service";
import type { OrchestratorLogger } from "../src/modules/runs/orchestrator";
import { getRun, insertRun, toRunState, updateRun } from "../src/modules/runs/store";
import type { RunPlan } from "../src/modules/router/decide";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb, quiet } from "./helpers/db";
import { seedChannelWithAgent } from "./helpers/seed";

const silent = { debug() {}, info() {}, warn() {}, error() {} } as unknown as OrchestratorLogger;
// 가짜 시계를 깔아도 돌게 불러올 때의 것을 쥔다
/** 이어 띄운 구역까지 끝나게 — 마이크로태스크를 다 비운다 */

type EnqueueCall = { plan: RunPlan & { channelId: string; conversationId: string }; trigger: GatherTrigger };

async function setup(opts: { gateBlocks?: boolean; now?: () => Date; gatherTimeoutMinutes?: number } = {}) {
  const db = await newTestDb();
  const bus = new ServerBus();
  const seed = await seedChannelWithAgent(db, { agentHandle: "guideline" });
  if (opts.gatherTimeoutMinutes !== undefined) {
    await db
      .update(channels)
      .set({
        relayPolicy: { maxRelayTurns: 4, allowPairs: "all", gatherTimeoutMinutes: opts.gatherTimeoutMinutes },
      })
      .where(eq(channels.id, seed.channelId));
  }
  const a = await one(db.select().from(agents).where(eq(agents.id, seed.agentId)));
  if (!a) throw new Error("no agent");
  const addAgent = async (handle: string) => {
    const id = uuid();
    await db.insert(agents).values({
      id,
      workspaceId: seed.workspaceId,
      provider: "openclaw",
      providerAgentId: handle,
      handle,
      name: handle,
      createdAt: new Date(),
      gatewayId: a.gatewayId,
    });
    return id;
  };
  const A = seed.agentId;
  const B = await addAgent("fin");
  const C = await addAgent("dev");
  const rootMessageId = uuid();
  const calls: EnqueueCall[] = [];
  const enqueue = vi.fn(async (plan: EnqueueCall["plan"], trigger: GatherTrigger) => {
    calls.push({ plan, trigger });
    if (opts.gateBlocks) return null;
    return insertRun(db, {
      ...plan,
      triggerMessageId: trigger.gather.messageId,
      sessionKey: `k:${plan.agentId}`,
      createdAt: new Date(),
    });
  });
  const abortRun = vi.fn(async (_runId: string) => {});
  const updated: string[] = [];
  bus.on("message.updated", ({ message }) => updated.push(message.id));
  const make = (): DelegationService =>
    createDelegationService({
      db,
      workspaceId: seed.workspaceId,
      bus,
      enqueue,
      abortRun,
      logger: silent,
      ...(opts.now ? { now: opts.now } : {}),
    });
  const svc = make();

  const run = async (
    agentId: string,
    o: { depth?: number; trigger?: string; parentRunId?: string; backgroundOriginRunId?: string } = {},
  ): Promise<Run> =>
    insertRun(db, {
      channelId: seed.channelId,
      conversationId: seed.conversationId,
      agentId,
      triggerKind: o.backgroundOriginRunId ? "background" : o.depth ? "relay" : "mention",
      triggerMessageId: o.trigger,
      rootMessageId,
      relayDepth: o.depth ?? 0,
      parentRunId: o.parentRunId,
      backgroundOriginRunId: o.backgroundOriginRunId,
      sessionKey: `k:${agentId}`,
      createdAt: new Date(),
    });
  const say = async (agentId: string, r: Run, body: string): Promise<Message> =>
    createAgentMessage(db, bus, {
      conversationId: seed.conversationId,
      agentId,
      runId: r.id,
      externalId: uuid(),
      bodyMd: body,
    });
  const end = async (
    s: DelegationService,
    r: Run,
    status: RunStatus = "done",
    message?: string,
  ): Promise<Run> => {
    const next = await updateRun(db, r.id, {
      status,
      endedAt: new Date(),
      ...(message ? { error: { code: "X", message } } : {}),
    });
    await s.onRunState(toRunState(next));
    return next;
  };
  /** A 의 런 RA 가 글 M 으로 targets 를 부른다 — 구성원 런을 만들어 돌려준다 */
  const delegate = async (
    s: DelegationService,
    from: Run,
    targets: string[],
    blocked: { agentId: string; reason: string }[] = [],
  ) => {
    const m = await say(from.agentId, from, `맡긴 일 ${targets.length}건\n둘째 줄`);
    const runs = await mapAsync(targets, async (t) => run(t, { depth: from.relayDepth + 1, trigger: m.id }));
    await s.onRouted({ message: m, sourceRun: from, runs, blocked });
    return { m, runs };
  };
  /** 본 세션 아래 서브세션 하나 — 맡은 에이전트 target, 위임자 A */
  const subsession = async (target: string, title: string) =>
    insertSubsession(db, {
      id: uuid(),
      channelId: seed.channelId,
      parentConversationId: seed.conversationId,
      originMessageId: uuid(),
      depth: 1,
      brief: `${title} 해 줘`,
      title,
      createdBy: { type: "agent", id: A },
      agents: [
        { agentId: target, role: "delegatee" },
        { agentId: A, role: "delegator" },
      ],
      createdAt: new Date(),
    });
  /** from 의 런이 앵커 글로 targets 마다 서브세션을 열어 맡긴다 */
  const openSubs = async (
    s: DelegationService,
    from: Run,
    targets: { agentId: string; title: string }[],
    blocked: { agentId: string; reason: string }[] = [],
  ) => {
    const anchor = await say(from.agentId, from, `서브세션 ${targets.length}개로 맡김`);
    const subs = await mapAsync(targets, async (x) => subsession(x.agentId, x.title));
    await s.openSubsessionDelegation({
      anchor,
      sourceRun: from,
      subsessionIds: subs.map((c, i) => ({ agentId: targets[i]!.agentId, conversationId: c.id })),
      blocked,
    });
    return { anchor, subs };
  };
  /** 서브세션을 결과와 함께 닫고 위임에 알린다 */
  const closeSub = async (s: DelegationService, conversationId: string, resultText: string) => {
    await finalizeClose(db, conversationId, { resultText });
    return s.onSubsessionClosed(conversationId);
  };
  return {
    db,
    bus,
    seed,
    A,
    B,
    C,
    svc,
    make,
    run,
    say,
    end,
    delegate,
    enqueue,
    abortRun,
    calls,
    updated,
    subsession,
    openSubs,
    closeSub,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("delegation service", () => {
  it("wakes the delegator once when all members finish", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B, t.C]);
    await t.end(t.svc, ra);
    const [rb, rc] = runs as [Run, Run];
    await t.say(t.B, rb, "B 의 보고");
    await t.end(t.svc, rb);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    await t.say(t.C, rc, "C 첫 글");
    await t.say(t.C, rc, "C 의 마지막 보고");
    const ended = await t.end(t.svc, rc);
    await t.svc.onRunState(toRunState(ended)); // 같은 종료가 두 번 와도 깨우기는 하나
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    const call = t.calls[0]!;
    expect(call.plan).toMatchObject({
      agentId: t.A,
      triggerKind: "gather",
      relayDepth: ra.relayDepth + 1,
      rootMessageId: ra.rootMessageId,
      channelId: t.seed.channelId,
      conversationId: t.seed.conversationId,
    });
    expect(call.trigger.gather.messageId).toBe(m.id);
    expect(call.trigger.gather.delegationId).toBe(m.id);
    expect(call.trigger.gather.text).toContain("[위임 결과] 맡긴 글: 맡긴 일 2건");
    expect(call.trigger.gather.text).toContain("- @fin · 끝남\nB 의 보고");
    expect(call.trigger.gather.text).toContain("- @dev · 끝남\nC 의 마지막 보고");
    expect(call.trigger.gather.text).not.toContain("C 첫 글");
    const d = (await getDelegation(t.db, m.id))!;
    expect(d.status).toBe("summarizing");
    expect(d.wakeRunId).toBeDefined();
    expect(d.resultText).toBe(call.trigger.gather.text);
    expect(t.updated).toContain(m.id);
    // 깨우기 런이 끝나면 done
    await t.end(t.svc, (await getRun(t.db, d.wakeRunId!))!);
    expect((await getDelegation(t.db, m.id))?.status).toBe("done");
    expect((await getDelegation(t.db, m.id))?.closedAt).not.toBeNull();
  });

  it("구성원의 마지막 답이 지워졌으면 결과 본문은 「(삭제된 메시지)」", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { runs } = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra);
    const [rb] = runs as [Run];
    const answer = await t.say(t.B, rb, "지울 보고");
    await t.db
      .update(messages)
      .set({ bodyMd: "", deletedAt: new Date(), deletedBy: t.seed.userId })
      .where(eq(messages.id, answer.id));
    await t.end(t.svc, rb);
    await quiet(t.db);
    const text = t.calls[0]!.trigger.gather.text;
    expect(text).toContain("- @fin · 끝남\n(삭제된 메시지)");
    expect(text).not.toContain("지울 보고");
  });

  it("does not wake while a member is still running", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B, t.C]);
    await t.end(t.svc, ra);
    await t.end(t.svc, runs[0]!);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect((await getDelegation(t.db, m.id))?.status).toBe("gathering");
  });

  it("nested: waits for the member's own gather run", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const outer = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra);
    const rb = outer.runs[0]!;
    const inner = await t.delegate(t.svc, rb, [t.C]);
    const rc = inner.runs[0]!;
    await t.end(t.svc, rb);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    await t.say(t.C, rc, "C 결과");
    await t.end(t.svc, rc);
    await quiet(t.db);
    // B 를 먼저 깨운다 — A 는 아직
    expect(t.calls.map((c) => c.plan.agentId)).toEqual([t.B]);
    expect(t.calls[0]!.plan.relayDepth).toBe(rc.relayDepth);
    const wb = (await getRun(t.db, (await getDelegation(t.db, inner.m.id))!.wakeRunId!))!;
    await t.say(t.B, wb, "B 의 정리");
    await t.end(t.svc, wb);
    await quiet(t.db);
    expect(t.calls.map((c) => c.plan.agentId)).toEqual([t.B, t.A]);
    expect(t.calls[1]!.plan.relayDepth).toBe(rc.relayDepth);
    expect(t.calls[1]!.trigger.gather.text).toContain("- @fin · 끝남\nB 의 정리");
    expect((await getDelegation(t.db, inner.m.id))?.status).toBe("done");
    expect((await getDelegation(t.db, outer.m.id))?.status).toBe("summarizing");
  });

  it("nested: waits when the member's gather run delegates again", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const outer = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra);
    const rb = outer.runs[0]!;
    const inner = await t.delegate(t.svc, rb, [t.C]);
    await t.end(t.svc, rb);
    await t.end(t.svc, inner.runs[0]!);
    await quiet(t.db);
    const wb = (await getRun(t.db, (await getDelegation(t.db, inner.m.id))!.wakeRunId!))!;
    // B 의 정리 런이 C 에게 다시 맡긴다 — 그 위임이 닫히고 정리될 때까지 A 는 기다린다
    const again = await t.delegate(t.svc, wb, [t.C]);
    await t.end(t.svc, wb);
    await quiet(t.db);
    expect((await getDelegation(t.db, inner.m.id))?.status).toBe("done");
    expect(t.calls.map((c) => c.plan.agentId)).toEqual([t.B]);
    await t.end(t.svc, again.runs[0]!);
    await quiet(t.db);
    expect(t.calls.map((c) => c.plan.agentId)).toEqual([t.B, t.B]);
    const wb2 = (await getRun(t.db, (await getDelegation(t.db, again.m.id))!.wakeRunId!))!;
    await t.say(t.B, wb2, "B 의 두 번째 정리");
    await t.end(t.svc, wb2);
    await quiet(t.db);
    expect(t.calls.map((c) => c.plan.agentId)).toEqual([t.B, t.B, t.A]);
    expect(t.calls[2]!.trigger.gather.text).toContain("- @fin · 끝남\nB 의 두 번째 정리");
  });

  it("times out at the deadline with partial results", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-02T01:00:00.000Z") });
    const t = await setup({ gatherTimeoutMinutes: 60 });
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B, t.C]);
    await t.end(t.svc, ra);
    await t.end(t.svc, runs[0]!);
    expect((await getDelegation(t.db, m.id))?.deadlineAt?.toISOString()).toBe("2026-12-02T02:00:00.000Z");
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(t.enqueue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.calls[0]!.trigger.gather.text).toContain("- @dev · 시간 초과 — 아직 실행 중");
    const d = (await getDelegation(t.db, m.id))!;
    expect(d.timedOut).toBe(true);
    expect(d.status).toBe("summarizing");
    // 늦게 끝난 구성원은 다시 깨우지 않는다
    await t.end(t.svc, runs[1]!);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("stops without waking when the delegator run is aborted", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra, "aborted");
    expect((await getDelegation(t.db, m.id))?.status).toBe("stopped");
    // 구성원은 그대로 돈다 — 끝나도 깨우지 않는다
    expect((await getRun(t.db, runs[0]!.id))?.status).toBe("queued");
    await t.end(t.svc, runs[0]!);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.updated).toContain(m.id);
  });

  it("aborting the delegator stops a wake run still queued behind it", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B]);
    // 구성원이 RA 보다 먼저 끝났다 — 깨우기 런은 세션 큐에서 RA 뒤에 선다
    await t.end(t.svc, runs[0]!);
    await quiet(t.db);
    const wakeRunId = (await getDelegation(t.db, m.id))!.wakeRunId!;
    expect((await getRun(t.db, wakeRunId))?.status).toBe("queued");
    await t.end(t.svc, ra, "aborted");
    expect(t.abortRun).toHaveBeenCalledWith(wakeRunId);
    expect((await getDelegation(t.db, m.id))?.status).toBe("stopped");
    // 오케스트레이터가 깨우기 런을 멈춘 종료가 와도 stopped 그대로
    await t.end(t.svc, (await getRun(t.db, wakeRunId))!, "aborted");
    expect((await getDelegation(t.db, m.id))?.status).toBe("stopped");
  });

  it("aborting the delegator leaves a wake run that already started", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, runs[0]!);
    await quiet(t.db);
    const wakeRunId = (await getDelegation(t.db, m.id))!.wakeRunId!;
    await updateRun(t.db, wakeRunId, { status: "streaming", startedAt: new Date() });
    await t.end(t.svc, ra, "aborted");
    expect(t.abortRun).not.toHaveBeenCalled();
    expect((await getDelegation(t.db, m.id))?.status).toBe("summarizing");
  });

  it("all blocked closes immediately", async () => {
    const t = await setup();
    const ra = await t.run(t.A, { depth: 2 });
    const { m } = await t.delegate(t.svc, ra, [], [{ agentId: t.B, reason: "max_turns" }]);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.calls[0]!.plan.relayDepth).toBe(3);
    expect(t.calls[0]!.trigger.gather.text).toContain("- @fin · 막힘 — 릴레이 한도(4턴)");
    expect((await listMembers(t.db, m.id)).map((x) => x.blockedReason)).toEqual(["max_turns"]);
  });

  it("wake blocked by the gate", async () => {
    const t = await setup({ gateBlocks: true });
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra);
    await t.end(t.svc, runs[0]!);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect((await getDelegation(t.db, m.id))?.status).toBe("wake_blocked");
  });

  /** 러너 끊김처럼 관문이 런을 만들고 돌려주기 전에 종료 run.state 를 흘리는 enqueue */
  const endInsideEnqueue = (t: Awaited<ReturnType<typeof setup>>) =>
    t.enqueue.mockImplementationOnce(async (plan, trigger) => {
      t.calls.push({ plan, trigger });
      const r = await insertRun(t.db, {
        ...plan,
        triggerMessageId: trigger.gather.messageId,
        sessionKey: `k:${plan.agentId}`,
        createdAt: new Date(),
      });
      const ended = await updateRun(t.db, r.id, {
        status: "error",
        endedAt: new Date(),
        error: { code: "ADAPTER_UNAVAILABLE", message: "러너 끊김" },
      });
      await t.svc.onRunState(toRunState(ended));
      return ended;
    });

  it("wake run that ends inside enqueue still closes the delegation", async () => {
    const t = await setup();
    endInsideEnqueue(t);
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra);
    await t.end(t.svc, runs[0]!);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    const d = (await getDelegation(t.db, m.id))!;
    expect(d.wakeRunId).toBeDefined();
    expect(d.status).toBe("failed");
    expect(d.closedAt).not.toBeNull();
  });

  it("nested: wake run that ends inside enqueue frees the outer delegation before the deadline", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const outer = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra);
    const rb = outer.runs[0]!;
    const inner = await t.delegate(t.svc, rb, [t.C]);
    await t.end(t.svc, rb);
    endInsideEnqueue(t);
    await t.end(t.svc, inner.runs[0]!);
    await quiet(t.db);
    expect((await getDelegation(t.db, inner.m.id))?.status).toBe("failed");
    // 바깥 위임은 마감을 기다리지 않고 A 를 깨운다
    expect(t.calls.map((c) => c.plan.agentId)).toEqual([t.B, t.A]);
    const o = (await getDelegation(t.db, outer.m.id))!;
    expect(o.status).toBe("summarizing");
    expect(o.timedOut).toBeFalsy();
  });

  it("closes as no_delegator when the delegator is archived", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra);
    await t.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, t.A));
    await t.end(t.svc, runs[0]!);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect((await getDelegation(t.db, m.id))?.status).toBe("no_delegator");
  });

  it("recoverOnBoot re-arms deadlines and evaluates", async () => {
    let nowMs = Date.parse("2026-12-02T01:00:00.000Z");
    const t = await setup({ now: () => new Date(nowMs), gatherTimeoutMinutes: 60 });
    // 끝난 구성원 — 재시작 중에 SERVER_RESTART 로 닫혔다(구독 없이)
    const ra = await t.run(t.A);
    const one = await t.delegate(t.svc, ra, [t.B]);
    // 아직 도는 구성원 — 부팅 때 마감이 이미 지났다
    const ra2 = await t.run(t.A);
    const two = await t.delegate(t.svc, ra2, [t.C]);
    t.svc.stop();
    await updateRun(t.db, ra.id, { status: "done", endedAt: new Date(nowMs) });
    await updateRun(t.db, one.runs[0]!.id, {
      status: "error",
      endedAt: new Date(nowMs),
      error: { code: "SERVER_RESTART", message: "서버가 다시 시작되었습니다" },
    });
    nowMs += 61 * 60_000;
    const booted = t.make();
    await booted.recoverOnBoot();
    await quiet(t.db);
    expect(t.calls.map((c) => c.trigger.gather.messageId).sort()).toEqual([one.m.id, two.m.id].sort());
    const first = t.calls.find((c) => c.trigger.gather.messageId === one.m.id)!;
    expect(first.trigger.gather.text).toContain("- @fin · 실패 — 서버가 다시 시작되었습니다");
    expect((await getDelegation(t.db, one.m.id))?.timedOut).toBe(false);
    expect((await getDelegation(t.db, two.m.id))?.timedOut).toBe(true);
    // 다시 부팅해도 두 번 깨우지 않는다
    booted.stop();
    await t.make().recoverOnBoot();
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(2);
  });

  it("recoverOnBoot re-arms a deadline that has not passed yet", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-02T01:00:00.000Z") });
    const t = await setup({ gatherTimeoutMinutes: 60 });
    const ra = await t.run(t.A);
    const { m } = await t.delegate(t.svc, ra, [t.B]);
    t.svc.stop();
    const booted = t.make();
    await booted.recoverOnBoot();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect((await getDelegation(t.db, m.id))?.timedOut).toBe(true);
  });

  it("suppressesRelay", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const outer = await t.delegate(t.svc, ra, [t.B]);
    const rb = outer.runs[0]!;
    const inner = await t.delegate(t.svc, rb, [t.C]);
    const rc = inner.runs[0]!;
    const bg = await t.run(t.B, { depth: 1, backgroundOriginRunId: rb.id });
    expect(await t.svc.suppressesRelay(rb, t.A)).toBe(true);
    expect(await t.svc.suppressesRelay(rc, t.A)).toBe(true);
    expect(await t.svc.suppressesRelay(rc, t.B)).toBe(true);
    expect(await t.svc.suppressesRelay(bg, t.A)).toBe(true);
    expect(await t.svc.suppressesRelay(rb, t.C)).toBe(false);
    expect(await t.svc.suppressesRelay(ra, t.B)).toBe(false);
    await updateDelegation(t.db, outer.m.id, { status: "done", closedAt: new Date() });
    expect(await t.svc.suppressesRelay(rb, t.A)).toBe(false);
    expect(await t.svc.suppressesRelay(rc, t.A)).toBe(false);
    expect(await t.svc.suppressesRelay(rc, t.B)).toBe(true);
  });

  it("retry replaces the member slot", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B]);
    await t.end(t.svc, ra);
    const rb = runs[0]!;
    await updateRun(t.db, rb.id, { status: "error", endedAt: new Date() }); // 구독 전에 다시 실행이 선 것처럼
    const retry = await t.run(t.B, { depth: 1, trigger: m.id, parentRunId: rb.id });
    await t.svc.onRunState(toRunState(retry));
    expect((await listMembers(t.db, m.id))[0]?.runId).toBe(retry.id);
    await t.end(t.svc, rb, "error");
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    // 닫힌 위임은 그대로
    await t.end(t.svc, retry);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    const again = await t.run(t.B, { depth: 1, trigger: m.id, parentRunId: retry.id });
    await t.svc.onRunState(toRunState(again));
    expect((await listMembers(t.db, m.id))[0]?.runId).toBe(retry.id);
  });
});

describe("delegation service — 전부 막힘 반복", () => {
  it("an all-blocked delegation from an all-blocked wake run does not wake again", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const first = await t.delegate(t.svc, ra, [], [{ agentId: t.B, reason: "pair_not_allowed" }]);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    const wake = (await getRun(t.db, (await getDelegation(t.db, first.m.id))!.wakeRunId!))!;
    const second = await t.delegate(t.svc, wake, [], [{ agentId: t.B, reason: "pair_not_allowed" }]);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect((await getDelegation(t.db, second.m.id))?.status).toBe("wake_blocked");
    // 앞 위임에서 누군가 일했으면(런) 한 번은 깨운다
    const rb = await t.run(t.B, { depth: 1 });
    const third = await t.delegate(t.svc, rb, [t.C]);
    await t.end(t.svc, rb);
    await t.end(t.svc, third.runs[0]!);
    await quiet(t.db);
    const wakeB = (await getRun(t.db, (await getDelegation(t.db, third.m.id))!.wakeRunId!))!;
    await t.delegate(t.svc, wakeB, [], [{ agentId: t.C, reason: "max_turns" }]);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(3);
  });
});

describe("delegation service — 이어 가기", () => {
  /** relay_limit 카드(라우터 announceBlocked 와 같은 모양)의 이어가기를 누른 continue 런 */
  const continueRun = async (t: Awaited<ReturnType<typeof setup>>, from: Run, to: string) => {
    const card = await createSystemMessage(t.db, t.bus, {
      conversationId: t.seed.conversationId,
      kind: "relay_limit",
      bodyMd: "릴레이 한도(4턴)에 도달했습니다.",
      systemMeta: {
        relay: {
          fromAgentId: from.agentId,
          toAgentId: to,
          sourceRunId: from.id,
          rootMessageId: from.rootMessageId,
        },
      },
    });
    const interactionId = uuid();
    await t.db.insert(componentInteractions).values({
      id: interactionId,
      messageId: card.id,
      componentId: "cmp_x",
      userId: t.seed.userId,
      itemId: "continue_relay",
      values: {},
      createdAt: new Date(),
    });
    return insertRun(t.db, {
      channelId: t.seed.channelId,
      conversationId: t.seed.conversationId,
      agentId: to,
      triggerKind: "continue",
      triggerInteractionId: interactionId,
      rootMessageId: card.id,
      relayDepth: 0,
      sessionKey: `k:${to}`,
      createdAt: new Date(),
    });
  };

  it("continue replaces a blocked slot while gathering", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B], [{ agentId: t.C, reason: "max_turns" }]);
    await t.end(t.svc, ra);
    const cont = await continueRun(t, ra, t.C);
    await t.svc.onRunState(toRunState(cont));
    expect((await listMembers(t.db, m.id)).map((x) => [x.agentId, x.runId, x.blockedReason])).toEqual([
      [t.B, runs[0]!.id, null],
      [t.C, cont.id, null],
    ]);
    // 칸에 든 런이 끝나야 깨운다
    await t.end(t.svc, runs[0]!);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(await t.svc.suppressesRelay(cont, t.A)).toBe(true);
    await t.say(t.C, cont, "C 가 이어서 한 보고");
    await t.end(t.svc, cont);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.calls[0]!.trigger.gather.text).toContain("- @dev · 끝남\nC 가 이어서 한 보고");
  });

  it("continue leaves a closed delegation and other delegators alone", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    // 전부 막힘 — 곧바로 닫힌다
    const { m } = await t.delegate(t.svc, ra, [], [{ agentId: t.C, reason: "max_turns" }]);
    await quiet(t.db);
    expect((await getDelegation(t.db, m.id))?.status).not.toBe("gathering");
    const cont = await continueRun(t, ra, t.C);
    await t.svc.onRunState(toRunState(cont));
    expect((await listMembers(t.db, m.id))[0]).toMatchObject({ runId: null, blockedReason: "max_turns" });
    // 카드의 sourceRunId 가 그 위임의 위임자 런이 아니면 건드리지 않는다
    const rb = await t.run(t.B);
    const other = await t.delegate(t.svc, rb, [t.A], [{ agentId: t.C, reason: "repeat" }]);
    const stray = await continueRun(t, ra, t.C);
    await t.svc.onRunState(toRunState(stray));
    expect((await listMembers(t.db, other.m.id))[1]).toMatchObject({ runId: null, blockedReason: "repeat" });
  });
});

describe("buildResultText", () => {
  const msg = { bodyMd: `${"가".repeat(200)}\n둘째 줄` } as Message;
  it("맡긴 글 첫 줄 120자와 구성원 줄", () => {
    const text = buildResultText({
      delegationMessage: msg,
      members: [
        { handle: "fin", state: "done", body: "보고" },
        { handle: "dev-home", state: "error", reason: "boom" },
        { handle: "coder", state: "blocked", reason: "릴레이 한도" },
        { handle: "x", state: "timed_out", reason: "아직 실행 중" },
        { handle: "y", state: "aborted" },
      ],
    });
    expect(text.split("\n")).toEqual([
      `[위임 결과] 맡긴 글: ${"가".repeat(120)}`,
      "- @fin · 끝남",
      "보고",
      "- @dev-home · 실패 — boom",
      "- @coder · 막힘 — 릴레이 한도",
      "- @x · 시간 초과 — 아직 실행 중",
      "- @y · 중지",
    ]);
  });
  it("구성원 하나 4,000자·전체 24,000자에서 자른다", () => {
    const one = buildResultText({
      delegationMessage: msg,
      members: [{ handle: "fin", state: "done", body: "a".repeat(5000) }],
    });
    const body = one.split("\n")[2]!;
    expect(body.length).toBe(4000);
    expect(body.endsWith("…")).toBe(true);
    const members: ResultMember[] = Array.from({ length: 10 }, (_, i) => ({
      handle: `a${i}`,
      state: "done",
      body: "b".repeat(4000),
    }));
    const all = buildResultText({ delegationMessage: msg, members });
    expect(all.length).toBe(24_000);
    expect(all.endsWith("…")).toBe(true);
  });
});

describe("subsession members", () => {
  it("wakes the delegator once all subsessions close, with each result", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { anchor, subs } = await t.openSubs(t.svc, ra, [
      { agentId: t.B, title: "oxc 검토" },
      { agentId: t.C, title: "orca 충돌 확인" },
      { agentId: t.B, title: "docs 적용" },
    ]);
    await t.end(t.svc, ra);
    const d = (await getDelegation(t.db, anchor.id))!;
    expect(d.deadlineAt).toBeNull();
    expect((await listMembers(t.db, d.id)).map((m) => [m.runId, m.subsessionId])).toEqual(
      subs.map((c) => [null, c.id]),
    );
    expect(await delegationSummary(t.db, anchor.id)).toMatchObject({
      status: "gathering",
      total: 3,
      finished: 0,
      subsessions: true,
    });
    expect((await delegationSummary(t.db, anchor.id))?.deadline).toBeUndefined();
    expect(await t.closeSub(t.svc, subs[0]!.id, "oxc 는 그대로")).toEqual({ delegationOpen: true });
    expect(await t.closeSub(t.svc, subs[1]!.id, "충돌 없음")).toEqual({ delegationOpen: true });
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect((await delegationSummary(t.db, anchor.id))?.finished).toBe(2);
    expect(await t.closeSub(t.svc, subs[2]!.id, "docs 적용함")).toEqual({ delegationOpen: true });
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    const { plan, trigger } = t.calls[0]!;
    expect(plan).toMatchObject({
      agentId: t.A,
      triggerKind: "gather",
      conversationId: t.seed.conversationId,
    });
    expect(trigger.gather.messageId).toBe(anchor.id);
    expect(trigger.gather.text).toContain("- @fin · 닫힘 · 「oxc 검토」");
    expect(trigger.gather.text).toContain("- @dev · 닫힘 · 「orca 충돌 확인」");
    for (const r of ["oxc 는 그대로", "충돌 없음", "docs 적용함"]) expect(trigger.gather.text).toContain(r);
    expect((await getDelegation(t.db, anchor.id))?.status).toBe("summarizing");
    // 위임이 정리로 넘어간 뒤의 닫힘(다시 열고 닫기)은 위임이 받지 않는다 — Task 4 가 결과 시스템 글을 쓴다
    expect(await t.closeSub(t.svc, subs[0]!.id, "다시")).toEqual({ delegationOpen: false });
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    // 위임 없는 대화(사람이 연 서브세션)도 false
    expect(await t.svc.onSubsessionClosed(uuid())).toEqual({ delegationOpen: false });
  });

  it("blocked targets count as finished members", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { anchor, subs } = await t.openSubs(
      t.svc,
      ra,
      [{ agentId: t.B, title: "하나" }],
      [{ agentId: t.C, reason: "disabled" }],
    );
    await t.end(t.svc, ra);
    expect(await delegationSummary(t.db, anchor.id)).toMatchObject({ total: 2, finished: 1 });
    await t.closeSub(t.svc, subs[0]!.id, "끝");
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.calls[0]!.trigger.gather.text).toContain("- @dev · 막힘 — 꺼진 에이전트");
  });

  it("no gather deadline by default — 25 hours pass without a wake", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-10T01:00:00.000Z") });
    const t = await setup();
    const ra = await t.run(t.A);
    const { m } = await t.delegate(t.svc, ra, [t.B, t.C]);
    await t.end(t.svc, ra);
    expect((await getDelegation(t.db, m.id))?.deadlineAt).toBeNull();
    expect((await delegationSummary(t.db, m.id))?.deadline).toBeUndefined();
    await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect((await getDelegation(t.db, m.id))?.status).toBe("gathering");
    // 서브세션 위임도 마찬가지
    const { anchor } = await t.openSubs(t.svc, await t.run(t.A), [{ agentId: t.B, title: "x" }]);
    await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect((await getDelegation(t.db, anchor.id))?.deadlineAt).toBeNull();
  });

  it("a channel gather timeout still applies to subsession delegations", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-10T01:00:00.000Z") });
    const t = await setup({ gatherTimeoutMinutes: 30 });
    const ra = await t.run(t.A);
    const { anchor } = await t.openSubs(t.svc, ra, [{ agentId: t.B, title: "x" }]);
    await t.end(t.svc, ra);
    expect((await getDelegation(t.db, anchor.id))?.deadlineAt?.toISOString()).toBe(
      "2026-12-10T01:30:00.000Z",
    );
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.calls[0]!.trigger.gather.text).toContain("- @fin · 시간 초과 · 「x」 — 확인 필요");
  });

  it("gather now wakes once", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { anchor, subs } = await t.openSubs(t.svc, ra, [
      { agentId: t.B, title: "닫힐 것" },
      { agentId: t.C, title: "도는 것" },
      { agentId: t.B, title: "멈춘 것" },
    ]);
    await t.end(t.svc, ra);
    await t.closeSub(t.svc, subs[0]!.id, "첫째 결과");
    // 둘째 서브세션에는 아직 도는 런이 있다
    await insertRun(t.db, {
      channelId: t.seed.channelId,
      conversationId: subs[1]!.id,
      agentId: t.C,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `k:${t.C}:${subs[1]!.id}`,
      createdAt: new Date(),
    });
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    await t.svc.gatherNow(anchor.id, t.seed.userId);
    await t.svc.gatherNow(anchor.id, t.seed.userId);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    const text = t.calls[0]!.trigger.gather.text;
    expect(text).toContain("- @fin · 닫힘 · 「닫힐 것」");
    expect(text).toContain("첫째 결과");
    expect(text).toContain("- @dev · 시간 초과 · 「도는 것」 — 진행 중");
    expect(text).toContain("- @fin · 시간 초과 · 「멈춘 것」 — 확인 필요");
    const d = (await getDelegation(t.db, anchor.id))!;
    expect(d.gatheredBy).toBe(t.seed.userId);
    expect(d.timedOut).toBe(false);
    expect(await delegationSummary(t.db, anchor.id)).toMatchObject({
      status: "summarizing",
      gatheredByPerson: true,
    });
    // 늦게 닫힌 서브세션은 다시 깨우지 않는다
    expect(await t.closeSub(t.svc, subs[2]!.id, "늦음")).toEqual({ delegationOpen: false });
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("gather now also gathers a mention delegation, and does nothing once closed", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { m, runs } = await t.delegate(t.svc, ra, [t.B, t.C]);
    await t.end(t.svc, ra);
    await t.say(t.B, runs[0]!, "B 의 보고");
    await t.end(t.svc, runs[0]!);
    await t.svc.gatherNow(m.id, t.seed.userId);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.calls[0]!.trigger.gather.text).toContain("- @dev · 시간 초과 — 아직 실행 중");
    expect((await delegationSummary(t.db, m.id))?.gatheredByPerson).toBe(true);
    await t.svc.gatherNow(uuid(), t.seed.userId);
    await quiet(t.db);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("closeWithoutWake stops an open delegation and its queued wake run without waking", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    const { anchor } = await t.openSubs(t.svc, ra, [{ agentId: t.B, title: "x" }]);
    await t.end(t.svc, ra);
    await t.svc.closeWithoutWake(anchor.id);
    await quiet(t.db);
    expect((await getDelegation(t.db, anchor.id))?.status).toBe("stopped");
    expect(t.enqueue).not.toHaveBeenCalled();
    // 이미 정리 런이 큐에 선 위임은 그 런도 멈춘다
    const rb = await t.run(t.A);
    const two = await t.openSubs(t.svc, rb, [{ agentId: t.C, title: "y" }]);
    await t.end(t.svc, rb);
    await t.closeSub(t.svc, two.subs[0]!.id, "끝");
    await quiet(t.db);
    const wakeRunId = (await getDelegation(t.db, two.anchor.id))?.wakeRunId;
    expect(wakeRunId).toBeTruthy();
    await t.svc.closeWithoutWake(two.anchor.id);
    expect((await getDelegation(t.db, two.anchor.id))?.status).toBe("stopped");
    expect(t.abortRun).toHaveBeenCalledWith(wakeRunId);
    // 닫힌 위임에는 아무것도 안 한다
    await t.svc.closeWithoutWake(anchor.id);
    expect((await getDelegation(t.db, anchor.id))?.status).toBe("stopped");
  });

  it("closeWithoutWake while the wake run is still being enqueued aborts that run and keeps stopped", async () => {
    const t = await setup();
    // 관문이 늦게 답한다 — 그 사이 부모 세션 연쇄 닫기가 위임을 닫는다
    const gates: Array<(run: Run | null) => void> = [];
    t.enqueue.mockImplementation((plan: EnqueueCall["plan"], trigger: GatherTrigger) =>
      released(
        () =>
          new Promise<Run | null>((resolve) => {
            t.calls.push({ plan, trigger });
            gates.push(resolve);
          }),
      ),
    );
    const ra = await t.run(t.A);
    const one = await t.openSubs(t.svc, ra, [{ agentId: t.B, title: "x" }]);
    await t.end(t.svc, ra);
    await t.closeSub(t.svc, one.subs[0]!.id, "끝");
    await quiet(t.db);
    expect(await getDelegation(t.db, one.anchor.id)).toMatchObject({
      status: "summarizing",
      wakeRunId: null,
    });
    await t.svc.closeWithoutWake(one.anchor.id);
    const stray = await insertRun(t.db, {
      channelId: t.seed.channelId,
      conversationId: t.seed.conversationId,
      agentId: t.A,
      triggerKind: "gather",
      rootMessageId: one.anchor.id,
      relayDepth: 1,
      sessionKey: `k:${t.A}`,
      createdAt: new Date(),
    });
    gates.shift()?.(stray);
    await quiet(t.db);
    expect(await getDelegation(t.db, one.anchor.id)).toMatchObject({ status: "stopped", wakeRunId: null });
    expect(t.abortRun).toHaveBeenCalledWith(stray.id);

    // 관문이 막아도(null) 닫힌 상태를 wake_blocked 로 덮지 않는다
    const rb = await t.run(t.A);
    const two = await t.openSubs(t.svc, rb, [{ agentId: t.C, title: "y" }]);
    await t.end(t.svc, rb);
    await t.closeSub(t.svc, two.subs[0]!.id, "끝");
    await quiet(t.db);
    await t.svc.closeWithoutWake(two.anchor.id);
    gates.shift()?.(null);
    await quiet(t.db);
    expect((await getDelegation(t.db, two.anchor.id))?.status).toBe("stopped");
  });

  it("subsession members are not blocked members — a wake run of an all-blocked delegation still gets woken", async () => {
    const t = await setup();
    const ra = await t.run(t.A);
    // 전부 막힌 위임은 A 를 한 번 깨운다
    const blocked = await t.delegate(t.svc, ra, [], [{ agentId: t.B, reason: "disabled" }]);
    await t.end(t.svc, ra);
    await quiet(t.db);
    expect(t.calls.map((c) => c.trigger.gather.messageId)).toEqual([blocked.m.id]);
    const w1 = (await getRun(t.db, (await getDelegation(t.db, blocked.m.id))!.wakeRunId!))!;
    // 그 정리 런이 서브세션으로 맡긴다 — 서브세션 칸은 막힘이 아니므로 닫히면 다시 깨운다
    const { anchor, subs } = await t.openSubs(t.svc, w1, [{ agentId: t.C, title: "다시" }]);
    await t.end(t.svc, w1);
    await t.closeSub(t.svc, subs[0]!.id, "됐음");
    await quiet(t.db);
    expect(t.calls.map((c) => c.trigger.gather.messageId)).toEqual([blocked.m.id, anchor.id]);
    expect((await getDelegation(t.db, anchor.id))?.status).toBe("summarizing");
  });

  it("outer member waits for the subsession delegation its run opened", async () => {
    const t = await setup();
    // C 의 런이 A 에게 맡긴다(바깥 위임) — A 의 런은 서브세션을 열고 끝난다
    const rc = await t.run(t.C);
    const outer = await t.delegate(t.svc, rc, [t.A]);
    await t.end(t.svc, rc);
    const ra = outer.runs[0]!;
    const inner = await t.openSubs(t.svc, ra, [{ agentId: t.B, title: "검토" }]);
    await t.end(t.svc, ra);
    await quiet(t.db);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect((await delegationSummary(t.db, outer.m.id))?.finished).toBe(0);
    await t.closeSub(t.svc, inner.subs[0]!.id, "검토 끝");
    await quiet(t.db);
    // 안쪽 위임이 A 를 깨운다 — 바깥은 그 정리 런이 끝날 때까지 기다린다
    expect(t.calls.map((c) => c.plan.agentId)).toEqual([t.A]);
    const wake = (await getRun(t.db, (await getDelegation(t.db, inner.anchor.id))!.wakeRunId!))!;
    await t.end(t.svc, wake);
    await quiet(t.db);
    expect(t.calls.map((c) => c.plan.agentId)).toEqual([t.A, t.C]);
  });
});
