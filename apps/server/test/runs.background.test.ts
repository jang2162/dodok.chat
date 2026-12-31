/**
 * 러너 백그라운드 작업의 서버 몫(백그라운드 작업 스펙 5.5, 계획 Task 7) — 실제 서버(실제 러너 어댑터) + 가짜 러너 + wire.
 * 추가 응답 런(run.followup)의 자리·관문·거절 알림, 작업 목록(tasks.update → tasks.updated·구독 스냅샷), 끄기(task.stop), 함께 끄기
 * (session.release), 러너가 다시 붙은 뒤 사라진 작업의 알림, 러너 상세의 작업 수, 그리고 러너 소유 대조. 모델 런 0
 */
import type { AppDeps } from "../src/app";
import { createLatestRunnerVersion } from "../src/modules/runners/latest";
import {
  type BackgroundTask,
  type Channel,
  type ConversationBackgroundTasks,
  IssueRunnerTokenResult,
  type Message,
  type RunEventBody,
  type RunnerCapability,
  type RunnerSummary,
  type RunState,
} from "@dodok/shared";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { opsEvents, runEvents, runs } from "../src/db/schema";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { appendRunEvent, getRun, openSubagents } from "../src/modules/runs/store";
import {
  BACKGROUND_LOST_TEXT,
  followupRefusedText,
  SUBAGENT_LOST_TEXT,
} from "../src/modules/runs/background";
import { type FakeRunner, type FakeRunnerScript, startFakeRunner } from "./fakes/fake-runner";
import { bootLiveApp, type LiveApp } from "./helpers/live-app";
import { openChannelWire, rest, sendMessage, type WireLog } from "./helpers/scenario-steps";
import { createRunnerAgentForTest } from "./helpers/seed";
import type { WireClient } from "./helpers/wire";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 20_000 });

const BG_CAPABILITIES: RunnerCapability[] = [
  "threads",
  "interrupt",
  "approvals",
  "attachments",
  "backgroundTasks",
  "subagentEvents",
];
const RESYNC_MS = 300;

/** 답 하나를 남기는 대본 — 정본 메시지가 그 런의 첫 응답이 된다 */
const answer: FakeRunnerScript = (run) => {
  run.final("셸을 백그라운드로 띄웠습니다");
};

function task(originRunId: string, over: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    taskId: `bash_${randomUUID().slice(0, 8)}`,
    kind: "shell",
    description: "npm test --watch",
    startedAt: new Date().toISOString(),
    originRunId,
    ...over,
  };
}

/** 조건이 참이 될 때까지 짧게 돌려 본다 — wire 밖 상태(DB·가짜 러너 기록)를 기다릴 때 */
async function poll<T>(
  pick: () => Promise<T | undefined | false>,
  what: string,
  timeoutMs = 5_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await pick();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > until) throw new Error(`대기 ${timeoutMs}ms 초과: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("러너 백그라운드 작업 — 서버", () => {
  let live: LiveApp;
  const sockets: WireClient[] = [];
  const runners: FakeRunner[] = [];

  afterEach(async () => {
    for (const runner of runners.splice(0)) runner.close();
    for (const socket of sockets.splice(0)) socket.close();
    await live.close();
  });

  async function addRunner(handle: string) {
    const issued = IssueRunnerTokenResult.parse(
      (await rest(live, "POST", "/setup/runner-tokens", { label: handle })).body,
    );
    const runner = await startFakeRunner({
      url: live.app.url,
      token: issued.token,
      script: answer,
      hello: { capabilities: BG_CAPABILITIES },
    });
    runners.push(runner);
    const { agent } = await createRunnerAgentForTest(live.app.db, {
      workspaceId: live.app.workspaceId,
      handle,
      runnerTokenId: issued.record.id,
      relPath: "dodok",
    });
    return { runner, agent, tokenId: issued.record.id };
  }

  async function start(deps: AppDeps = {}) {
    live = await bootLiveApp({ deps: { backgroundResyncMs: RESYNC_MS, ...deps } });
    const { runner, agent: coder, tokenId } = await addRunner("coder");
    const { channel } = (await rest<{ channel: Channel }>(live, "POST", "/channels", { name: "bg" })).body;
    await rest(live, "POST", `/channels/${channel.id}/members`, { memberType: "agent", memberId: coder.id });
    const log = await openChannelWire(live, channel.id, sockets);
    const updates: Array<ConversationBackgroundTasks & { channelId: string }> = [];
    log.socket.on("tasks.updated", (p) => updates.push(p));
    return { runner, coder, tokenId, channel, log, updates };
  }

  const runOf = (log: WireLog, agentId: string, n = 0) =>
    log.until(
      async () =>
        log.states
          .filter((s) => s.agentId === agentId)
          .filter((s, i, all) => all.findIndex((x) => x.id === s.id) === i)[n],
      `에이전트 ${agentId} 런 ${n}`,
    );

  /** 멘션 하나로 끝난 원래 런과 그 첫 응답 */
  async function originRun(ctx: Awaited<ReturnType<typeof start>>, threadRootId?: string) {
    // 보내기 전에 센다 — 보낸 뒤에는 새 런의 run.state 가 이미 와 있을 수 있다
    const n = new Set(ctx.log.states.filter((s) => s.agentId === ctx.coder.id).map((s) => s.id)).size;
    const prompt = await sendMessage(
      ctx.log.socket,
      ctx.channel.id,
      "@coder 테스트 돌려줘",
      threadRootId === undefined ? {} : { threadRootId },
    );
    const state = await runOf(ctx.log, ctx.coder.id, n);
    expect((await ctx.log.terminal(state.id)).status).toBe("done");
    const run = await getRun(live.app.db, state.id);
    if (!run) throw new Error("원래 런이 없다");
    const reply = await ctx.log.until(
      async () => ctx.log.created.find((m) => m.runId === run.id),
      "원래 런의 응답",
    );
    return { run, prompt, reply };
  }

  const systemIn = (log: WireLog, threadRootId: string, text: string): Message[] =>
    log.created.filter((m) => m.kind === "system" && m.threadRootId === threadRootId && m.bodyMd === text);

  it("followup creates a running run in the origin reply thread", async () => {
    const ctx = await start();
    const { run, reply } = await originRun(ctx);
    const t = task(run.id);
    let followupState: RunState | undefined;
    const { result } = await ctx.runner.followup(
      { sessionKey: run.sessionKey, originRunId: run.id, taskIds: [t.taskId] },
      async (r) => {
        followupState = await ctx.log.until(
          async () => ctx.log.statesOf(r.runId).at(-1),
          "추가 응답 run.state",
        );
        r.final("테스트가 끝났습니다");
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deliver).toMatchObject({
      kind: "background",
      sessionKey: run.sessionKey,
      threadId: reply.id,
      conversationId: run.conversationId,
      runId: result.runId,
    });
    const adopted = await getRun(live.app.db, result.runId);
    expect(adopted).toMatchObject({
      triggerKind: "background",
      backgroundOriginRunId: run.id,
      threadRootId: reply.id,
      sessionKey: run.sessionKey,
    });
    // 큐에 서지 않고 곧바로 도는 중 — RUN_QUEUED 없이 RUN_STARTED
    expect(adopted?.startedAt).toBeDefined();
    await poll(async () => followupState, "추가 응답 상태");
    expect(followupState?.status).toBe("streaming");
    expect(ctx.log.eventsOf(result.runId).some((e) => e.type === "RUN_QUEUED")).toBe(false);
    expect(ctx.log.eventsOf(result.runId).some((e) => e.type === "RUN_STARTED")).toBe(true);
    expect((await ctx.log.terminal(result.runId)).status).toBe("done");
  });

  it("canonical of a background run is stored in the thread", async () => {
    const ctx = await start();
    const { run, reply } = await originRun(ctx);
    const { result } = await ctx.runner.followup(
      { sessionKey: run.sessionKey, originRunId: run.id, taskIds: ["bash_1"] },
      (r) => r.final("테스트 통과 — 12개"),
    );
    if (!result.ok) throw new Error("추가 응답이 거절됐다");
    expect((await ctx.log.terminal(result.runId)).status).toBe("done");
    const message = await ctx.log.until(
      async () => ctx.log.created.find((m) => m.runId === result.runId),
      "추가 응답 메시지",
    );
    expect(message).toMatchObject({ threadRootId: reply.id, bodyMd: "테스트 통과 — 12개" });
  });

  it("followup uses the origin thread for a thread run", async () => {
    const ctx = await start();
    const root = await sendMessage(ctx.log.socket, ctx.channel.id, "스레드 루트");
    const { run } = await originRun(ctx, root.id);
    expect(run.threadRootId).toBe(root.id);
    const { result } = await ctx.runner.followup(
      { sessionKey: run.sessionKey, originRunId: run.id, taskIds: ["bash_1"] },
      (r) => r.final("스레드에 이어서"),
    );
    if (!result.ok) throw new Error("추가 응답이 거절됐다");
    expect(result.deliver).toMatchObject({ threadId: root.id, sessionKey: run.sessionKey });
    expect((await ctx.log.terminal(result.runId)).status).toBe("done");
    const message = await ctx.log.until(
      async () => ctx.log.created.find((m) => m.runId === result.runId),
      "추가 응답 메시지",
    );
    expect(message.threadRootId).toBe(root.id);
  });

  it("followup falls back to the trigger message without a reply", async () => {
    const ctx = await start();
    ctx.runner.script = (r) => r.final(""); // 답 없이 끝난 런(도구만 썼다)
    const prompt = await sendMessage(ctx.log.socket, ctx.channel.id, "@coder 조용히 띄워");
    const state = await runOf(ctx.log, ctx.coder.id);
    // 빈 답은 정본 없이 finalizing 상한까지 기다린다 — 그 사이에도 원래 런은 이 러너의 런이다
    await ctx.log.until(
      async () => ctx.log.statesOf(state.id).some((s) => s.status === "finalizing"),
      "원래 런 finalizing",
    );
    const run = await getRun(live.app.db, state.id);
    if (!run) throw new Error("원래 런이 없다");
    const { result } = await ctx.runner.followup(
      { sessionKey: run.sessionKey, originRunId: run.id, taskIds: ["bash_1"] },
      (r) => r.final("끝났습니다"),
    );
    if (!result.ok) throw new Error("추가 응답이 거절됐다");
    expect(result.deliver.threadId).toBe(prompt.id);
    expect((await getRun(live.app.db, result.runId))?.threadRootId).toBe(prompt.id);
  });

  it("rejects followup for a closed conversation", async () => {
    const ctx = await start();
    const { run, reply } = await originRun(ctx);
    expect((await rest(live, "PATCH", `/conversations/${run.conversationId}`, { closed: true })).status).toBe(
      200,
    );
    const before = ctx.log.states.length;
    const { result } = await ctx.runner.followup({
      sessionKey: run.sessionKey,
      originRunId: run.id,
      taskIds: ["bash_1"],
    });
    expect(result).toEqual({ ok: false, reason: "closed" });
    const text = followupRefusedText("세션이 닫혀");
    expect(text).toBe("백그라운드 작업이 끝났지만 세션이 닫혀 이어서 답하지 못했습니다");
    await ctx.log.until(async () => systemIn(ctx.log, reply.id, text).length === 1, "거절 알림");
    // 런을 만들지 않았다
    expect(ctx.log.states.slice(before).filter((s) => s.agentId === ctx.coder.id)).toEqual([]);
  });

  it("업데이트하는 중인 러너의 추가 응답은 열지 않는다 — 곧 다시 시작해 끊긴다", async () => {
    const ctx = await start({ latestRunner: createLatestRunnerVersion({ fixed: "99.0.0" }) });
    const { run, reply } = await originRun(ctx);
    ctx.runner.disconnect();
    await ctx.runner.reconnect({ hello: { capabilities: [...BG_CAPABILITIES, "remoteUpdate"] } });
    expect((await rest(live, "POST", `/runners/${ctx.tokenId}/update`)).status).toBe(202);
    const before = ctx.log.states.length;
    const ask = { sessionKey: run.sessionKey, originRunId: run.id, taskIds: ["bash_1"] };
    expect((await ctx.runner.followup(ask)).result).toEqual({ ok: false, reason: "unknown" });
    const text = followupRefusedText("러너를 업데이트하는 중이라");
    await ctx.log.until(async () => systemIn(ctx.log, reply.id, text).length === 1, "거절 알림");
    expect(ctx.log.states.slice(before).filter((s) => s.agentId === ctx.coder.id)).toEqual([]);
  });

  it("rejects followup over the daily limit", async () => {
    const ctx = await start();
    const { run, reply } = await originRun(ctx);
    await patchOpsSettings(live.app.db, live.app.workspaceId, { dailyRunLimit: 1 });
    const { result } = await ctx.runner.followup({
      sessionKey: run.sessionKey,
      originRunId: run.id,
      taskIds: ["bash_1"],
    });
    expect(result).toEqual({ ok: false, reason: "limit" });
    await ctx.log.until(
      async () =>
        systemIn(
          ctx.log,
          reply.id,
          "백그라운드 작업이 끝났지만 오늘 실행 한도에 도달해 이어서 답하지 못했습니다",
        ).length === 1,
      "한도 거절 알림",
    );
    // 그 스레드의 시스템 글은 거절 글 하나 — 관문의 run_limit 알림이 따로 붙지 않는다(운영 사건은 남는다)
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.log.created.filter((m) => m.kind === "system" && m.threadRootId === reply.id)).toHaveLength(1);
    expect(await live.app.db.select().from(opsEvents).where(eq(opsEvents.kind, "run_limit"))).toHaveLength(1);
  });

  it("rejects followup for a run of another runner", async () => {
    const ctx = await start();
    const { run } = await originRun(ctx);
    const other = await addRunner("other");
    const createdBefore = ctx.log.created.length;
    // 남의 런 id 와 그 세션 키를 그대로 대도 — 그 런을 맡은 러너가 아니다
    const { result } = await other.runner.followup({
      sessionKey: run.sessionKey,
      originRunId: run.id,
      taskIds: ["bash_1"],
    });
    expect(result).toEqual({ ok: false, reason: "unknown" });
    // 같은 러너라도 그 런의 세션 키가 아니면 거절
    const { result: wrongKey } = await ctx.runner.followup({
      sessionKey: `${run.sessionKey}:thread:${randomUUID()}`,
      originRunId: run.id,
      taskIds: ["bash_1"],
    });
    expect(wrongKey).toEqual({ ok: false, reason: "unknown" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.log.created.slice(createdBefore)).toEqual([]);
  });

  it("실시간으로 온 답에도 그것을 쓴 프로그램이 실린다 — 다시 불러오지 않아도 보이게", async () => {
    const { reply } = await originRun(await start());
    expect(reply.answeredBy).toEqual({ program: "claude" });
  });

  it("tasks.updated reaches channel subscribers only", async () => {
    const ctx = await start();
    const { run } = await originRun(ctx);
    const { channel: elsewhere } = (
      await rest<{ channel: Channel }>(live, "POST", "/channels", { name: "elsewhere" })
    ).body;
    const outsider = await openChannelWire(live, elsewhere.id, sockets);
    const outsiderUpdates: unknown[] = [];
    outsider.socket.on("tasks.updated", (p) => outsiderUpdates.push(p));
    const t = task(run.id);
    ctx.runner.tasks(run.sessionKey, [t]);
    const update = await poll(async () => ctx.updates.at(-1), "tasks.updated");
    expect(update).toEqual({
      channelId: ctx.channel.id,
      conversationId: run.conversationId,
      runnerConnected: true,
      // 누구의 작업인지 서버가 붙인다 — 프로그램을 바꾸기 전에 그 에이전트의 것만 센다
      tasks: [{ ...t, agentId: run.agentId }],
    });
    ctx.runner.tasks(run.sessionKey, []);
    await poll(async () => ctx.updates.length === 2, "빈 목록");
    expect(ctx.updates[1]?.tasks).toEqual([]);
    expect(outsiderUpdates).toEqual([]);
  });

  it("ignores tasks for a session of another runner", async () => {
    const ctx = await start();
    const { run } = await originRun(ctx);
    const other = await addRunner("other");
    other.runner.tasks(run.sessionKey, [task(run.id)]);
    // 내 목록이 처리된 뒤에 본다 — 남의 목록은 버렸다
    ctx.runner.tasks(run.sessionKey, [task(run.id, { taskId: "bash_mine" })]);
    await poll(async () => ctx.updates.length > 0, "내 목록");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.updates.map((u) => u.tasks.map((t) => t.taskId))).toEqual([["bash_mine"]]);
  });

  it("subscribe snapshot carries tasks", async () => {
    const ctx = await start();
    const { run } = await originRun(ctx);
    const t = task(run.id, { kind: "subagent", subagentType: "Explore", summary: "파일을 읽는 중" });
    ctx.runner.tasks(run.sessionKey, [t]);
    await poll(async () => ctx.updates.length > 0, "tasks.updated");
    const again = await ctx.log.socket.emitWithAck("channel.subscribe", { channelId: ctx.channel.id });
    if (!again.ok) throw new Error("구독 실패");
    expect(again.data.tasks).toEqual([
      { conversationId: run.conversationId, runnerConnected: true, tasks: [{ ...t, agentId: run.agentId }] },
    ]);
  });

  it("task.stop needs the same permission as run.abort", async () => {
    const ctx = await start();
    const { run } = await originRun(ctx);
    const t = task(run.id);
    ctx.runner.tasks(run.sessionKey, [t]);
    await poll(async () => ctx.updates.length > 0, "tasks.updated");
    // 없는 런 — run.abort 와 같은 NOT_FOUND
    const missing = randomUUID();
    expect(await ctx.log.socket.emitWithAck("run.abort", { runId: missing })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await ctx.log.socket.emitWithAck("task.stop", { runId: missing, taskId: t.taskId })).toMatchObject(
      { ok: false, error: { code: "NOT_FOUND" } },
    );
    // 그 런을 볼 수 있으면 러너로 간다
    expect(await ctx.log.socket.emitWithAck("task.stop", { runId: run.id, taskId: t.taskId })).toEqual({
      ok: true,
      data: null,
    });
    expect(ctx.runner.taskStops).toEqual([{ sessionKey: run.sessionKey, taskId: t.taskId }]);
    // 러너가 끄지 못했으면 ADAPTER_UNAVAILABLE
    ctx.runner.onTaskStop = () => ({ ok: false });
    expect(await ctx.log.socket.emitWithAck("task.stop", { runId: run.id, taskId: t.taskId })).toMatchObject({
      ok: false,
      error: { code: "ADAPTER_UNAVAILABLE" },
    });
    // 이미 끝난(목록에 없는) 작업은 아무것도 하지 않는다 — 끝난 런의 중지와 같다
    expect(await ctx.log.socket.emitWithAck("task.stop", { runId: run.id, taskId: "bash_gone" })).toEqual({
      ok: true,
      data: null,
    });
    expect(ctx.runner.taskStops).toHaveLength(2);
  });

  it("closing a session releases the runner session", async () => {
    const ctx = await start();
    const { run } = await originRun(ctx);
    ctx.runner.tasks(run.sessionKey, [task(run.id)]);
    await poll(async () => ctx.updates.length > 0, "tasks.updated");
    expect((await rest(live, "PATCH", `/conversations/${run.conversationId}`, { closed: true })).status).toBe(
      200,
    );
    await poll(async () => ctx.runner.releases.length > 0, "session.release");
    expect(ctx.runner.releases).toEqual([{ sessionKey: run.sessionKey }]);
    await poll(async () => ctx.updates.at(-1)?.tasks.length === 0, "목록이 빈다");
  });

  it("lost tasks after reconnect leave one notice per thread", async () => {
    const ctx = await start();
    const first = await originRun(ctx);
    const second = await originRun(ctx);
    // 같은 세션의 작업 셋 — 둘은 첫 런, 하나는 둘째 런이 띄웠다
    ctx.runner.tasks(first.run.sessionKey, [
      task(first.run.id),
      task(first.run.id, { kind: "subagent", subagentType: "Explore" }),
      task(second.run.id),
    ]);
    await poll(async () => ctx.updates.length > 0, "tasks.updated");
    ctx.runner.disconnect();
    await poll(async () => ctx.updates.at(-1)?.runnerConnected === false, "끊김 표시");
    // 다시 붙었지만(러너 재시작) 그 세션의 목록을 보내지 않는다
    await ctx.runner.reconnect();
    await ctx.log.until(
      async () =>
        systemIn(ctx.log, first.reply.id, BACKGROUND_LOST_TEXT).length === 1 &&
        systemIn(ctx.log, second.reply.id, BACKGROUND_LOST_TEXT).length === 1,
      "죽음 알림",
    );
    await poll(async () => ctx.updates.at(-1)?.tasks.length === 0, "목록이 빈다");
    await new Promise((resolve) => setTimeout(resolve, RESYNC_MS));
    expect(systemIn(ctx.log, first.reply.id, BACKGROUND_LOST_TEXT)).toHaveLength(1);
  });

  it("an empty list after reconnect clears without a notice", async () => {
    const ctx = await start();
    const { run, reply } = await originRun(ctx);
    ctx.runner.tasks(run.sessionKey, [task(run.id)]);
    await poll(async () => ctx.updates.length > 0, "tasks.updated");
    ctx.runner.disconnect();
    await poll(async () => ctx.updates.at(-1)?.runnerConnected === false, "끊김 표시");
    await ctx.runner.reconnect();
    // 끊긴 사이 작업이 끝났다 — 러너가 빈 목록을 보낸다
    ctx.runner.tasks(run.sessionKey, []);
    await poll(async () => ctx.updates.at(-1)?.tasks.length === 0, "목록이 빈다");
    await new Promise((resolve) => setTimeout(resolve, RESYNC_MS * 2));
    expect(systemIn(ctx.log, reply.id, BACKGROUND_LOST_TEXT)).toEqual([]);
  });

  it("a list resent after reconnect keeps the tasks", async () => {
    const ctx = await start();
    const { run, reply } = await originRun(ctx);
    const t = task(run.id);
    ctx.runner.tasks(run.sessionKey, [t]);
    await poll(async () => ctx.updates.length > 0, "tasks.updated");
    ctx.runner.disconnect();
    await poll(async () => ctx.updates.at(-1)?.runnerConnected === false, "끊김 표시");
    await ctx.runner.reconnect();
    ctx.runner.tasks(run.sessionKey, [t]);
    await poll(async () => ctx.updates.at(-1)?.runnerConnected === true, "다시 붙음 표시");
    await new Promise((resolve) => setTimeout(resolve, RESYNC_MS * 2));
    expect(ctx.updates.at(-1)?.tasks).toEqual([{ ...t, agentId: run.agentId }]);
    expect(systemIn(ctx.log, reply.id, BACKGROUND_LOST_TEXT)).toEqual([]);
  });

  it("runner detail counts background tasks", async () => {
    const ctx = await start();
    const { run } = await originRun(ctx);
    const detail = async () =>
      (await rest<{ runners: RunnerSummary[] }>(live, "GET", "/runners")).body.runners.find(
        (r) => r.id === ctx.tokenId,
      );
    expect((await detail())?.backgroundTasks).toBe(0);
    ctx.runner.tasks(run.sessionKey, [task(run.id), task(run.id)]);
    await poll(async () => ctx.updates.length > 0, "tasks.updated");
    expect((await detail())?.backgroundTasks).toBe(2);
  });

  it("the server announces backgroundTasks in the hello result", async () => {
    const ctx = await start();
    expect(ctx.runner.helloResult).toMatchObject({
      ok: true,
      features: [
        "programsUpdate",
        "runModel",
        "backgroundTasks",
        "runnerSettings",
        "subagentEvents",
        "documents",
        "attachmentRead",
        "board",
        "boardSelfAdd",
        "a2ui",
        "a2uiForms",
        "a2uiMedia",
        "a2uiCharts",
      ],
    });
  });

  describe("서브에이전트 활동(서브에이전트 보기 스펙 5.3)", () => {
    /** 끝난 런의 기록에 열린 서브에이전트 하나를 남긴다 — label 을 주면 옛 러너의 기록 */
    async function openSubagent(runId: string, label?: string): Promise<string> {
      const subagentRunId = randomUUID();
      const event: RunEventBody = {
        type: "SUBAGENT_STARTED",
        runId,
        subagentRunId,
        name: "Explore",
        ...(label === undefined ? {} : { label }),
      };
      await appendRunEvent(live.app.db, runId, event, new Date());
      return subagentRunId;
    }
    const inner = (runId: string, subagentRunId: string, stepName: string): RunEventBody => ({
      type: "STEP_STARTED",
      runId,
      stepName,
      subagentRunId,
    });
    const storedOf = async (runId: string) =>
      (
        await live.app.db
          .select({ payload: runEvents.payload })
          .from(runEvents)
          .where(eq(runEvents.runId, runId))
          .orderBy(runEvents.seq)
      ).map((r) => r.payload);
    const isOpen = async (runId: string, subagentRunId: string) =>
      (await openSubagents(live.app.db, runId)).has(subagentRunId);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it("끝난 런에 이어 붙인다 — seq 가 이어지고 채널 버스로 나간다", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      const sub = await openSubagent(run.id);
      const last = (await storedOf(run.id)).at(-1)?.seq ?? 0;
      const seen: Array<{ seq: number; channelId: string }> = [];
      live.app.bus.on("run.event", (p) => seen.push({ seq: p.event.seq, channelId: p.channelId }));
      ctx.runner.subagentEvents({
        sessionKey: run.sessionKey,
        originRunId: run.id,
        events: [inner(run.id, sub, "안"), { type: "SUBAGENT_FINISHED", runId: run.id, subagentRunId: sub }],
      });
      await poll(async () => !(await isOpen(run.id, sub)), "서브에이전트 끝");
      const late = (await storedOf(run.id)).filter((e) => e.seq > last);
      expect(late).toMatchObject([
        { type: "STEP_STARTED", stepName: "안", subagentRunId: sub, seq: last + 1 },
        { type: "SUBAGENT_FINISHED", seq: last + 2 },
      ]);
      expect(seen).toEqual([1, 2].map((n) => ({ seq: last + n, channelId: ctx.channel.id })));
      expect((await getRun(live.app.db, run.id))?.status).toBe("done");
    });

    it("남의 러너·다른 세션 키·모르는 서브에이전트의 것은 버린다", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      const other = await addRunner("other");
      const sub = await openSubagent(run.id);
      const before = (await storedOf(run.id)).length;
      const { background } = live.app.services;
      const frame = (subagentRunId: string, stepName: string, sessionKey = run.sessionKey) => ({
        sessionKey,
        originRunId: run.id,
        events: [inner(run.id, subagentRunId, stepName)],
      });
      background.onSubagentEvents(other.tokenId, frame(sub, "남의 러너"));
      background.onSubagentEvents(
        ctx.tokenId,
        frame(sub, "다른 세션", `${run.sessionKey}:thread:${randomUUID()}`),
      );
      background.onSubagentEvents(ctx.tokenId, frame(randomUUID(), "모르는 것"));
      background.onSubagentEvents(ctx.tokenId, { ...frame(sub, "없는 런"), originRunId: randomUUID() });
      await live.app.db.idle();
      expect(await storedOf(run.id)).toHaveLength(before);
      background.onSubagentEvents(ctx.tokenId, frame(sub, "내 것"));
      await live.app.db.idle();
      expect(await storedOf(run.id)).toHaveLength(before + 1);
    });

    it("빈 작업 목록은 서브에이전트를 닫지 않는다 — 러너가 끝 이벤트를 따로 보낸다", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      const sub = await openSubagent(run.id);
      ctx.runner.tasks(run.sessionKey, [task(run.id, { kind: "subagent", subagentRunId: sub })]);
      await poll(async () => ctx.updates.length > 0, "tasks.updated");
      ctx.runner.tasks(run.sessionKey, []);
      await poll(async () => ctx.updates.at(-1)?.tasks.length === 0, "목록이 빈다");
      expect(await isOpen(run.id, sub)).toBe(true);
    });

    it("러너가 다시 시작하면 잃은 작업의 열린 서브에이전트를 runner_restarted 로 닫는다", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      const sub = await openSubagent(run.id);
      ctx.runner.tasks(run.sessionKey, [task(run.id, { kind: "subagent", subagentRunId: sub })]);
      await poll(async () => ctx.updates.length > 0, "tasks.updated");
      ctx.runner.disconnect();
      await poll(async () => ctx.updates.at(-1)?.runnerConnected === false, "끊김 표시");
      expect(await isOpen(run.id, sub)).toBe(true);
      await ctx.runner.reconnect();
      await poll(async () => !(await isOpen(run.id, sub)), "닫힘");
      expect((await storedOf(run.id)).at(-1)).toMatchObject({
        type: "SUBAGENT_ERROR",
        subagentRunId: sub,
        message: SUBAGENT_LOST_TEXT,
        code: "runner_restarted",
      });
    });

    it("작업 목록에 없던 전경 서브에이전트도 닫는다 — 도는 런과 지금 목록의 런은 그대로 둔다", async () => {
      const ctx = await start();
      const foreground = (await originRun(ctx)).run;
      const listed = (await originRun(ctx)).run;
      const active = (await originRun(ctx)).run;
      const lost = await openSubagent(foreground.id);
      const kept = await openSubagent(listed.id);
      const busy = await openSubagent(active.id);
      const t = task(listed.id, { kind: "subagent", subagentRunId: kept });
      ctx.runner.tasks(listed.sessionKey, [t]);
      await poll(async () => ctx.updates.length > 0, "tasks.updated");
      ctx.runner.disconnect();
      await poll(async () => ctx.updates.at(-1)?.runnerConnected === false, "끊김 표시");
      await live.app.db.update(runs).set({ status: "streaming" }).where(eq(runs.id, active.id));
      // 짧은 끊김 — 같은 러너 프로세스가 다시 붙어 살아 있는 작업의 목록을 다시 보낸다
      await ctx.runner.reconnect();
      ctx.runner.tasks(listed.sessionKey, [t]);
      await poll(async () => !(await isOpen(foreground.id, lost)), "전경 서브에이전트 닫힘");
      await wait(RESYNC_MS * 2);
      expect(await isOpen(listed.id, kept)).toBe(true);
      expect(await isOpen(active.id, busy)).toBe(true);
    });

    it("다시 시작한 러너가 같은 세션에 새 작업을 알려도 옛 작업의 서브에이전트는 닫는다", async () => {
      const ctx = await start();
      const old = (await originRun(ctx)).run;
      const lost = await openSubagent(old.id);
      ctx.runner.tasks(old.sessionKey, [task(old.id, { kind: "subagent", subagentRunId: lost })]);
      await poll(async () => ctx.updates.length > 0, "tasks.updated");
      ctx.runner.disconnect();
      await poll(async () => ctx.updates.at(-1)?.runnerConnected === false, "끊김 표시");
      await ctx.runner.reconnect();
      const fresh = (await originRun(ctx)).run;
      const alive = await openSubagent(fresh.id);
      ctx.runner.tasks(fresh.sessionKey, [task(fresh.id, { kind: "subagent", subagentRunId: alive })]);
      await poll(async () => !(await isOpen(old.id, lost)), "옛 서브에이전트 닫힘");
      expect(await isOpen(fresh.id, alive)).toBe(true);
    });

    it("옛 러너의 기록(label)은 닫지 않는다 — 옛 판으로 붙어도, 새 판으로 올려 붙어도", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      const other = (await originRun(ctx)).run;
      const old = await openSubagent(run.id, "Explore");
      ctx.runner.tasks(run.sessionKey, [task(run.id, { kind: "subagent" })]);
      await poll(async () => ctx.updates.length > 0, "tasks.updated");
      // 정상으로 끝났다 — 옛 러너는 목록만 비우고 끝 이벤트를 보내지 않는다
      ctx.runner.tasks(run.sessionKey, []);
      await poll(async () => ctx.updates.at(-1)?.tasks.length === 0, "목록이 빈다");
      const before = (await storedOf(run.id)).length;
      for (const capabilities of [BG_CAPABILITIES.filter((c) => c !== "subagentEvents"), BG_CAPABILITIES]) {
        // 판정이 실제로 돌았는지는 새 기록이 닫히는 것으로 본다
        const lost = await openSubagent(other.id);
        await ctx.runner.reconnect({ hello: { capabilities } });
        await poll(async () => !(await isOpen(other.id, lost)), "새 기록은 닫힘");
        expect(await isOpen(run.id, old)).toBe(true);
        expect(await storedOf(run.id)).toHaveLength(before);
      }
    });

    it("다시 붙은 뒤 목록에 나온 런은 판정 직전에 목록이 비어도 닫지 않는다 — 진짜 끝을 받는다", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      const other = (await originRun(ctx)).run;
      const sub = await openSubagent(run.id);
      const lost = await openSubagent(other.id);
      const t = task(run.id, { kind: "subagent", subagentRunId: sub });
      ctx.runner.tasks(run.sessionKey, [t]);
      await poll(async () => ctx.updates.length > 0, "tasks.updated");
      ctx.runner.disconnect();
      await poll(async () => ctx.updates.at(-1)?.runnerConnected === false, "끊김 표시");
      await ctx.runner.reconnect();
      ctx.runner.tasks(run.sessionKey, [t]);
      await poll(async () => ctx.updates.at(-1)?.runnerConnected === true, "다시 붙음 표시");
      ctx.runner.tasks(run.sessionKey, []);
      await poll(async () => ctx.updates.at(-1)?.tasks.length === 0, "목록이 빈다");
      await poll(async () => !(await isOpen(other.id, lost)), "판정이 돌았다");
      ctx.runner.subagentEvents({
        sessionKey: run.sessionKey,
        originRunId: run.id,
        events: [{ type: "SUBAGENT_FINISHED", runId: run.id, subagentRunId: sub }],
      });
      await poll(async () => !(await isOpen(run.id, sub)), "서브에이전트 끝");
      expect((await storedOf(run.id)).at(-1)).toMatchObject({
        type: "SUBAGENT_FINISHED",
        subagentRunId: sub,
      });
    });

    it("앞 연결에서 목록에 나온 런은 다음에 다시 붙은 뒤 목록에 없으면 닫는다", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      const sub = await openSubagent(run.id);
      const t = task(run.id, { kind: "subagent", subagentRunId: sub });
      await ctx.runner.reconnect();
      ctx.runner.tasks(run.sessionKey, [t]);
      await poll(async () => ctx.updates.at(-1)?.tasks.length === 1, "tasks.updated");
      ctx.runner.disconnect();
      await poll(async () => ctx.updates.at(-1)?.runnerConnected === false, "끊김 표시");
      await ctx.runner.reconnect();
      await poll(async () => !(await isOpen(run.id, sub)), "닫힘");
    });

    it("창 안에서 또 끊긴 채 창이 지나면 닫지 않는다", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      await ctx.runner.reconnect();
      const sub = await openSubagent(run.id);
      ctx.runner.disconnect();
      await wait(RESYNC_MS * 3);
      expect(await isOpen(run.id, sub)).toBe(true);
      await ctx.runner.reconnect();
      await poll(async () => !(await isOpen(run.id, sub)), "다시 붙고 창이 지나 닫힘");
    });

    it("창 안에서 끊겼다 곧 붙으면 창을 처음부터 다시 센다", async () => {
      const ctx = await start();
      const { run } = await originRun(ctx);
      const closedAt: number[] = [];
      live.app.bus.on("run.event", (p) => {
        if (p.event.type === "SUBAGENT_ERROR") closedAt.push(performance.now());
      });
      await ctx.runner.reconnect();
      const sub = await openSubagent(run.id);
      await wait(RESYNC_MS / 2);
      expect(await isOpen(run.id, sub)).toBe(true);
      const again = performance.now();
      await ctx.runner.reconnect();
      await poll(async () => !(await isOpen(run.id, sub)), "닫힘");
      await wait(RESYNC_MS);
      expect(closedAt).toHaveLength(1);
      // 앞 창의 타이머가 남았으면 절반쯤에 닫힌다. 타이머 오차 몫으로 조금 뺀다
      expect((closedAt[0] ?? 0) - again).toBeGreaterThanOrEqual(RESYNC_MS - 20);
    });
  });
});
