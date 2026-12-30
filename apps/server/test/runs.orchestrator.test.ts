import { AdapterError } from "@dodok/openclaw-adapter";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  type AdapterStatus,
  type Message,
  type OutboundMessage,
  type Run,
  type RunEvent,
  type RunState,
  SUBAGENT_EVENTS_MAX,
  runnerFailureMessage,
  runnerFailureText,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunEventBody } from "../src/adapters/types";
import { type DbOrTx, one } from "../src/db/client";
import {
  agentSessions,
  agents,
  attachments,
  componentInteractions,
  conversations,
  messageReactions,
  messages,
  runEvents,
  runnerProjects,
  runs,
  users,
} from "../src/db/schema";
import { addMember, createChannel, updateChannel } from "../src/modules/channels/service";
import {
  createAgentMessage,
  createUserMessage,
  getMessage,
  rowToMessage,
} from "../src/modules/messages/service";
import type { RunPlan } from "../src/modules/router/decide";
import {
  DEFAULT_RUN_TIMEOUTS,
  type OrchestratorDeps,
  type OrchestratorLogger,
  REASONING_MAX_CHARS,
  REASONING_TRUNCATED_EVENT,
  type RunTimeouts,
  createOrchestrator,
} from "../src/modules/runs/orchestrator";
import { createAdapterRegistry } from "../src/adapters/registry";
import { getRun, insertRun, listRunEvents, updateRun } from "../src/modules/runs/store";
import { ensureSession } from "../src/modules/sessions/service";
import { ServerBus } from "../src/realtime/bus";
import { holdLine, newTestDb, rawSql } from "./helpers/db";
import { FAKE_GATEWAY_ID, fakeGatewayStatus, insertGateway } from "./helpers/gateways";
import { insertRunnerToken, seedAgentSession, seedChannelWithAgent, seedConversation } from "./helpers/seed";

type Ids = Awaited<ReturnType<typeof seedChannelWithAgent>>;

async function systemMessages(db: DbOrTx): Promise<Message[]> {
  return (await db.select().from(messages).where(eq(messages.kind, "system"))).map(rowToMessage);
}

/** 브리지(그 Gateway 의 플러그인)가 올린 미묶음 첨부 행 — 블롭 없이 묶기만 볼 때 */
async function bridgeAttachment(db: DbOrTx, channelId: string, gatewayId = FAKE_GATEWAY_ID): Promise<string> {
  const id = uuid();
  await db.insert(attachments).values({
    id,
    channelId,
    uploaderType: "bridge",
    uploaderId: null,
    gatewayId,
    kind: "file",
    name: "r.pdf",
    mime: "application/pdf",
    size: 10,
    sha256: "0".repeat(64),
    messageId: null,
    createdAt: new Date(),
  });
  return id;
}

/** 런 상한을 재는 옛 시험의 값 — 기본값은 이제 상한 없음이다 */
const RUN_MS = 600_000;

async function setup(
  opts: { timeouts?: Partial<RunTimeouts>; approvals?: OrchestratorDeps["approvals"] } = {},
) {
  const db = await newTestDb();
  const bus = new ServerBus();
  const adapter = new FakeAdapter();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const onAgentMessage = vi.fn(async (_message: Message, _run: Run) => {});
  const ids = await seedChannelWithAgent(db);
  // 앱 부팅처럼 에이전트의 Gateway 를 어댑터에도 넣는다(연결별 플러그인 상태가 여기서 나온다)
  adapter.upsertGateway(await insertGateway(db, ids.workspaceId));
  const states: RunState[] = [];
  const events: RunEvent[] = [];
  bus.on("run.state", (p) => states.push(p.run));
  bus.on("run.event", (p) => events.push(p.event));
  const orch = createOrchestrator({
    db,
    workspaceId: ids.workspaceId,
    bus,
    registry: createAdapterRegistry([adapter]),
    logger: logger as unknown as OrchestratorLogger,
    onAgentMessage,
    timeouts: opts.timeouts,
    ...(opts.approvals ? { approvals: opts.approvals } : {}),
  });

  let n = 0;
  const say = async (bodyMd = "@dev 안녕", at: Ids = ids, threadRootId?: string) =>
    createUserMessage(db, bus, {
      conversationId: at.conversationId,
      authorId: at.userId,
      bodyMd,
      clientMsgId: `c${++n}`,
      threadRootId,
    });
  const enqueue = async (said?: Message, plan: Partial<RunPlan & { channelId: string }> = {}) => {
    const message = said ?? (await say());
    return orch.enqueueRun(
      {
        agentId: ids.agentId,
        channelId: message.channelId,
        conversationId: message.conversationId,
        triggerKind: "mention",
        rootMessageId: message.id,
        relayDepth: 0,
        ...plan,
      },
      { message },
    );
  };
  const sessionKey = `agent:dev:dodok:channel:${ids.conversationId}`;
  const outbound = (over: Partial<OutboundMessage> = {}): OutboundMessage => ({
    outboundId: `out-${++n}`,
    conversationId: ids.conversationId,
    agentId: "dev",
    sessionKey,
    text: "답입니다",
    attachmentIds: [],
    ts: new Date().toISOString(),
    ...over,
  });
  const runOf = async (id: string) => {
    const run = await getRun(db, id);
    if (!run) throw new Error(`run ${id} missing`);
    return run;
  };
  const eventsOf = async (runId: string) => listRunEvents(db, runId, 0);
  // fake timers 는 advanceTimersByTimeAsync 가 실제 setImmediate 로 한 번 양보해 대기 중인 프로미스를 비운다
  const flush = () => vi.advanceTimersByTimeAsync(0);

  return {
    db,
    bus,
    adapter,
    logger,
    onAgentMessage,
    orch,
    states,
    events,
    say,
    enqueue,
    sessionKey,
    outbound,
    runOf,
    eventsOf,
    flush,
    ...ids,
  };
}

describe("orchestrator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("enqueue 는 queued 런과 RUN_QUEUED 를 만들고 즉시 디스패치한다(같은 세션에 진행 중 런이 없을 때)", async () => {
    const t = await setup();
    const message = await t.say("@dev 안녕");
    const run = await t.enqueue(message);

    expect(run).toMatchObject({
      status: "queued",
      channelId: t.channelId,
      agentId: t.agentId,
      triggerKind: "mention",
      triggerMessageId: message.id,
      rootMessageId: message.id,
      sessionKey: t.sessionKey,
      hasCanonical: false,
    });
    expect(await t.eventsOf(run.id)).toEqual([
      { type: "RUN_QUEUED", runId: run.id, position: 0, seq: 1, ts: expect.any(String) },
    ]);
    expect(t.events.map((e) => e.type)).toEqual(["RUN_QUEUED"]);
    expect(t.states).toEqual([expect.objectContaining({ id: run.id, status: "queued" })]);

    expect(t.adapter.calls.send).toHaveLength(1);
    const inbound = t.adapter.calls.send[0];
    expect(inbound?.runId).toBe(run.id);
    expect(inbound?.kind).toBe("message");
    expect(inbound?.sessionKey).toBe(t.sessionKey);
    expect(inbound?.context.recentMessages).toEqual(expect.any(Array));

    await t.flush();
    expect(await t.runOf(run.id)).toMatchObject({ status: "queued", providerRunId: run.id });
    await t.orch.stop();
    await vi.advanceTimersByTimeAsync(120_000); // stop 이 타이머를 모두 풀었다
    expect((await t.runOf(run.id)).status).toBe("queued");
  });

  it("gather run carries the delegation message as trigger and gather in run.state", async () => {
    const t = await setup();
    const m = await t.say("@dev 일 맡김");
    const run = await t.orch.enqueueRun(
      {
        agentId: t.agentId,
        channelId: m.channelId,
        conversationId: m.conversationId,
        triggerKind: "gather",
        rootMessageId: m.id,
        relayDepth: 1,
      },
      { gather: { delegationId: m.id, messageId: m.id, text: "[위임 결과] 맡긴 글: 일" } },
    );
    expect(run).toMatchObject({ triggerKind: "gather", triggerMessageId: m.id });
    expect(t.states.at(-1)).toMatchObject({ id: run.id, gather: true, triggerMessageId: m.id });
    const inbound = t.adapter.calls.send[0];
    expect(inbound?.kind).toBe("interaction");
    expect(inbound?.message).toMatchObject({
      id: m.id,
      author: { type: "system", handle: "dodok", displayName: "위임 결과" },
      text: "[위임 결과] 맡긴 글: 일",
    });
    await t.orch.stop();
  });

  it("같은 세션의 두 번째 런은 첫 런이 끝날 때까지 send 되지 않는다", async () => {
    const t = await setup();
    const first = await t.enqueue(await t.say("@dev 하나"));
    const second = await t.enqueue(await t.say("@dev 둘"));
    await t.flush();
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id]);
    expect(await t.eventsOf(second.id)).toEqual([
      expect.objectContaining({ type: "RUN_QUEUED", position: 1 }),
    ]);

    // 대기 중인 런에는 queued 타이머가 없다 — 앞 런이 오래 걸려도 대기 런은 TIMEOUT 되지 않는다
    await t.orch.signal(first.id, { kind: "gateway_started" });
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await t.runOf(second.id)).status).toBe("queued");

    await t.orch.signal(first.id, { kind: "gateway_final" });
    expect(t.adapter.calls.send).toHaveLength(1);
    await t.orch.signal(first.id, { kind: "canonical_received" });
    expect(await t.runOf(first.id)).toMatchObject({ status: "done", finalSource: "plugin" });
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id, second.id]);
    await t.orch.stop();
  });

  it("adoptRun puts waiting runs of the session behind it", async () => {
    const t = await setup({ timeouts: { runMs: RUN_MS } });
    const first = await t.enqueue(await t.say("@dev 하나"));
    const second = await t.enqueue(await t.say("@dev 둘"));
    await t.flush();
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id]);
    const root = await t.say("응답 스레드 루트");
    const adopted = await t.orch.adoptRun(
      {
        agentId: t.agentId,
        channelId: t.channelId,
        conversationId: t.conversationId,
        triggerKind: "background",
        rootMessageId: first.rootMessageId,
        relayDepth: 0,
      },
      {
        message: root,
        requestedBy: null,
        backgroundOriginRunId: first.id,
        threadRootId: root.id,
        sessionKey: t.sessionKey,
        connectionId: FAKE_GATEWAY_ID,
      },
    );
    // 큐에 서지 않고 곧바로 도는 중 — send 없이(러너가 이미 턴을 열었다)
    expect(adopted).toMatchObject({
      status: "streaming",
      triggerKind: "background",
      backgroundOriginRunId: first.id,
      threadRootId: root.id,
      sessionKey: t.sessionKey,
      providerRunId: adopted.id,
    });
    expect(adopted.startedAt).toBeDefined();
    expect((await t.eventsOf(adopted.id)).map((e) => e.type)).toEqual(["RUN_STARTED", "STATE_SNAPSHOT"]);
    expect(t.adapter.calls.send).toHaveLength(1);

    // 앞 런이 끝나도 기다리던 런은 추가 응답 런 뒤다
    await t.orch.signal(first.id, { kind: "gateway_final" });
    await t.orch.signal(first.id, { kind: "canonical_received" });
    await t.flush();
    expect((await t.runOf(first.id)).status).toBe("done");
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id]);
    expect((await t.runOf(second.id)).status).toBe("queued");

    await t.orch.signal(adopted.id, { kind: "gateway_final" });
    await t.orch.signal(adopted.id, { kind: "canonical_received" });
    await t.flush();
    expect((await t.runOf(adopted.id)).status).toBe("done");
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id, second.id]);

    // 추가 응답 런에도 런 상한이 걸린다(그 턴의 시간 — 스펙 5.5)
    const again = await t.orch.adoptRun(
      {
        agentId: t.agentId,
        channelId: t.channelId,
        conversationId: t.conversationId,
        triggerKind: "background",
        rootMessageId: first.rootMessageId,
        relayDepth: 0,
      },
      {
        message: root,
        backgroundOriginRunId: first.id,
        threadRootId: root.id,
        sessionKey: t.sessionKey,
        connectionId: FAKE_GATEWAY_ID,
      },
    );
    await vi.advanceTimersByTimeAsync(RUN_MS);
    expect(await t.runOf(again.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
    await t.orch.stop();
  });

  it("adoptRun refuses a closed session without making a run", async () => {
    const t = await setup();
    const first = await t.enqueue(await t.say("@dev 하나"));
    const root = await t.say("루트");
    await t.db
      .update(conversations)
      .set({ closedAt: new Date() })
      .where(eq(conversations.id, t.conversationId));
    await expect(
      t.orch.adoptRun(
        {
          agentId: t.agentId,
          channelId: t.channelId,
          conversationId: t.conversationId,
          triggerKind: "background",
          rootMessageId: first.rootMessageId,
          relayDepth: 0,
        },
        {
          message: root,
          backgroundOriginRunId: first.id,
          threadRootId: root.id,
          sessionKey: t.sessionKey,
          connectionId: FAKE_GATEWAY_ID,
        },
      ),
    ).rejects.toMatchObject({ body: { code: "FORBIDDEN" } });
    expect(t.states.filter((s) => s.id !== first.id)).toEqual([]);
    await t.orch.stop();
  });

  it("queued event carries heldSlots", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    // 러너 어댑터가 러너 ack 의 heldSlots 를 RUN_QUEUED 에 싣는다 — 서버는 그대로 저장·팬아웃한다(D7)
    t.adapter.emit({
      kind: "run_event",
      runId: run.id,
      event: { type: "RUN_QUEUED", runId: run.id, position: 1, heldSlots: 2 },
    });
    await t.flush();
    expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({
      type: "RUN_QUEUED",
      position: 1,
      heldSlots: 2,
    });
    expect(t.events.at(-1)).toMatchObject({ type: "RUN_QUEUED", heldSlots: 2 });
    await t.orch.stop();
  });

  it("gateway_started·text_delta·tool_start/end·gateway_final 이 상태를 전이시키고 run.state 를 팬아웃한다", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    const signal = (s: Parameters<typeof t.orch.signal>[1], snapshotText?: string) =>
      t.adapter.emit({
        kind: "run_signal",
        runId: run.id,
        signal: s,
        ...(snapshotText ? { snapshotText } : {}),
      });

    signal({ kind: "gateway_started" });
    t.adapter.emit({
      kind: "run_event",
      runId: run.id,
      event: { type: "TEXT_MESSAGE_START", runId: run.id, messageId: run.id, role: "assistant" },
    });
    signal({ kind: "text_delta" });
    signal({ kind: "tool_start" });
    signal({ kind: "tool_start" });
    signal({ kind: "tool_end", openTools: 1 });
    signal({ kind: "tool_end", openTools: 0 });
    signal({ kind: "gateway_started" }); // 이미 streaming — RUN_STARTED 를 다시 만들지 않는다
    signal({ kind: "gateway_final" }, "스냅샷");
    await t.flush();

    expect(t.states.map((s) => s.status)).toEqual(["queued", "streaming", "tool", "streaming", "finalizing"]);
    const stored = await t.eventsOf(run.id);
    expect(stored.map((e) => e.type)).toEqual([
      "RUN_QUEUED",
      "RUN_STARTED",
      "STATE_SNAPSHOT",
      "TEXT_MESSAGE_START",
      "STATE_SNAPSHOT",
      "STATE_SNAPSHOT",
      "STATE_SNAPSHOT",
    ]);
    expect(stored[1]).toEqual({
      type: "RUN_STARTED",
      runId: run.id,
      threadId: t.channelId,
      agentId: t.agentId,
      sessionKey: t.sessionKey,
      providerRunId: run.id,
      seq: 2,
      ts: expect.any(String),
    });
    expect(stored.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(t.events).toEqual(stored);
    expect((await t.runOf(run.id)).startedAt).toEqual(expect.any(String));

    // 어댑터 run_signal 의 snapshotText 가 finalizing 상한에서 쓰인다
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "gateway" });
    expect(
      (await t.db.select().from(messages).where(eq(messages.runId, run.id))).map((m) => m.bodyMd),
    ).toEqual(["스냅샷"]);
    await t.orch.stop();
  });

  it("50ms 안의 TEXT_MESSAGE_CONTENT 는 하나로 합쳐 저장·전송된다", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_started" });
    const content = (delta: string) =>
      t.adapter.emit({
        kind: "run_event",
        runId: run.id,
        event: { type: "TEXT_MESSAGE_CONTENT", runId: run.id, messageId: run.id, delta },
      });
    const contents = async () => (await t.eventsOf(run.id)).filter((e) => e.type === "TEXT_MESSAGE_CONTENT");
    const sent = () => t.events.filter((e) => e.type === "TEXT_MESSAGE_CONTENT");

    content("a");
    await t.db.idle();
    await vi.advanceTimersByTimeAsync(30);
    content("b");
    content("c");
    await t.db.idle();
    expect(await contents()).toEqual([]);
    await vi.advanceTimersByTimeAsync(19);
    expect(await contents()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1); // 첫 조각 기준 50ms — 뒤 조각이 타이머를 다시 걸지 않는다
    expect(await contents()).toEqual([
      expect.objectContaining({ runId: run.id, messageId: run.id, delta: "abc" }),
    ]);
    expect(sent()).toHaveLength(1);

    // 다른 종류의 이벤트가 오면 버퍼를 먼저 flush 해 순서를 지킨다
    content("d");
    t.adapter.emit({
      kind: "run_event",
      runId: run.id,
      event: { type: "TOOL_CALL_START", runId: run.id, toolCallId: "t1", toolCallName: "exec" },
    });
    t.adapter.emit({
      kind: "run_event",
      runId: run.id,
      event: { type: "TOOL_CALL_ARGS", runId: run.id, toolCallId: "t1", delta: '{"a":' },
    });
    t.adapter.emit({
      kind: "run_event",
      runId: run.id,
      event: { type: "TOOL_CALL_ARGS", runId: run.id, toolCallId: "t1", delta: "1}" },
    });
    await t.db.idle();
    await t.orch.signal(run.id, { kind: "gateway_error", code: "boom", message: "x" }); // 종료 시 flush
    expect(
      (await t.eventsOf(run.id))
        .filter((e) => ["TEXT_MESSAGE_CONTENT", "TOOL_CALL_START", "TOOL_CALL_ARGS"].includes(e.type))
        .map((e) => ("delta" in e ? `${e.type}:${e.delta}` : e.type)),
    ).toEqual([
      "TEXT_MESSAGE_CONTENT:abc",
      "TEXT_MESSAGE_CONTENT:d",
      "TOOL_CALL_START",
      'TOOL_CALL_ARGS:{"a":1}',
    ]);
    expect(t.events).toEqual(await t.eventsOf(run.id));
    await t.orch.stop();
  });

  describe("추론 델타(REASONING_MESSAGE_CONTENT)", () => {
    async function reasoningRun() {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      const emit = (event: RunEventBody) => t.adapter.emit({ kind: "run_event", runId: run.id, event });
      const reasoning = (delta: string, messageId = "r0") =>
        emit({ type: "REASONING_MESSAGE_CONTENT", runId: run.id, messageId, delta });
      const text = (delta: string) =>
        emit({ type: "TEXT_MESSAGE_CONTENT", runId: run.id, messageId: run.id, delta });
      const stored = async () =>
        (await t.eventsOf(run.id))
          .filter((e) =>
            ["REASONING_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT", "CUSTOM", "TOOL_CALL_START"].includes(
              e.type,
            ),
          )
          .map((e) =>
            "delta" in e ? `${e.type}:${e.delta}` : e.type === "CUSTOM" ? `CUSTOM:${e.name}` : e.type,
          );
      return { t, run, emit, reasoning, text, stored };
    }

    it("텍스트 델타와 같은 규칙으로 합쳐 저장·전송된다 — 첫 조각 기준 50ms, messageId 가 바뀌면 끊는다", async () => {
      const { t, run, reasoning, stored } = await reasoningRun();
      reasoning("가");
      await t.db.idle();
      await vi.advanceTimersByTimeAsync(30);
      reasoning("나");
      reasoning("다", "r1");
      await t.db.idle();
      expect(await stored()).toEqual(["REASONING_MESSAGE_CONTENT:가나"]);
      await vi.advanceTimersByTimeAsync(49);
      expect(await stored()).toEqual(["REASONING_MESSAGE_CONTENT:가나"]);
      await vi.advanceTimersByTimeAsync(1); // 새 버퍼는 제 첫 조각 기준 50ms
      expect(await stored()).toEqual(["REASONING_MESSAGE_CONTENT:가나", "REASONING_MESSAGE_CONTENT:다"]);
      expect(t.events).toEqual(await t.eventsOf(run.id));
      await t.orch.stop();
    });

    it("텍스트와 섞여 와도 서로의 버퍼를 끊지 않는다 — 줄마다 순서 보존, 다른 이벤트가 오면 둘 다 먼저 저장", async () => {
      const { t, run, emit, reasoning, text, stored } = await reasoningRun();
      reasoning("생");
      text("답");
      reasoning("각");
      text("변");
      await t.db.idle();
      expect(await stored()).toEqual([]);
      emit({ type: "TOOL_CALL_START", runId: run.id, toolCallId: "t1", toolCallName: "exec" });
      await t.db.idle();
      expect(await stored()).toEqual([
        "REASONING_MESSAGE_CONTENT:생각",
        "TEXT_MESSAGE_CONTENT:답변",
        "TOOL_CALL_START",
      ]);
      expect(t.events).toEqual(await t.eventsOf(run.id));
      await t.orch.stop();
    });

    it("런의 추론이 20,000자를 넘으면 잘라 저장하고 reasoning_truncated 를 한 번 — 뒤 추론은 버리고 답 글은 계속", async () => {
      const { t, run, reasoning, text, stored } = await reasoningRun();
      reasoning("a".repeat(REASONING_MAX_CHARS - 3));
      reasoning("bcdef");
      reasoning("버림");
      text("답");
      reasoning("또 버림", "r1");
      text("글");
      await t.db.idle();
      await t.orch.signal(run.id, { kind: "gateway_error", code: "boom", message: "x" }); // 종료 시 flush
      expect(await stored()).toEqual([
        `REASONING_MESSAGE_CONTENT:${"a".repeat(REASONING_MAX_CHARS - 3)}bcd`,
        `CUSTOM:${REASONING_TRUNCATED_EVENT}`,
        "TEXT_MESSAGE_CONTENT:답글",
      ]);
      const total = (await t.eventsOf(run.id))
        .flatMap((e) => (e.type === "REASONING_MESSAGE_CONTENT" ? [e.delta] : []))
        .join("");
      expect(total).toHaveLength(REASONING_MAX_CHARS);
      expect(t.events).toEqual(await t.eventsOf(run.id));
      await t.orch.stop();
    });

    it("상한에 꼭 맞으면 잘림 표시가 없다 — 그 뒤 한 글자가 오면 그때 표시", async () => {
      const { t, reasoning, stored } = await reasoningRun();
      reasoning("a".repeat(REASONING_MAX_CHARS));
      await t.db.idle();
      await vi.advanceTimersByTimeAsync(50);
      expect(await stored()).toEqual([`REASONING_MESSAGE_CONTENT:${"a".repeat(REASONING_MAX_CHARS)}`]);
      reasoning("b");
      reasoning("c");
      await t.db.idle();
      expect(await stored()).toEqual([
        `REASONING_MESSAGE_CONTENT:${"a".repeat(REASONING_MAX_CHARS)}`,
        `CUSTOM:${REASONING_TRUNCATED_EVENT}`,
      ]);
      await t.orch.stop();
    });
  });

  describe("서브에이전트 활동(서브에이전트 보기 스펙 5.3)", () => {
    /** 저장된 그대로 — 재생의 거름(S17)을 지나지 않는다 */
    const storedOf = async (t: Awaited<ReturnType<typeof setup>>, runId: string) =>
      (
        await t.db
          .select({ payload: runEvents.payload })
          .from(runEvents)
          .where(eq(runEvents.runId, runId))
          .orderBy(runEvents.seq)
      ).map((r) => r.payload);
    async function running() {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      t.adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
      await t.db.idle();
      const event = (e: Record<string, unknown>) =>
        t.adapter.emit({
          kind: "run_event",
          runId: run.id,
          event: { runId: run.id, ...e } as unknown as RunEventBody,
        });
      return { t, run, event, sub: uuid() };
    }

    it("소속 붙은 글은 MEDIA: 필터·코얼레싱을 지나지 않고 그대로 저장된다", async () => {
      const { t, run, event, sub } = await running();
      event({ type: "TEXT_MESSAGE_CONTENT", messageId: "main", delta: "본 " });
      event({ type: "SUBAGENT_STARTED", subagentRunId: sub, label: "Explore" });
      await t.db.idle();
      const inner = { type: "TEXT_MESSAGE_CONTENT", messageId: "s", delta: "MEDIA:/tmp/a.png\n글" };
      event({ ...inner, subagentRunId: sub });
      event({ type: "TOOL_CALL_ARGS", toolCallId: "x", delta: "{}", subagentRunId: sub });
      await t.db.idle();
      const stored = await storedOf(t, run.id);
      expect(stored.at(-2)).toMatchObject({ ...inner, subagentRunId: sub });
      expect(stored.at(-1)).toMatchObject({ type: "TOOL_CALL_ARGS", delta: "{}", subagentRunId: sub });
      // 옛 러너의 label 은 name 으로 저장된다
      expect(stored.find((e) => e.type === "SUBAGENT_STARTED")).toMatchObject({ name: "Explore" });
      expect(t.events.at(-2)).toMatchObject({ ...inner, subagentRunId: sub });
      // 본 답의 이어지는 델타는 서브에이전트 글과 섞이지 않는다
      event({ type: "TEXT_MESSAGE_CONTENT", messageId: "main", delta: "답" });
      event({ type: "TEXT_MESSAGE_END", messageId: "main" });
      await t.db.idle();
      const main = (await storedOf(t, run.id)).flatMap((e) =>
        e.type === "TEXT_MESSAGE_CONTENT" && e.subagentRunId === undefined ? [e.delta] : [],
      );
      expect(main.join("")).toBe("본 답");
      await t.orch.stop();
    });

    it("소속 붙은 추론은 런의 추론 상한을 쓰지 않는다", async () => {
      const { t, run, event, sub } = await running();
      event({ type: "SUBAGENT_STARTED", subagentRunId: sub, name: "Explore" });
      await t.db.idle();
      const long = "a".repeat(REASONING_MAX_CHARS + 1);
      event({ type: "REASONING_MESSAGE_CONTENT", messageId: "s", delta: long, subagentRunId: sub });
      event({ type: "REASONING_MESSAGE_CONTENT", messageId: "m", delta: "본 생각" });
      event({ type: "REASONING_MESSAGE_END", messageId: "m" });
      await t.db.idle();
      const stored = await storedOf(t, run.id);
      expect(stored.flatMap((e) => (e.type === "REASONING_MESSAGE_CONTENT" ? [e.delta] : []))).toEqual([
        long,
        "본 생각",
      ]);
      expect(stored.some((e) => e.type === "CUSTOM")).toBe(false);
      await t.orch.stop();
    });

    it("사람이 중지한 런에 러너의 final 전까지 오는 서브에이전트 끝은 저장한다 — 본 답 이벤트는 버린다", async () => {
      const { t, run, event, sub } = await running();
      event({ type: "SUBAGENT_STARTED", subagentRunId: sub, name: "Explore" });
      await t.db.idle();
      await t.orch.abort(run.id);
      expect((await t.runOf(run.id)).status).toBe("aborted");
      const before = (await storedOf(t, run.id)).length;
      event({ type: "STEP_STARTED", stepName: "본 답" });
      event({ type: "SUBAGENT_ERROR", subagentRunId: sub, message: "중지", code: "stopped" });
      await t.db.idle();
      expect((await storedOf(t, run.id)).slice(before).map((e) => e.type)).toEqual(["SUBAGENT_ERROR"]);
      await t.orch.stop();
    });

    it("appendLateSubagentEvents 는 열린 서브에이전트와 그것이 띄운 것만 seq 를 이어 저장하고 팬아웃한다", async () => {
      const { t, run, event, sub } = await running();
      event({ type: "SUBAGENT_STARTED", subagentRunId: sub, name: "Explore" });
      await t.db.idle();
      await t.orch.abort(run.id);
      const last = (await storedOf(t, run.id)).at(-1)?.seq ?? 0;
      const [child, stranger] = [uuid(), uuid()];
      const step = (subagentRunId: string, stepName: string): RunEventBody => ({
        type: "STEP_STARTED",
        runId: run.id,
        stepName,
        subagentRunId,
      });
      const started = (subagentRunId: string, parentSubagentRunId?: string): RunEventBody => ({
        type: "SUBAGENT_STARTED",
        runId: run.id,
        subagentRunId,
        name: "Explore",
        ...(parentSubagentRunId === undefined ? {} : { parentSubagentRunId }),
      });
      t.events.length = 0;
      await t.orch.appendLateSubagentEvents(await t.runOf(run.id), [
        step(sub, "하나"),
        step(stranger, "모르는 것"),
        started(stranger), // 부모가 없는 새 시작
        started(uuid(), stranger),
        started(child, sub),
        step(child, "둘"),
        { type: "SUBAGENT_FINISHED", runId: run.id, subagentRunId: sub },
        step(sub, "끝난 뒤"),
        step(child, "셋"),
      ]);
      const late = (await storedOf(t, run.id)).filter((e) => e.seq > last);
      expect(late.map((e) => [e.seq - last, e.type, "stepName" in e ? e.stepName : ""])).toEqual([
        [1, "STEP_STARTED", "하나"],
        [2, "SUBAGENT_STARTED", ""],
        [3, "STEP_STARTED", "둘"],
        [4, "SUBAGENT_FINISHED", ""],
        [5, "STEP_STARTED", "셋"],
      ]);
      expect(t.events).toEqual(late);
      expect(t.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ runId: run.id, dropped: 4 }),
        "late subagent events dropped",
      );
      expect((await t.runOf(run.id)).status).toBe("aborted");
      await t.orch.stop();
    });

    it("appendLateSubagentEvents 는 이미 기록에 있는 id 의 시작을 버린다 — 끝난 것을 다시 열지 않는다", async () => {
      const { t, run, event, sub } = await running();
      const [ended, child] = [uuid(), uuid()];
      event({ type: "SUBAGENT_STARTED", subagentRunId: sub, name: "Explore" });
      event({ type: "SUBAGENT_STARTED", subagentRunId: ended, name: "Explore", parentSubagentRunId: sub });
      event({ type: "SUBAGENT_FINISHED", subagentRunId: ended });
      await t.db.idle();
      await t.orch.abort(run.id);
      const last = (await storedOf(t, run.id)).at(-1)?.seq ?? 0;
      const started = (subagentRunId: string): RunEventBody => ({
        type: "SUBAGENT_STARTED",
        runId: run.id,
        subagentRunId,
        name: "Explore",
        parentSubagentRunId: sub,
      });
      const step = (subagentRunId: string): RunEventBody => ({
        type: "STEP_STARTED",
        runId: run.id,
        stepName: "안",
        subagentRunId,
      });
      await t.orch.appendLateSubagentEvents(await t.runOf(run.id), [
        started(ended), // 끝난 것
        step(ended),
        started(child),
        started(child), // 같은 묶음 안에서 두 번
        { type: "SUBAGENT_FINISHED", runId: run.id, subagentRunId: child },
        started(child), // 같은 묶음 안에서 끝난 것
        step(child),
      ]);
      const late = (await storedOf(t, run.id)).filter((e) => e.seq > last);
      expect(late.map((e) => [e.type, "subagentRunId" in e ? e.subagentRunId : ""])).toEqual([
        ["SUBAGENT_STARTED", child],
        ["SUBAGENT_FINISHED", child],
      ]);
      await t.orch.stop();
    });

    it("답 메시지를 지운 런에 이어 붙은 글·생각 조각은 저장만 하고 팬아웃하지 않는다", async () => {
      const { t, run, event, sub } = await running();
      event({ type: "SUBAGENT_STARTED", subagentRunId: sub, name: "Explore" });
      await t.db.idle();
      const reply = await createAgentMessage(t.db, t.bus, {
        conversationId: t.conversationId,
        agentId: t.agentId,
        runId: run.id,
        externalId: "deleted",
        bodyMd: "답",
      });
      await t.orch.abort(run.id);
      await t.db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, reply.id));
      const last = (await storedOf(t, run.id)).at(-1)?.seq ?? 0;
      t.events.length = 0;
      const head = { runId: run.id, subagentRunId: sub };
      await t.orch.appendLateSubagentEvents(await t.runOf(run.id), [
        { type: "TEXT_MESSAGE_START", ...head, messageId: "s", role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", ...head, messageId: "s", delta: "비밀" },
        { type: "REASONING_MESSAGE_CONTENT", ...head, messageId: "r", delta: "비밀" },
        { type: "TEXT_MESSAGE_END", ...head, messageId: "s" },
        { type: "SUBAGENT_ERROR", ...head, message: "비밀", code: "failed" },
      ]);
      expect((await storedOf(t, run.id)).filter((e) => e.seq > last)).toHaveLength(5);
      expect(t.events.map((e) => e.type)).toEqual([
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_END",
        "SUBAGENT_ERROR",
      ]);
      expect(t.events.at(-1)).toMatchObject({ message: "", code: "failed" });
      await t.orch.stop();
    });

    it("상한에 닿은 서브에이전트는 안 이벤트를 버리고 끝은 받는다", async () => {
      const { t, run, event, sub } = await running();
      event({ type: "SUBAGENT_STARTED", subagentRunId: sub, name: "Explore" });
      await t.db.idle();
      await t.orch.abort(run.id);
      const last = (await storedOf(t, run.id)).at(-1)?.seq ?? 0;
      const inner = (stepName: string): RunEventBody => ({
        type: "STEP_STARTED",
        runId: run.id,
        stepName,
        subagentRunId: sub,
      });
      // 시작까지 세어 상한에서 하나 모자라게 채운다
      const ts = new Date();
      await t.db.tx(async (tx) => {
        for (let i = 1; i <= SUBAGENT_EVENTS_MAX - 2; i++) {
          const payload = { ...inner("채움"), seq: last + i, ts: ts.toISOString() } as RunEvent;
          await tx
            .insert(runEvents)
            .values({ id: uuid(), runId: run.id, seq: last + i, type: payload.type, payload, createdAt: ts });
        }
      });
      const filled = last + SUBAGENT_EVENTS_MAX - 2;
      await t.orch.appendLateSubagentEvents(await t.runOf(run.id), [inner("마지막 자리"), inner("넘침")]);
      await t.orch.appendLateSubagentEvents(await t.runOf(run.id), [
        inner("또 넘침"),
        { type: "SUBAGENT_FINISHED", runId: run.id, subagentRunId: sub },
      ]);
      const late = (await storedOf(t, run.id)).filter((e) => e.seq > filled);
      expect(late.map((e) => ("stepName" in e ? e.stepName : e.type))).toEqual([
        "마지막 자리",
        "SUBAGENT_FINISHED",
      ]);
      await t.orch.stop();
    });
  });

  describe("스트리밍 델타의 MEDIA: 줄(결함 A) — 저장·팬아웃 전에 걷는다", () => {
    async function streaming() {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      const emit = (event: RunEventBody) => t.adapter.emit({ kind: "run_event", runId: run.id, event });
      const content = (delta: string) =>
        emit({ type: "TEXT_MESSAGE_CONTENT", runId: run.id, messageId: run.id, delta });
      const texts = (events: RunEvent[]) =>
        events
          .filter((e) => e.type === "TEXT_MESSAGE_CONTENT" || e.type === "TEXT_MESSAGE_REPLACE")
          .map((e) =>
            e.type === "TEXT_MESSAGE_CONTENT"
              ? e.delta
              : `=${e.type === "TEXT_MESSAGE_REPLACE" ? e.text : ""}`,
          );
      return { t, run, emit, content, texts };
    }

    it("쪼개진 MEDIA: 줄은 run_events 에도 팬아웃에도 없고, 정본은 그대로 저장된다", async () => {
      const { t, run, emit, content, texts } = await streaming();
      for (const d of ["끝났어요.\n\n", "MEDIA:/Users/someone", "/.openclaw-d", "ev/workspace/hello.txt"]) {
        content(d);
        await t.db.idle();
        await vi.advanceTimersByTimeAsync(60); // 조각마다 따로 flush 되는 최악의 경우
      }
      emit({ type: "TEXT_MESSAGE_END", runId: run.id, messageId: run.id });
      await t.db.idle();
      await t.orch.signal(
        run.id,
        { kind: "gateway_final" },
        { message: "끝났어요.\n\nMEDIA:/Users/someone/.openclaw-dev/workspace/hello.txt" },
      );
      await t.orch.onCanonical(t.outbound({ text: "끝났어요.", runId: run.id }), "openclaw", FAKE_GATEWAY_ID);
      await t.flush();

      expect(texts(await t.eventsOf(run.id))).toEqual(["끝났어요.\n\n"]);
      expect(JSON.stringify(await t.eventsOf(run.id))).not.toContain("/Users/");
      expect(JSON.stringify(t.events)).not.toContain("/Users/");
      expect((await t.runOf(run.id)).status).toBe("done");
      await t.orch.stop();
    });

    it("M 으로 시작하는 보통 줄은 두 번째 글자에서 풀려나 첫 코얼레싱 창에 나간다", async () => {
      const { t, run, content, texts } = await streaming();
      content("M");
      content("a");
      await t.db.idle();
      await vi.advanceTimersByTimeAsync(50);
      expect(texts(await t.eventsOf(run.id))).toEqual(["Ma"]);
      content("rkdown");
      await t.db.idle();
      await vi.advanceTimersByTimeAsync(50);
      expect(texts(await t.eventsOf(run.id))).toEqual(["Ma", "rkdown"]);
      await t.orch.stop();
    });

    it("붙잡은 접두(MEDI)는 TEXT_MESSAGE_END 보다 먼저 나간다", async () => {
      const { t, run, emit, content } = await streaming();
      content("보통\nMEDI");
      emit({ type: "TEXT_MESSAGE_END", runId: run.id, messageId: run.id });
      await t.db.idle();
      expect(
        (await t.eventsOf(run.id))
          .filter((e) => e.type === "TEXT_MESSAGE_CONTENT" || e.type === "TEXT_MESSAGE_END")
          .map((e) => (e.type === "TEXT_MESSAGE_CONTENT" ? e.delta : e.type)),
      ).toEqual(["보통\nMEDI", "TEXT_MESSAGE_END"]);
      await t.orch.stop();
    });

    it("END 없이 끝난 런(오류·중지) — 붙잡은 MEDIA: 줄은 버리고 접두는 종료 이벤트 전에 내보낸다", async () => {
      const a = await streaming();
      a.content("앞\nMEDIA:/Users/x/a.png");
      await a.t.orch.signal(a.run.id, { kind: "gateway_error", code: "boom", message: "x" });
      expect(a.texts(await a.t.eventsOf(a.run.id))).toEqual(["앞\n"]);
      expect(JSON.stringify(a.t.events)).not.toContain("/Users/");
      await a.t.orch.stop();

      const b = await streaming();
      b.content("앞\nME");
      await b.t.orch.abort(b.run.id);
      const types = (await b.t.eventsOf(b.run.id)).map((e) =>
        e.type === "TEXT_MESSAGE_CONTENT" ? e.delta : e.type,
      );
      expect(types.slice(types.indexOf("앞\nME"))).toContain("RUN_ABORTED");
      expect(b.texts(await b.t.eventsOf(b.run.id))).toEqual(["앞\nME"]);
      await b.t.orch.stop();
    });

    it("TEXT_MESSAGE_REPLACE 본문의 MEDIA: 줄도 걷고, 이어지는 델타는 그 뒤에서 판정한다", async () => {
      const { t, run, emit, content, texts } = await streaming();
      emit({
        type: "TEXT_MESSAGE_REPLACE",
        runId: run.id,
        messageId: run.id,
        text: "가\nMEDIA:/Users/x/a\n나\nMEDIA:/Us",
      });
      content("ers/y/b.png\n다");
      await t.db.idle();
      await vi.advanceTimersByTimeAsync(50);
      expect(texts(await t.eventsOf(run.id))).toEqual(["=가\n나\n", "다"]);
      expect(JSON.stringify(t.events)).not.toContain("/Users/");
      await t.orch.stop();
    });

    /** 「stream media lines dropped」 줄의 runId·mediaLinesDropped */
    const droppedLines = (t: Awaited<ReturnType<typeof setup>>) =>
      t.logger.info.mock.calls
        .filter((c) => c[1] === "stream media lines dropped")
        .map((c) => c[0] as { runId: string; mediaLinesDropped: number });

    it("끝난 런의 필터는 남지 않는다 — END·종료 전이가 치운 필터를 stop() 이 다시 판정하지 않는다", async () => {
      // END 뒤 done
      const a = await streaming();
      a.content("앞\nMEDIA:/Users/x/a.png\n뒤");
      a.emit({ type: "TEXT_MESSAGE_END", runId: a.run.id, messageId: a.run.id });
      await a.t.orch.signal(a.run.id, { kind: "gateway_final" });
      await a.t.orch.onCanonical(
        a.t.outbound({ text: "앞\n뒤", runId: a.run.id }),
        "openclaw",
        FAKE_GATEWAY_ID,
      );
      await a.t.flush();
      expect((await a.t.runOf(a.run.id)).status).toBe("done");
      const seqA = (await a.t.eventsOf(a.run.id)).length;
      await a.t.orch.stop();
      expect(droppedLines(a.t)).toEqual([{ runId: a.run.id, mediaLinesDropped: 1 }]);
      expect(await a.t.eventsOf(a.run.id)).toHaveLength(seqA);

      // END 없이 오류로 끝난 런 — 붙잡은 MEDIA: 줄을 종료 전이가 판정한다
      const b = await streaming();
      b.content("앞\nMEDIA:/Users/x/a.png");
      await b.t.orch.signal(b.run.id, { kind: "gateway_error", code: "boom", message: "x" });
      const seqB = (await b.t.eventsOf(b.run.id)).length;
      await b.t.orch.stop();
      expect(droppedLines(b.t)).toEqual([{ runId: b.run.id, mediaLinesDropped: 1 }]);
      expect(await b.t.eventsOf(b.run.id)).toHaveLength(seqB);
    });

    it("REPLACE 가 버리는 이전 필터가 걷은 줄 수도 로그에 남는다", async () => {
      const { t, run, emit, content } = await streaming();
      content("가\nMEDIA:/Users/x/a\n");
      emit({
        type: "TEXT_MESSAGE_REPLACE",
        runId: run.id,
        messageId: run.id,
        text: "나\nMEDIA:/Users/y/b\n",
      });
      emit({ type: "TEXT_MESSAGE_END", runId: run.id, messageId: run.id });
      await t.db.idle();
      expect(droppedLines(t).reduce((n, l) => n + l.mediaLinesDropped, 0)).toBe(2);
      await t.orch.stop();
    });

    it("REPLACE 앞에 붙잡혀 있던 접두는 내보내지 않는다 — 본문이 통째 바뀌었다", async () => {
      const { t, run, emit, content, texts } = await streaming();
      content("보통\nMEDI");
      emit({ type: "TEXT_MESSAGE_REPLACE", runId: run.id, messageId: run.id, text: "새 본문" });
      await t.db.idle();
      expect(texts(await t.eventsOf(run.id))).toEqual(["보통\n", "=새 본문"]);
      await t.orch.stop();
    });

    it("TOOL_CALL_ARGS 델타는 건드리지 않는다(관찰 C, 이월)", async () => {
      const { t, run, emit } = await streaming();
      emit({ type: "TOOL_CALL_START", runId: run.id, toolCallId: "t1", toolCallName: "Write" });
      emit({ type: "TOOL_CALL_ARGS", runId: run.id, toolCallId: "t1", delta: "MEDIA:/Users/x" });
      await t.db.idle();
      await vi.advanceTimersByTimeAsync(50);
      expect((await t.eventsOf(run.id)).filter((e) => e.type === "TOOL_CALL_ARGS")).toEqual([
        expect.objectContaining({ delta: "MEDIA:/Users/x" }),
      ]);
      await t.orch.stop();
    });
  });

  it("정본이 오면 에이전트 메시지가 runId 를 달고 저장되고 onAgentMessage 가 불린다; final 뒤엔 done(plugin)", async () => {
    const t = await setup();
    const trigger = await t.say("@dev 요약해줘");
    const run = await t.enqueue(trigger);
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_started" });
    let hasCanonicalWhenRouted: boolean | undefined;
    t.onAgentMessage.mockImplementation(async (_message, r) => {
      hasCanonicalWhenRouted = (await t.runOf(r.id)).hasCanonical;
    });

    const out = t.outbound({ runId: run.id, text: "끝났어요 @owner", replyToInboundId: trigger.id });
    const ack = await t.orch.onCanonical(out, "openclaw", FAKE_GATEWAY_ID);
    const stored = await getMessage(t.db, ack.messageId ?? "");
    expect(stored).toMatchObject({
      authorType: "agent",
      authorId: t.agentId,
      runId: run.id,
      externalId: out.outboundId,
      replyTo: trigger.id,
      mentions: { users: [t.userId], agents: [] },
    });
    expect(t.onAgentMessage).toHaveBeenCalledTimes(1);
    expect(t.onAgentMessage).toHaveBeenCalledWith(stored, expect.objectContaining({ id: run.id }));
    expect(hasCanonicalWhenRouted).toBe(false); // 라우팅은 canonical_received 전에
    expect(await t.runOf(run.id)).toMatchObject({ status: "streaming", hasCanonical: true });

    // 같은 outboundId 재전송은 같은 메시지, 라우팅 없음
    expect(await t.orch.onCanonical(out, "openclaw", FAKE_GATEWAY_ID)).toEqual({ messageId: ack.messageId });
    expect(t.onAgentMessage).toHaveBeenCalledTimes(1);

    await t.orch.signal(run.id, { kind: "gateway_final" });
    expect(await t.runOf(run.id)).toMatchObject({
      status: "done",
      finalSource: "plugin",
      endedAt: expect.any(String),
    });
    const finished = (await t.eventsOf(run.id)).at(-1);
    expect(finished).toMatchObject({ type: "RUN_FINISHED", messageIds: [ack.messageId] });
    expect(t.states.at(-1)).toMatchObject({ status: "done", finalSource: "plugin" });
    await t.orch.stop();
  });

  it("final 뒤 정본이 10초 안에 안 오면 스냅샷으로 done(gateway)", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_started" });
    await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "snapshot" });
    expect((await t.runOf(run.id)).status).toBe("finalizing");

    await vi.advanceTimersByTimeAsync(9_999);
    expect((await t.runOf(run.id)).status).toBe("finalizing");
    await vi.advanceTimersByTimeAsync(1);

    expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "gateway" });
    const agentMessages = (await t.db.select().from(messages).where(eq(messages.runId, run.id))).map(
      rowToMessage,
    );
    expect(agentMessages).toEqual([expect.objectContaining({ bodyMd: "snapshot", authorId: t.agentId })]);
    expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({
      type: "RUN_FINISHED",
      messageIds: [agentMessages[0]?.id],
    });
    expect(t.onAgentMessage).toHaveBeenCalledWith(agentMessages[0], expect.objectContaining({ id: run.id }));
    await t.orch.stop();
  });

  it("final 뒤 스냅샷이 비어 있으면 메시지 없이 done(gateway)", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "  " });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "gateway" });
    expect(await t.db.select().from(messages).where(eq(messages.runId, run.id))).toEqual([]);
    expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({ type: "RUN_FINISHED", messageIds: [] });
    expect(t.onAgentMessage).not.toHaveBeenCalled();
    await t.orch.stop();
  });

  describe("Gateway 이벤트 없이 정본이 먼저 온 queued 런(Phase 1 실연 — 구독 누락·WS 단절)", () => {
    it("finalizing(RUN_STARTED·startedAt) 을 거쳐 10초 뒤 done(plugin) — run_error·스냅샷 메시지 없이 정본 1개", async () => {
      const t = await setup();
      const trigger = await t.say("@dev 요약해줘");
      const run = await t.enqueue(trigger);
      await t.flush();

      const ack = await t.orch.onCanonical(
        t.outbound({ runId: run.id, text: "정본", replyToInboundId: trigger.id }),
        "openclaw",
        FAKE_GATEWAY_ID,
      );
      expect(await t.runOf(run.id)).toMatchObject({ status: "finalizing", hasCanonical: true });
      expect((await t.runOf(run.id)).startedAt).toEqual(expect.any(String));
      expect((await t.eventsOf(run.id)).map((e) => e.type)).toEqual([
        "RUN_QUEUED",
        "RUN_STARTED",
        "STATE_SNAPSHOT",
      ]);

      await vi.advanceTimersByTimeAsync(9_999);
      expect((await t.runOf(run.id)).status).toBe("finalizing");
      await vi.advanceTimersByTimeAsync(1);

      expect(await t.runOf(run.id)).toMatchObject({
        status: "done",
        finalSource: "plugin",
        endedAt: expect.any(String),
      });
      expect((await t.runOf(run.id)).error).toBeUndefined();
      expect(t.states.map((s) => s.status)).toEqual(["queued", "finalizing", "done"]);
      expect(t.states.at(-1)).toMatchObject({ status: "done", finalSource: "plugin" });
      expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({
        type: "RUN_FINISHED",
        messageIds: [ack.messageId],
      });
      const bodies = (await t.db.select().from(messages).where(eq(messages.runId, run.id))).map(
        (m) => m.bodyMd,
      );
      expect(bodies).toEqual(["정본"]);
      expect(await systemMessages(t.db)).toEqual([]);
      expect(t.onAgentMessage).toHaveBeenCalledTimes(1);
      // queued·run 타이머는 finalizing 에서 풀렸다 — 뒤에 TIMEOUT 이 붙지 않는다
      await vi.advanceTimersByTimeAsync(600_000);
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "plugin" });
      expect(await systemMessages(t.db)).toEqual([]);
      await t.orch.stop();
    });

    it("그 사이 gateway_final 이 오면 10초를 기다리지 않고 곧바로 done(plugin), 스냅샷은 버린다", async () => {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      const ack = await t.orch.onCanonical(
        t.outbound({ runId: run.id, text: "정본" }),
        "openclaw",
        FAKE_GATEWAY_ID,
      );
      expect((await t.runOf(run.id)).status).toBe("finalizing");

      // 늦게 온 Gateway 시작·델타는 finalizing 을 되돌리지 않는다
      await t.orch.signal(run.id, { kind: "gateway_started" });
      await t.orch.signal(run.id, { kind: "text_delta" });
      expect((await t.runOf(run.id)).status).toBe("finalizing");

      await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "스냅샷" });
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "plugin" });
      expect(t.states.map((s) => s.status)).toEqual(["queued", "finalizing", "done"]);
      expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({
        type: "RUN_FINISHED",
        messageIds: [ack.messageId],
      });

      await vi.advanceTimersByTimeAsync(10_000);
      const bodies = (await t.db.select().from(messages).where(eq(messages.runId, run.id))).map(
        (m) => m.bodyMd,
      );
      expect(bodies).toEqual(["정본"]);
      expect(await systemMessages(t.db)).toEqual([]);
      await t.orch.stop();
    });

    it("정본만 오고 final_timeout 으로 done(plugin) 이 된 런은 60s 뒤 forgetRun, stop() 이 대기 타이머를 지운다", async () => {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      await t.orch.onCanonical(t.outbound({ runId: run.id }), "openclaw", FAKE_GATEWAY_ID);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "plugin" });
      expect(t.adapter.calls.forget).toEqual([]);
      // 늦은 session.message usage 를 받을 만큼 기다린다
      await vi.advanceTimersByTimeAsync(59_999);
      expect(t.adapter.calls.forget).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.adapter.calls.forget).toEqual([run.id]);

      const second = await t.enqueue(await t.say("@dev 둘"));
      await t.flush();
      await t.orch.onCanonical(t.outbound({ runId: second.id }), "openclaw", FAKE_GATEWAY_ID);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await t.runOf(second.id)).toMatchObject({ status: "done", finalSource: "plugin" });
      await t.orch.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.adapter.calls.forget).toEqual([run.id]);
    });
  });

  it.each([
    ["final → 정본 없음 → 10s", "gateway", ["started", "final", "wait"]],
    ["정본 → final(finalizing 에서)", "plugin", ["canonical", "final"]],
    // 이미 닫힌 런에 늦게 온 final_timeout 은 무시된다 — applySignal 이 그 런을 돌려줘도 걸지 않는다
    ["정본 → final → 늦은 final_timeout", "plugin", ["canonical", "final", "late_timeout"]],
  ] as const)(
    "Gateway final 을 본 런(%s → done(%s))은 오케스트레이터가 forgetRun 하지 않는다 — 어댑터가 gateway_final 에서 이미 60s 지연 해제한다",
    async (_label, finalSource, steps) => {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      for (const step of steps) {
        if (step === "started") await t.orch.signal(run.id, { kind: "gateway_started" });
        else if (step === "canonical")
          await t.orch.onCanonical(t.outbound({ runId: run.id }), "openclaw", FAKE_GATEWAY_ID);
        else if (step === "final")
          await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "스냅샷" });
        else if (step === "late_timeout") await t.orch.signal(run.id, { kind: "final_timeout" });
        else await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.adapter.calls.forget).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      await t.orch.stop();
    },
  );

  it.each([
    // streaming 에서 정본은 hasCanonical 만 바꾼다(같은 상태의 run.state 가 한 번 더 나간다)
    [
      "정본 → final",
      "plugin",
      ["canonical", "final"],
      ["queued", "streaming", "streaming", "done"],
      ["정본"],
    ],
    [
      "final → 정본",
      "plugin",
      ["final", "canonical"],
      ["queued", "streaming", "finalizing", "done"],
      ["정본"],
    ],
    ["final → 10초", "gateway", ["final", "wait"], ["queued", "streaming", "finalizing", "done"], ["스냅샷"]],
  ] as const)(
    "streaming 경로(%s)는 그대로 — done(%s)",
    async (_label, finalSource, steps, statuses, bodies) => {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      for (const step of steps) {
        if (step === "canonical")
          await t.orch.onCanonical(t.outbound({ runId: run.id, text: "정본" }), "openclaw", FAKE_GATEWAY_ID);
        else if (step === "final")
          await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "스냅샷" });
        else await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource });
      expect(t.states.map((s) => s.status)).toEqual(statuses);
      expect(
        (await t.db.select().from(messages).where(eq(messages.runId, run.id))).map((m) => m.bodyMd),
      ).toEqual(bodies);
      expect(await systemMessages(t.db)).toEqual([]);
      await t.orch.stop();
    },
  );

  it("queued 120초 안에 gateway_started 가 없으면 error(TIMEOUT)", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    await vi.advanceTimersByTimeAsync(119_999);
    expect((await t.runOf(run.id)).status).toBe("queued");
    await vi.advanceTimersByTimeAsync(1);

    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
    expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({ type: "RUN_ERROR", code: "TIMEOUT" });
    expect(await systemMessages(t.db)).toEqual([
      expect.objectContaining({
        bodyMd: "@dev 실행이 실패했습니다: TIMEOUT",
        systemMeta: { kind: "run_error", runId: run.id },
      }),
    ]);
    await t.orch.stop();
  });

  it("run 600초(runMs 오버라이드)", async () => {
    const t = await setup({ timeouts: { runMs: RUN_MS } });
    const run = await t.enqueue();
    await t.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    await t.orch.signal(run.id, { kind: "gateway_started" });
    await vi.advanceTimersByTimeAsync(120_000); // queued 타이머는 gateway_started 에서 풀렸다
    expect((await t.runOf(run.id)).status).toBe("streaming");
    await t.orch.signal(run.id, { kind: "tool_start" });
    await vi.advanceTimersByTimeAsync(479_999);
    expect((await t.runOf(run.id)).status).toBe("tool");
    await vi.advanceTimersByTimeAsync(1);
    expect(await t.runOf(run.id)).toMatchObject({
      status: "error",
      error: { code: "TIMEOUT", message: "run timeout" },
    });
    await t.orch.stop();
  });

  describe("런 상한 — 기본 없음, 에이전트별 분", () => {
    it("기본값에는 런 상한이 없다 — 몇 시간 도는 런도 닫지 않는다", async () => {
      expect(DEFAULT_RUN_TIMEOUTS.runMs).toBeNull();
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      expect((await t.runOf(run.id)).status).toBe("streaming");
      await vi.advanceTimersByTimeAsync(10 * 60 * 60_000);
      expect((await t.runOf(run.id)).status).toBe("streaming");
      expect((await t.runOf(run.id)).error).toBeUndefined();
      await t.orch.stop();
    });

    it("에이전트에 runTimeoutMinutes 가 있으면 그 분이 지나서야 run timeout 으로 닫는다", async () => {
      const t = await setup();
      await t.db.update(agents).set({ runTimeoutMinutes: 5 }).where(eq(agents.id, t.agentId));
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000);
      expect((await t.runOf(run.id)).status).toBe("streaming");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await t.runOf(run.id)).toMatchObject({
        status: "error",
        error: { code: "TIMEOUT", message: "run timeout" },
      });
      await t.orch.stop();
    });

    it("에이전트 상한이 시험 오버라이드(timeouts.runMs)보다 앞선다", async () => {
      const t = await setup({ timeouts: { runMs: 50 } });
      await t.db.update(agents).set({ runTimeoutMinutes: 1 }).where(eq(agents.id, t.agentId));
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await t.runOf(run.id)).status).toBe("streaming");
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
      await t.orch.stop();
    });

    it("승인 행 없이 awaiting_approval — 상한이 없으면 시계를 걸지 않는다", async () => {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "approval_requested" });
      expect((await t.runOf(run.id)).status).toBe("awaiting_approval");
      await vi.advanceTimersByTimeAsync(10 * 60 * 60_000);
      expect((await t.runOf(run.id)).status).toBe("awaiting_approval");
      await t.orch.stop();
    });

    it("승인에서 돌아온 런도 상한이 없으면 시계를 걸지 않는다", async () => {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      await t.orch.signal(run.id, { kind: "approval_requested" });
      await t.orch.signal(run.id, { kind: "approval_resolved", decision: "allow-once" });
      expect((await t.runOf(run.id)).status).toBe("streaming");
      await vi.advanceTimersByTimeAsync(10 * 60 * 60_000);
      expect((await t.runOf(run.id)).status).toBe("streaming");
      await t.orch.stop();
    });

    it("승인에서 돌아오면 그때 읽은 상한으로 처음부터 다시 잰다", async () => {
      const t = await setup();
      await t.db.update(agents).set({ runTimeoutMinutes: 5 }).where(eq(agents.id, t.agentId));
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await t.orch.signal(run.id, { kind: "approval_requested" });
      // 승인을 기다리는 동안 상한을 바꾼다 — 돌아올 때 새로 거는 시계가 그 값을 읽는다
      await t.db.update(agents).set({ runTimeoutMinutes: 10 }).where(eq(agents.id, t.agentId));
      await t.orch.signal(run.id, { kind: "approval_resolved", decision: "allow-once" });
      expect((await t.runOf(run.id)).status).toBe("streaming");
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1_000);
      expect((await t.runOf(run.id)).status).toBe("streaming");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await t.runOf(run.id)).toMatchObject({
        status: "error",
        error: { code: "TIMEOUT", message: "run timeout" },
      });
      await t.orch.stop();
    });
  });

  it("승인 서비스 없이 awaiting_approval 에 들어가면 평소 런 시계로 돌아간다", async () => {
    // deps.approvals 가 없으면 감시할 승인 행도 없다 — 런 시계(상한이 있으면 그 상한)가 맡는다
    const t = await setup({ timeouts: { runMs: 50 } });
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "approval_requested" });
    expect((await t.runOf(run.id)).status).toBe("awaiting_approval");
    expect(t.logger.warn).toHaveBeenCalledWith(
      { runId: run.id },
      "awaiting approval without a pending approval row",
    );

    await vi.advanceTimersByTimeAsync(51);

    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
    await t.orch.stop();
  });

  it("승인 만료가 실패해 행이 그대로 남으면 감시를 다시 걸지 않고 평소 런 상한으로 돌아간다", async () => {
    // expireForRun 이 던지면(markApproval 오류) 만료 시각이 지난 행이 pending 으로 남는다.
    // 그 행으로 감시를 다시 걸면 0ms 로 무한히 돈다 — 런 시계가 상한을 맡는다(p2-t5 리뷰 이월 3)
    const expiresAt = new Date(Date.now() + 20_000);
    const approvals = {
      ingest: vi.fn(),
      cancelForRun: vi.fn(),
      expireForRun: vi.fn(() => {
        throw new Error("db is gone");
      }),
      earliestPendingExpiry: vi.fn(async () => expiresAt),
    };
    const t = await setup({ timeouts: { runMs: 50 }, approvals });
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "approval_requested" });
    expect((await t.runOf(run.id)).status).toBe("awaiting_approval");

    await vi.advanceTimersByTimeAsync(25_000); // 만료 + 5초 — 감시 타이머가 울린다
    expect(approvals.expireForRun).toHaveBeenCalledTimes(1);
    expect(t.logger.error).toHaveBeenCalledWith(
      { err: expect.any(Error), runId: run.id },
      "approval expiry failed",
    );
    expect((await t.runOf(run.id)).status).toBe("awaiting_approval"); // 아무것도 닫히지 않았다

    await vi.advanceTimersByTimeAsync(51);

    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
    expect(approvals.expireForRun).toHaveBeenCalledTimes(1); // 감시를 다시 걸지 않았다
    await t.orch.stop();
  });

  describe("줄이 막힌 사이 런 상한이 울린다 — 닫을 차례에 다시 본다", () => {
    /** 상한 1초 전에 줄을 붙잡는다 */
    async function heldBeforeDue() {
      const t = await setup({ timeouts: { runMs: RUN_MS } });
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      await vi.advanceTimersByTimeAsync(RUN_MS - 1_000);
      return { t, run, release: holdLine(t.db) };
    }

    it("끝 신호가 먼저 줄을 섰으면 끝난 런을 TIMEOUT 으로 닫지 않는다", async () => {
      const { t, run, release } = await heldBeforeDue();
      void t.orch.signal(run.id, { kind: "gateway_final" }, { message: "다 했습니다" });
      vi.advanceTimersByTime(2_000);
      await release();
      expect((await t.runOf(run.id)).status).toBe("finalizing");
      expect(t.adapter.calls.abort).toEqual([]);
      await vi.advanceTimersByTimeAsync(DEFAULT_RUN_TIMEOUTS.finalizingMs);
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "gateway" });
      await t.orch.stop();
    });

    it("승인을 받고 돌아와 새로 잰 런을 앞 시계로 닫지 않는다", async () => {
      const { t, run, release } = await heldBeforeDue();
      void t.orch.signal(run.id, { kind: "approval_requested" });
      void t.orch.signal(run.id, { kind: "approval_resolved", decision: "allow-once" });
      vi.advanceTimersByTime(2_000);
      await release();
      expect((await t.runOf(run.id)).status).toBe("streaming");
      await vi.advanceTimersByTimeAsync(RUN_MS);
      expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
      await t.orch.stop();
    });

    it("먼저 온 것이 끝이 아니면 상한대로 닫는다", async () => {
      const { t, run, release } = await heldBeforeDue();
      void t.orch.signal(run.id, { kind: "tool_start" });
      vi.advanceTimersByTime(2_000);
      await release();
      expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
      await t.orch.stop();
    });

    it("그사이 멈췄으면(stop) 닫지 않는다 — 다음 부팅이 정리한다", async () => {
      const { t, run, release } = await heldBeforeDue();
      const stopping = t.orch.stop();
      vi.advanceTimersByTime(2_000);
      await release();
      await stopping;
      expect((await t.runOf(run.id)).status).toBe("streaming");
      expect(t.adapter.calls.abort).toEqual([]);
    });
  });

  it("run_timeout 은 같은 세션의 다음 런을 보내기 전에 Gateway abort 를 먼저 보낸다", async () => {
    const t = await setup({ timeouts: { runMs: 50 } });
    const first = await t.enqueue();
    const second = await t.enqueue(); // 같은 세션 — 대기
    await t.flush();
    await t.orch.signal(first.id, { kind: "gateway_started" });
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id]);
    const order: string[] = [];
    const send = t.adapter.send.bind(t.adapter);
    vi.spyOn(t.adapter, "send").mockImplementation((input, ...rest) => {
      order.push(`send:${input.runId}`);
      return send(input, ...rest);
    });
    vi.spyOn(t.adapter, "abort").mockImplementation(async (runId, sessionKey) => {
      order.push(`abort:${runId}`);
      t.adapter.calls.abort.push({ runId, sessionKey });
    });

    await vi.advanceTimersByTimeAsync(50);

    expect(order).toEqual([`abort:${first.id}`, `send:${second.id}`]);
    expect(await t.runOf(first.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
    expect(t.adapter.calls.forget).toEqual([first.id]);
    expect(t.logger.warn).not.toHaveBeenCalledWith(expect.anything(), "adapter abort after timeout failed");
    await t.orch.stop();
  });

  it.each([
    ["queue_timeout", 120_000, false],
    ["run_timeout", 600_000, true],
  ])(
    "%s 로 닫은 런은 Gateway 런을 멈추고(abort, best-effort) 어댑터 추적을 버린다(forgetRun)",
    async (_kind, ms, started) => {
      const t = await setup({ timeouts: { runMs: RUN_MS } });
      const run = await t.enqueue();
      await t.flush();
      if (started) await t.orch.signal(run.id, { kind: "gateway_started" });
      const order: string[] = [];
      vi.spyOn(t.adapter, "abort").mockImplementation(async (runId, sessionKey) => {
        order.push("abort");
        t.adapter.calls.abort.push({ runId, sessionKey });
        throw new AdapterError("ADAPTER_UNAVAILABLE", "chat.abort: gateway not connected");
      });
      vi.spyOn(t.adapter, "forgetRun").mockImplementation((runId) => {
        order.push("forget");
        t.adapter.calls.forget.push(runId);
      });

      await vi.advanceTimersByTimeAsync(ms);

      expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
      expect(t.adapter.calls.abort).toEqual([{ runId: run.id, sessionKey: t.sessionKey }]);
      expect(t.adapter.calls.forget).toEqual([run.id]);
      expect(order).toEqual(["abort", "forget"]);
      // abort 실패는 warn 으로만 — 런은 이미 닫혔다
      expect(t.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ runId: run.id }),
        "adapter abort after timeout failed",
      );
      await t.orch.stop();
    },
  );

  it.each([
    ["늦은 dispatch ack", "resolve"],
    ["어댑터의 forgotten 거부", "reject"],
  ])(
    "ack 전(send 대기 — 플러그인 없음 등)에 queuedMs 가 지나면 error(ADAPTER_UNAVAILABLE) + run_error, Gateway abort(best-effort) 뒤 어댑터 전송을 버리고(forgetRun) 세션의 다음 런을 보낸다 — 첫 send 는 %s 로 끝난다",
    async (_label, late) => {
      const t = await setup();
      const acks = new Map<string, () => void>();
      const lates = new Map<string, () => void>();
      t.adapter.script(
        (input) =>
          new Promise((resolve, reject) => {
            acks.set(input.runId, () => resolve({ admission: "dispatch", providerRunId: input.runId }));
            lates.set(input.runId, () =>
              reject(new AdapterError("ADAPTER_UNAVAILABLE", "run forgotten before delivery")),
            );
          }),
      );
      const first = await t.enqueue(await t.say("@dev 하나"));
      const second = await t.enqueue(await t.say("@dev 둘"));
      await t.flush();
      expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id]);

      await vi.advanceTimersByTimeAsync(119_999);
      expect((await t.runOf(first.id)).status).toBe("queued");
      await vi.advanceTimersByTimeAsync(1);

      expect(await t.runOf(first.id)).toMatchObject({
        status: "error",
        error: { code: "ADAPTER_UNAVAILABLE" },
      });
      expect((await t.eventsOf(first.id)).at(-1)).toMatchObject({
        type: "RUN_ERROR",
        code: "ADAPTER_UNAVAILABLE",
      });
      expect((await systemMessages(t.db)).map((m) => m.bodyMd)).toEqual([
        "@dev 실행이 실패했습니다: ADAPTER_UNAVAILABLE",
      ]);
      // 전달 도중 상한이 울렸을 수 있어 Gateway abort 는 best-effort 로 보내고, 어댑터가 기다리던 전송은 버린다(플러그인이 늦게 붙어도 보내지 않게)
      expect(t.adapter.calls.forget).toEqual([first.id]);
      expect(t.adapter.calls.abort).toEqual([{ runId: first.id, sessionKey: t.sessionKey }]);
      expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id, second.id]);

      // 늦게 끝난 첫 send 는 닫힌 런을 건드리지 않는다
      const eventsBefore = await t.eventsOf(first.id);
      (late === "resolve" ? acks : lates).get(first.id)?.();
      await t.flush();
      expect(await t.runOf(first.id)).toMatchObject({
        status: "error",
        error: { code: "ADAPTER_UNAVAILABLE" },
      });
      expect((await t.runOf(first.id)).providerRunId).toBeUndefined();
      expect(await t.eventsOf(first.id)).toEqual(eventsBefore);

      // 두 번째 런은 자기 전송부터 잰다 — 60s 뒤 ack 되면 그때부터 Gateway 시작 상한(queue_timeout → TIMEOUT)
      await vi.advanceTimersByTimeAsync(60_000);
      acks.get(second.id)?.();
      await t.flush();
      await vi.advanceTimersByTimeAsync(119_999);
      expect((await t.runOf(second.id)).status).toBe("queued");
      await vi.advanceTimersByTimeAsync(1);
      expect(await t.runOf(second.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
      expect(t.adapter.calls.abort).toEqual([
        { runId: first.id, sessionKey: t.sessionKey },
        { runId: second.id, sessionKey: t.sessionKey },
      ]);
      expect(t.logger.error).not.toHaveBeenCalled();
      expect(t.logger.warn).not.toHaveBeenCalledWith(expect.anything(), "run dispatch failed");
      await t.orch.stop();
    },
  );

  it("ack 가 queuedMs 안에 오면 ack 전 상한은 풀리고, gateway_started 가 ack 보다 먼저 와도 런은 닫히지 않는다", async () => {
    const t = await setup();
    let ack: () => void = () => undefined;
    t.adapter.script(
      (input) =>
        new Promise((resolve) => {
          ack = () => resolve({ admission: "dispatch", providerRunId: input.runId });
        }),
    );
    const run = await t.enqueue();
    await t.flush();
    await vi.advanceTimersByTimeAsync(100_000);
    // 플러그인은 런이 시작될 때 ack 한다 — Gateway 프레임이 먼저 올 수 있다
    await t.orch.signal(run.id, { kind: "gateway_started" });
    await vi.advanceTimersByTimeAsync(100_000);
    ack();
    await t.flush();
    await vi.advanceTimersByTimeAsync(100_000);

    expect(await t.runOf(run.id)).toMatchObject({ status: "streaming", providerRunId: run.id });
    expect((await t.runOf(run.id)).error).toBeUndefined();
    expect(t.adapter.calls.forget).toEqual([]);
    expect(await systemMessages(t.db)).toEqual([]);
    await t.orch.stop();
  });

  it("send 가 queued 를 돌려주면(제공자 쪽 대기열) queuedMs 를 넘겨도 닫지 않고 runMs 로 잰다, 시작하면 runMs 가 새로 걸린다 [최종 리뷰 I1]", async () => {
    const t = await setup({ timeouts: { runMs: RUN_MS } });
    t.adapter.script((input) => ({ admission: "dispatch", providerRunId: input.runId, queued: true }));
    const run = await t.enqueue();
    await t.flush();
    await vi.advanceTimersByTimeAsync(DEFAULT_RUN_TIMEOUTS.queuedMs * 2);
    expect(await t.runOf(run.id)).toMatchObject({ status: "queued" });
    expect((await t.runOf(run.id)).error).toBeUndefined();

    await t.orch.signal(run.id, { kind: "gateway_started" });
    await vi.advanceTimersByTimeAsync(RUN_MS - 1_000);
    expect(await t.runOf(run.id)).toMatchObject({ status: "streaming" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await t.runOf(run.id)).toMatchObject({
      status: "error",
      error: { code: "TIMEOUT", message: "run timeout" },
    });
    await t.orch.stop();
  });

  it("queued 런이 제공자 대기열에서 시작되지 않은 채 runMs 가 지나면 run timeout 으로 닫힌다 [최종 리뷰 I1]", async () => {
    const t = await setup({ timeouts: { runMs: RUN_MS } });
    t.adapter.script((input) => ({ admission: "dispatch", providerRunId: input.runId, queued: true }));
    const run = await t.enqueue();
    await t.flush();
    await vi.advanceTimersByTimeAsync(RUN_MS + 1_000);
    expect(await t.runOf(run.id)).toMatchObject({
      status: "error",
      error: { code: "TIMEOUT", message: "run timeout" },
    });
    await t.orch.stop();
  });

  it.each([
    ["drop 으로 resolve", "drop"],
    ["reject", "reject"],
  ])(
    "stop() 뒤 늦게 끝난 send(%s)는 런을 건드리지 않는다 — 다음 부팅의 SERVER_RESTART 몫",
    async (_label, outcome) => {
      const t = await setup();
      let settle: () => void = () => undefined;
      t.adapter.script(
        () =>
          new Promise((resolve, reject) => {
            settle = () =>
              outcome === "drop"
                ? resolve({ admission: "drop", reason: "bot-loop-protection" })
                : reject(new AdapterError("ADAPTER_UNAVAILABLE", "adapter closed"));
          }),
      );
      const run = await t.enqueue();
      await t.flush();
      expect(t.adapter.calls.send).toHaveLength(1);
      const eventsBefore = await t.eventsOf(run.id);

      await t.orch.stop();
      settle();
      await t.flush();

      expect(await t.runOf(run.id)).toMatchObject({ status: "queued" });
      expect((await t.runOf(run.id)).error).toBeUndefined();
      expect(await t.eventsOf(run.id)).toEqual(eventsBefore);
      expect(await systemMessages(t.db)).toEqual([]);
      expect(t.logger.error).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["AdapterError", new AdapterError("ADAPTER_UNAVAILABLE", "run forgotten before delivery"), false],
    ["그 밖의 예외", new TypeError("boom"), true],
  ])(
    "종료된 런의 늦은 send 거부 — %s 면 상태는 그대로 두고, 예상 밖 예외만 error 로그",
    async (_label, err, logsError) => {
      const t = await setup();
      let fail: () => void = () => undefined;
      t.adapter.script(
        () =>
          new Promise((_resolve, reject) => {
            fail = () => reject(err);
          }),
      );
      const run = await t.enqueue();
      await t.flush();
      await t.orch.abort(run.id);
      const eventsBefore = await t.eventsOf(run.id);

      fail();
      await t.flush();

      expect(await t.runOf(run.id)).toMatchObject({ status: "aborted" });
      expect((await t.runOf(run.id)).error).toBeUndefined();
      expect(await t.eventsOf(run.id)).toEqual(eventsBefore);
      const errorLines = t.logger.error.mock.calls.filter(
        (c) => c[1] === "run dispatch failed after run ended",
      );
      expect(errorLines).toEqual(
        logsError ? [[{ err, runId: run.id, status: "aborted" }, "run dispatch failed after run ended"]] : [],
      );
      if (!logsError) expect(t.logger.error).not.toHaveBeenCalled();
      expect(t.logger.debug).toHaveBeenCalledTimes(logsError ? 0 : 1);
      await t.orch.stop();
    },
  );

  it("어댑터가 drop 을 돌려주면 error(DROPPED:bot-loop-protection) 과 run_error 시스템 메시지", async () => {
    const t = await setup();
    t.adapter.script(() => ({ admission: "drop", reason: "bot-loop-protection" }));
    const run = await t.enqueue();
    await t.flush();

    expect(await t.runOf(run.id)).toMatchObject({
      status: "error",
      error: { code: "DROPPED:bot-loop-protection", message: "bot-loop-protection" },
    });
    expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({
      type: "RUN_ERROR",
      code: "DROPPED:bot-loop-protection",
    });
    expect(await systemMessages(t.db)).toEqual([
      expect.objectContaining({
        kind: "system",
        bodyMd: "@dev 가 봇 루프 보호로 메시지를 받지 않았습니다",
        systemMeta: { kind: "run_error", runId: run.id },
      }),
    ]);
    // 드롭된 런은 queued 타이머를 남기지 않는다
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await systemMessages(t.db)).toHaveLength(1);
    await t.orch.stop();
  });

  it("AdapterError(ADAPTER_UNAVAILABLE) 도 error 로 닫힌다", async () => {
    const t = await setup();
    t.adapter.script(() => {
      throw new AdapterError("ADAPTER_UNAVAILABLE", "plugin not connected within 120000ms");
    });
    const first = await t.enqueue(await t.say("@dev 하나"));
    const second = await t.enqueue(await t.say("@dev 둘"));
    await t.flush();

    expect(await t.runOf(first.id)).toMatchObject({
      status: "error",
      error: { code: "ADAPTER_UNAVAILABLE" },
    });
    expect((await systemMessages(t.db)).map((m) => m.bodyMd)).toContain(
      "@dev 실행이 실패했습니다: ADAPTER_UNAVAILABLE",
    );
    // 앞 런이 실패로 끝나도 세션 큐는 다음 런을 보낸다
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([first.id, second.id]);
    await t.orch.stop();
  });

  it("send 거부는 gateway_started 뒤에 와도 런을 닫는다", async () => {
    const t = await setup();
    t.adapter.script(async (input) => {
      t.adapter.emit({ kind: "run_signal", runId: input.runId, signal: { kind: "gateway_started" } });
      await t.db.idle();
      throw new AdapterError("TIMEOUT", "no ack after 4 attempts");
    });
    const run = await t.enqueue();
    await t.flush();

    expect(t.states.map((s) => s.status)).toEqual(["queued", "streaming", "error"]);
    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
    // run 타이머도 풀렸다
    await vi.advanceTimersByTimeAsync(600_000);
    expect(t.states).toHaveLength(3);
    await t.orch.stop();
  });

  it.each([
    [new AdapterError("INTERNAL", "ADAPTER_PROTOCOL: data: expected object"), "ADAPTER_PROTOCOL", true],
    [new AdapterError("VALIDATION", "bad inbound"), "ADAPTER_ERROR:VALIDATION", true],
    [new AdapterError("INTERNAL", "plugin crashed"), "ADAPTER_ERROR:INTERNAL", true],
    [new Error("unexpected"), "INTERNAL", false],
  ])("send 거부 %s → error(%s)", async (err, code, notifies) => {
    const t = await setup();
    t.adapter.script(() => {
      throw err;
    });
    const run = await t.enqueue();
    await t.flush();
    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code, message: err.message } });
    expect((await systemMessages(t.db)).map((m) => m.bodyMd)).toEqual(
      notifies ? [`@dev 실행이 실패했습니다: ${code}`] : [],
    );
    await t.orch.stop();
  });

  it("상호작용 트리거는 runs.triggerInteractionId 를 채워 디스패치하고, 컨텍스트 조립 실패는 error(INTERNAL)", async () => {
    const t = await setup();
    const card = await t.say("카드");
    const interactionId = uuid();
    await t.db.insert(componentInteractions).values({
      id: interactionId,
      messageId: card.id,
      componentId: "cmp_1",
      userId: t.userId,
      itemId: "ok",
      values: {},
      createdAt: new Date(),
    });
    const run = await t.orch.enqueueRun(
      {
        agentId: t.agentId,
        channelId: t.channelId,
        conversationId: t.conversationId,
        triggerKind: "interaction",
        rootMessageId: card.id,
        relayDepth: 0,
      },
      { interactionId, interactionText: "user=@owner pressed ok", interactionMessageId: card.id },
    );
    expect(run.triggerInteractionId).toBe(interactionId);
    expect(run.triggerMessageId).toBeUndefined();
    expect(t.adapter.calls.send[0]).toMatchObject({
      runId: run.id,
      kind: "interaction",
      message: { id: card.id, text: "user=@owner pressed ok", author: { handle: "owner" } },
    });

    // interactionId 없이 만든 상호작용 런은 buildInboundDeliver 가 던진다 → 런 단위 catch
    const broken = await t.orch.enqueueRun(
      {
        agentId: t.agentId,
        channelId: t.channelId,
        conversationId: t.conversationId,
        triggerKind: "interaction",
        rootMessageId: card.id,
        relayDepth: 0,
      },
      { interactionText: "x", interactionMessageId: card.id },
    );
    await t.orch.signal(run.id, { kind: "abort_requested" });
    await t.flush();
    expect(await t.runOf(broken.id)).toMatchObject({ status: "error", error: { code: "INTERNAL" } });
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([run.id]);
    expect(await systemMessages(t.db)).toEqual([]);
    expect(t.logger.error).toHaveBeenCalled();
    await t.orch.stop();
  });

  it("abort 는 adapter.abort 를 부르고 aborted 로 전이한다", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_started" });
    await t.orch.abort(run.id);

    expect(t.adapter.calls.abort).toEqual([{ runId: run.id, sessionKey: t.sessionKey }]);
    expect(await t.runOf(run.id)).toMatchObject({ status: "aborted", endedAt: expect.any(String) });
    expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({ type: "RUN_ABORTED", by: "user" });
    expect(await systemMessages(t.db)).toEqual([]);

    await t.orch.abort(run.id); // 이미 끝난 런은 아무것도 하지 않는다
    expect(t.adapter.calls.abort).toHaveLength(1);
    await expect(t.orch.abort(uuid())).rejects.toMatchObject({ body: { code: "NOT_FOUND" } });

    // 디스패치 전(세션 큐 대기) 런은 Gateway 에 보낸 적이 없어 어댑터를 부르지 않는다
    const head = await t.enqueue(await t.say("@dev 하나"));
    const waiting = await t.enqueue(await t.say("@dev 둘"));
    await t.orch.abort(waiting.id);
    expect((await t.runOf(waiting.id)).status).toBe("aborted");
    expect(t.adapter.calls.abort).toHaveLength(1);
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([run.id, head.id]);
    await t.orch.stop();
  });

  it("ack 전(send 대기 중)에 abort 하면 어댑터가 쥔 전송을 버린다(forgetRun) — 플러그인이 늦게 붙어도 보내지 않는다", async () => {
    const t = await setup();
    let ack: () => void = () => undefined;
    t.adapter.script(
      (input) =>
        new Promise((resolve) => {
          ack = () => resolve({ admission: "dispatch", providerRunId: input.runId });
        }),
    );
    const run = await t.enqueue();
    await t.flush();
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([run.id]);

    await t.orch.abort(run.id);

    expect((await t.runOf(run.id)).status).toBe("aborted");
    expect(t.adapter.calls.forget).toEqual([run.id]);
    // 늦게 온 ack 는 닫힌 런을 건드리지 않는다
    const eventsBefore = await t.eventsOf(run.id);
    ack();
    await t.flush();
    expect(await t.runOf(run.id)).toMatchObject({ status: "aborted" });
    expect(await t.eventsOf(run.id)).toEqual(eventsBefore);
    await t.orch.stop();
  });

  it("종료된 런에 늦게 온 정본은 runId 를 달아 저장만 하고 상태는 그대로", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_started" });
    await t.orch.abort(run.id);
    const before = await t.eventsOf(run.id);
    const statesBefore = t.states.length;
    // 종료 뒤 늦게 온 Gateway 이벤트·신호도 버린다
    t.adapter.emit({
      kind: "run_event",
      runId: run.id,
      event: { type: "TEXT_MESSAGE_CONTENT", runId: run.id, messageId: run.id, delta: "늦음" },
    });
    t.adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
    await t.db.idle();
    await vi.advanceTimersByTimeAsync(50);

    const ack = await t.orch.onCanonical(
      t.outbound({ runId: run.id, text: "늦은 답" }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    expect(await getMessage(t.db, ack.messageId ?? "")).toMatchObject({ runId: run.id, bodyMd: "늦은 답" });
    expect(await t.runOf(run.id)).toMatchObject({ status: "aborted", hasCanonical: false });
    expect(await t.eventsOf(run.id)).toEqual(before);
    expect(t.states).toHaveLength(statesBefore);
    // 늦어도 릴레이 판단은 한다(스펙 8장)
    expect(t.onAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: ack.messageId }),
      expect.objectContaining({ id: run.id }),
    );
    await t.orch.stop();
  });

  it("recoverOnBoot 는 종료되지 않은 런을 SERVER_RESTART 로 닫고 개수를 돌려준다", async () => {
    const t = await setup();
    // 이 프로세스가 방금 enqueue 한 런은 닫지 않는다
    const mine = await t.enqueue();
    expect(await t.orch.recoverOnBoot()).toBe(0);
    expect((await t.runOf(mine.id)).status).toBe("queued");
    await t.orch.stop();
    const make = async (status: Run["status"]) => {
      const run = await insertRun(t.db, {
        channelId: t.channelId,
        conversationId: t.conversationId,
        agentId: t.agentId,
        triggerKind: "mention",
        rootMessageId: uuid(),
        relayDepth: 0,
        sessionKey: t.sessionKey,
        createdAt: new Date(),
      });
      return status === "queued" ? run : await updateRun(t.db, run.id, { status });
    };
    const open = [mine, await make("queued"), await make("streaming"), await make("finalizing")];
    const closed = await make("done");

    const rebootAdapter = new FakeAdapter();
    const rebooted = createOrchestrator({
      db: t.db,
      workspaceId: t.workspaceId,
      bus: t.bus,
      registry: createAdapterRegistry([rebootAdapter]),
      logger: t.logger as unknown as OrchestratorLogger,
      onAgentMessage: t.onAgentMessage,
    });
    expect(await rebooted.recoverOnBoot()).toBe(4);

    for (const run of open) {
      expect(await t.runOf(run.id)).toMatchObject({
        status: "error",
        error: { code: "SERVER_RESTART" },
        endedAt: expect.any(String),
      });
      expect((await t.eventsOf(run.id)).map((e) => e.type).slice(-2)).toEqual([
        "STATE_SNAPSHOT",
        "RUN_ERROR",
      ]);
    }
    expect((await t.runOf(closed.id)).status).toBe("done");
    expect(await systemMessages(t.db)).toEqual([]);
    // 부팅 정리는 어댑터 연결 전이다 — Gateway abort·forgetRun 을 부르지 않는다
    expect(rebootAdapter.calls.abort).toEqual([]);
    expect(rebootAdapter.calls.forget).toEqual([]);
    expect(await rebooted.activeRuns(t.channelId)).toEqual([]);
    expect(await rebooted.recoverOnBoot()).toBe(0);
    await rebooted.stop();
  });

  it("maxInflight(2)를 넘는 런은 앞 런이 끝날 때까지 send 되지 않는다", async () => {
    const t = await setup({ timeouts: { maxInflight: 2, queuedMs: undefined } }); // undefined 는 기본값을 덮지 않는다
    // 연결이 다른 에이전트들 — 상한은 연결과 상관없이 센다
    const other1 = await seedChannelWithAgent(t.db, { gatewayId: uuid(), agentHandle: "o1", sameOrg: true });
    const other2 = await seedChannelWithAgent(t.db, { gatewayId: uuid(), agentHandle: "o2", sameOrg: true });
    const a = await t.enqueue();
    const b = await t.enqueue(await t.say("@dev hi", other1), { agentId: other1.agentId });
    const c = await t.enqueue(await t.say("@dev hi", other2), { agentId: other2.agentId });
    await t.flush();
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([a.id, b.id]);
    expect(await t.orch.activeRuns(t.channelId)).toEqual([
      expect.objectContaining({ id: a.id, status: "queued" }),
    ]);
    expect(await t.orch.activeRuns(other2.channelId)).toEqual([
      expect.objectContaining({ id: c.id, status: "queued" }),
    ]);

    await t.orch.signal(b.id, { kind: "gateway_aborted" });
    expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([a.id, b.id, c.id]);
    expect((await t.eventsOf(b.id)).at(-1)).toMatchObject({ type: "RUN_ABORTED", by: "gateway" });
    await t.orch.stop();
  });

  it.each([
    ["다른 Gateway 로", "office"],
    ["Gateway 가 빈 채로 기다리다 Gateway 로", "none"],
  ] as const)(
    "maxInflight 를 기다리는 사이 에이전트를 옮기면(%s) 맡을 때의 연결로 보내지 않고 ADAPTER_UNAVAILABLE 로 닫는다",
    async (_label, from) => {
      const t = await setup({ timeouts: { maxInflight: 1, queuedMs: undefined } });
      const other = await seedChannelWithAgent(t.db, { gatewayId: uuid(), agentHandle: "o1", sameOrg: true });
      const a = await t.enqueue(await t.say("@dev hi", other), { agentId: other.agentId });
      if (from === "none") await t.db.update(agents).set({ gatewayId: null }).where(eq(agents.id, t.agentId));
      const b = await t.enqueue();
      await t.flush();
      expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([a.id]);

      const home = await insertGateway(t.db, t.workspaceId, { id: uuid(), name: "집" });
      await t.db.update(agents).set({ gatewayId: home.id }).where(eq(agents.id, t.agentId));
      await t.orch.signal(a.id, { kind: "gateway_aborted" });
      await t.flush();
      expect(t.adapter.calls.send.map((s) => s.runId)).toEqual([a.id]);
      expect(await t.runOf(b.id)).toMatchObject({ status: "error", error: { code: "ADAPTER_UNAVAILABLE" } });
      await t.orch.stop();
    },
  );

  it("런을 못 찾는 정본은 런 없이 저장되고 warn 로그 — 서버가 그 에이전트에게 만든 세션의 키일 때만", async () => {
    const t = await setup();
    // 세션 행이 없으면(이 세션에서 불린 적이 없다) 대상에 맞춘 키여도 받지 않는다
    await expect(
      t.orch.onCanonical(
        t.outbound({ outboundId: "no-session", text: "혼잣말" }),
        "openclaw",
        FAKE_GATEWAY_ID,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "이 대화에만 보낼 수 있습니다" });
    expect(await t.db.select().from(messages).where(eq(messages.externalId, "no-session"))).toEqual([]);

    await seedAgentSession(t.db, { conversationId: t.conversationId, agentId: t.agentId });
    const ack = await t.orch.onCanonical(
      t.outbound({ text: "혼잣말", replyToInboundId: uuid() }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    expect(await getMessage(t.db, ack.messageId ?? "")).toMatchObject({
      authorId: t.agentId,
      bodyMd: "혼잣말",
    });
    expect((await getMessage(t.db, ack.messageId ?? ""))?.runId).toBeUndefined();
    expect(t.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ outboundId: expect.any(String), messageId: ack.messageId }),
      "canonical message without run",
    );
    expect(t.onAgentMessage).not.toHaveBeenCalled();

    // 모르는 에이전트의 정본은 저장하지 않고 거부한다
    await expect(
      t.orch.onCanonical(t.outbound({ agentId: "ghost" }), "openclaw", FAKE_GATEWAY_ID),
    ).rejects.toMatchObject({
      body: { code: "NOT_FOUND" },
    });
    await t.orch.stop();
  });

  it("보관한 에이전트의 런 없는 정본은 저장하되 silent(푸시 없음) — 보관 전에는 같은 글이 silent 없이 나간다", async () => {
    const t = await setup();
    const created: Array<{ message: Message; silent?: true }> = [];
    t.bus.on("message.created", (p) => created.push(p));
    await seedAgentSession(t.db, { conversationId: t.conversationId, agentId: t.agentId });
    // 사람(@owner 꼴)을 부르는 본문 — 푸시 트리거는 silent 가 없을 때만 대상을 찾는다
    const before = await t.orch.onCanonical(
      t.outbound({ text: `<@u:${t.userId}> 보관 전` }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    expect(created.find((p) => p.message.id === before.messageId)?.silent).toBeUndefined();

    await t.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, t.agentId));
    const after = await t.orch.onCanonical(
      t.outbound({ text: `<@u:${t.userId}> 보관 뒤` }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    expect(await getMessage(t.db, after.messageId ?? "")).toMatchObject({ authorId: t.agentId });
    expect((await getMessage(t.db, after.messageId ?? ""))?.mentions?.users).toEqual([t.userId]);
    expect(created.find((p) => p.message.id === after.messageId)?.silent).toBe(true);
    expect(t.onAgentMessage).not.toHaveBeenCalled();
    await t.orch.stop();
  });

  it("대문자로 저장된 providerAgentId — 런은 저장된 id 그대로 키를 만들고, 소문자 agentId 의 런 없는 정본도 그 에이전트에 붙는다", async () => {
    const t = await setup();
    await t.db.update(agents).set({ providerAgentId: "Dev" }).where(eq(agents.id, t.agentId));
    const run = await t.enqueue();
    await t.flush();
    expect((await t.runOf(run.id)).status).toBe("queued");
    expect(t.adapter.calls.send).toEqual([
      expect.objectContaining({ runId: run.id, sessionKey: `agent:Dev:dodok:channel:${t.conversationId}` }),
    ]);

    const ack = await t.orch.onCanonical(
      t.outbound({ text: "혼잣말", agentId: "dev", sessionKey: t.sessionKey }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    expect(await getMessage(t.db, ack.messageId ?? "")).toMatchObject({
      authorId: t.agentId,
      bodyMd: "혼잣말",
    });
    await t.orch.stop();
  });

  it("정본 상관관계: runId 가 없으면 세션의 미종료 런, 그다음 replyToInboundId 가 트리거한 런", async () => {
    const t = await setup();
    const trigger = await t.say("@dev 하나");
    const run = await t.enqueue(trigger);
    await t.flush();
    const bySession = await t.orch.onCanonical(t.outbound(), "openclaw", FAKE_GATEWAY_ID);
    expect((await getMessage(t.db, bySession.messageId ?? ""))?.runId).toBe(run.id);

    await t.orch.signal(run.id, { kind: "gateway_final" });
    expect((await t.runOf(run.id)).status).toBe("done");
    const byReply = await t.orch.onCanonical(
      // 런이 끝나 세션으로는 못 찾는다 — replyToInboundId 로 찾는다(세션 키는 그 대화의 것이어야 한다 — assertCanonicalConversation)
      t.outbound({ replyToInboundId: trigger.id }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    expect((await getMessage(t.db, byReply.messageId ?? ""))?.runId).toBe(run.id);

    // 다른 채널의 런 id 를 달고 와도 그 런에 붙이지 않는다
    const second = await createChannel(t.db, {
      workspaceId: t.workspaceId,
      createdBy: t.userId,
      name: "second",
    });
    await addMember(t.db, second.id, { memberType: "agent", memberId: t.agentId }, t.logger);
    const secondConversation = await seedConversation(t.db, second.id);
    await seedAgentSession(t.db, { conversationId: secondConversation, agentId: t.agentId });
    const crossed = await t.orch.onCanonical(
      t.outbound({
        conversationId: secondConversation,
        runId: run.id,
        sessionKey: `agent:dev:dodok:channel:${secondConversation}`,
      }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    expect(await getMessage(t.db, crossed.messageId ?? "")).toMatchObject({
      channelId: second.id,
      authorId: t.agentId,
    });
    expect((await getMessage(t.db, crossed.messageId ?? ""))?.runId).toBeUndefined();
    await t.orch.stop();
  });

  it("Gateway 가 먼저 보낸 RUN_ERROR·RUN_ABORTED 는 종료 전이에서 다시 만들지 않는다", async () => {
    const t = await setup();
    const errored = await t.enqueue(await t.say("@dev 하나"));
    await t.flush();
    t.adapter.emit({
      kind: "run_event",
      runId: errored.id,
      event: { type: "RUN_ERROR", runId: errored.id, message: "provider failed", code: "provider_error" },
    });
    t.adapter.emit({
      kind: "run_signal",
      runId: errored.id,
      signal: { kind: "gateway_error", code: "provider_error", message: "provider failed" },
    });
    await t.db.idle();
    expect((await t.eventsOf(errored.id)).map((e) => e.type)).toEqual([
      "RUN_QUEUED",
      "RUN_ERROR",
      "STATE_SNAPSHOT",
    ]);
    expect(await systemMessages(t.db)).toEqual([]); // Gateway 오류는 런 버블로 보인다

    const aborted = await t.enqueue(await t.say("@dev 둘"));
    await t.flush();
    t.adapter.emit({
      kind: "run_event",
      runId: aborted.id,
      event: { type: "RUN_ABORTED", runId: aborted.id, by: "gateway" },
    });
    t.adapter.emit({ kind: "run_signal", runId: aborted.id, signal: { kind: "gateway_aborted" } });
    await t.db.idle();
    expect((await t.eventsOf(aborted.id)).map((e) => e.type)).toEqual([
      "RUN_QUEUED",
      "RUN_ABORTED",
      "STATE_SNAPSHOT",
    ]);
    await t.orch.stop();
  });

  it("정본의 저장과 라우팅 사이에 뒤따라온 이벤트가 끼지 않는다", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    const seen: string[] = [];
    t.bus.on("run.state", (p) => seen.push(`런 ${p.run.status}`));
    t.onAgentMessage.mockImplementation(async (message) => {
      // 진짜 라우터처럼 DB 만 만진다
      await t.db.section(async () => void seen.push(`라우팅 ${(await t.runOf(message.runId ?? "")).status}`));
    });
    const ack = t.orch.onCanonical(t.outbound({ runId: run.id }), "openclaw", FAKE_GATEWAY_ID);
    // 정본과 같은 묶음으로 런의 끝이 온다 — 먼저 처리되면 위임·서브세션이 답을 보기 전에 그 런을 닫힌 것으로 센다
    t.adapter.emit({
      kind: "run_signal",
      runId: run.id,
      signal: { kind: "gateway_error", code: "unknown", message: "" },
    });
    await ack;
    await t.db.idle();
    expect(seen[0]).toBe("라우팅 queued");
    expect(seen.length).toBeGreaterThan(1);
    await t.orch.stop();
  });

  it("라우팅을 기다리는 사이 finalizing 이 끝나도 이미 저장된 정본이 있으면 스냅샷 메시지를 만들지 않는다", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "snapshot" });
    t.onAgentMessage.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 20_000)));
    const pendingAck = t.orch.onCanonical(
      t.outbound({ runId: run.id, text: "정본" }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    // 저장은 진짜 시간에 끝난다 — 라우팅이 시작된 뒤에 시계를 돌린다
    await vi.waitFor(() => expect(t.onAgentMessage).toHaveBeenCalled());
    // 상한은 울렸지만 저장·라우팅이 한 구역이라 끝날 때까지 줄을 선다
    await vi.advanceTimersByTimeAsync(10_000);
    // 줄이 잡혀 있어 시험의 질의도 설 수 없다 — 밖에서 본다
    expect(await rawSql(t.db, "SELECT status FROM runs WHERE id = $1", [run.id])).toEqual([
      { status: "finalizing" },
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    const ack = await pendingAck;
    await t.db.idle();
    expect((await t.runOf(run.id)).status).toBe("done");
    const bodies = (await t.db.select().from(messages).where(eq(messages.runId, run.id))).map(
      (m) => m.bodyMd,
    );
    expect(bodies).toEqual(["정본"]);
    expect((await t.eventsOf(run.id)).at(-1)).toMatchObject({
      type: "RUN_FINISHED",
      messageIds: [ack.messageId],
    });
    await t.orch.stop();
  });

  describe("폴백의 MEDIA: 줄(스펙 4.6)과 finalizing 상한 연장(Ruling 2)", () => {
    const bodiesOf = async (t: Awaited<ReturnType<typeof setup>>, runId: string) =>
      (await t.db.select().from(messages).where(eq(messages.runId, runId))).map((m) => m.bodyMd);
    const finalWith = async (t: Awaited<ReturnType<typeof setup>>, snapshot: string) => {
      const run = await t.enqueue();
      await t.flush();
      t.adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
      t.adapter.emit({
        kind: "run_signal",
        runId: run.id,
        signal: { kind: "gateway_final" },
        snapshotText: snapshot,
      });
      await t.flush();
      expect((await t.runOf(run.id)).status).toBe("finalizing");
      return run;
    };
    /** finalizing 이 정확히 ms 에 닫히는가 — ms-1 에는 열려 있고 ms 에 done */
    const closesAt = async (t: Awaited<ReturnType<typeof setup>>, runId: string, ms: number) => {
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect((await t.runOf(runId)).status).toBe("finalizing");
      await vi.advanceTimersByTimeAsync(1);
      expect((await t.runOf(runId)).status).toBe("done");
    };

    it("스냅샷의 단독 줄 MEDIA: 를 걷고 저장한다 — 호스트 경로는 본문·로그에 남지 않고 걷은 수만 로그에", async () => {
      const t = await setup();
      const run = await finalWith(t, "결과\n\nMEDIA:/Users/x/a.png");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "gateway" });
      expect(await bodiesOf(t, run.id)).toEqual(["결과"]);
      expect(t.logger.warn).toHaveBeenCalledWith(
        { runId: run.id, mediaLinesDropped: 1 },
        "gateway snapshot media lines dropped",
      );
      const logged = JSON.stringify([t.logger.warn.mock.calls, t.logger.info.mock.calls]);
      expect(logged).not.toContain("/Users/x");
      expect(t.onAgentMessage).toHaveBeenCalledTimes(1);
      await t.orch.stop();
    });

    it("스냅샷이 MEDIA: 줄뿐이면 메시지를 만들지 않고 done(gateway)", async () => {
      const t = await setup();
      const run = await finalWith(t, "MEDIA:/Users/x/a.png\nMEDIA:/Users/x/b.png\n");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "gateway" });
      expect(await bodiesOf(t, run.id)).toEqual([]);
      expect(t.onAgentMessage).not.toHaveBeenCalled();
      await t.orch.stop();
    });

    it.each([
      ["MEDIA 없음 → 10초", "그냥 답", 10_000],
      ["MEDIA 2줄 → 70초", "답\nMEDIA:/a.png\nMEDIA:/b.png", 70_000],
      ["MEDIA 5줄 → 120초 상한", `답\n${"MEDIA:/a.png\n".repeat(5)}`, 120_000],
    ])("finalizing 상한: %s", async (_label, snapshot, ms) => {
      const t = await setup();
      const run = await finalWith(t, snapshot);
      await closesAt(t, run.id, ms);
      await t.orch.stop();
    });

    it("늘어난 상한 안에 정본이 오면 정본 하나만 남는다(같은 답 두 번 저장 없음)", async () => {
      const t = await setup();
      const run = await finalWith(t, "답\nMEDIA:/Users/x/a.png\nMEDIA:/Users/x/b.png");
      await vi.advanceTimersByTimeAsync(40_000); // 옛 상한(10초)은 지났다 — 플러그인이 아직 올리는 중
      expect((await t.runOf(run.id)).status).toBe("finalizing");
      await t.orch.onCanonical(t.outbound({ runId: run.id, text: "답" }), "openclaw", FAKE_GATEWAY_ID);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "plugin" });
      expect(await bodiesOf(t, run.id)).toEqual(["답"]);
      await t.orch.stop();
    });

    it("상한 연장은 주입한 timeouts 를 따른다(finalizingMs + 줄당 finalizingMediaLineMs, finalizingMaxMs 까지)", async () => {
      const t = await setup({
        timeouts: { finalizingMs: 100, finalizingMediaLineMs: 50, finalizingMaxMs: 180 },
      });
      const one = await finalWith(t, "a\nMEDIA:/x");
      await closesAt(t, one.id, 150);
      const t2 = await setup({
        timeouts: { finalizingMs: 100, finalizingMediaLineMs: 50, finalizingMaxMs: 180 },
      });
      const two = await finalWith(t2, "a\nMEDIA:/x\nMEDIA:/y");
      await closesAt(t2, two.id, 180);
      await t.orch.stop();
      await t2.orch.stop();
    });

    it("중복 gateway_final 은 상한을 다시 늘리지 않는다", async () => {
      const t = await setup();
      const run = await finalWith(t, "답\nMEDIA:/a.png");
      await vi.advanceTimersByTimeAsync(30_000);
      t.adapter.emit({
        kind: "run_signal",
        runId: run.id,
        signal: { kind: "gateway_final" },
        snapshotText: "답\nMEDIA:/a.png",
      });
      await t.db.idle();
      await closesAt(t, run.id, 10_000);
      await t.orch.stop();
    });

    it("정본의 attachmentIds — 같은 채널 브리지 첨부만 묶고, 빠진 id 는 outboundId 와 함께 경고 한 줄", async () => {
      const t = await setup();
      const other = await createChannel(t.db, {
        workspaceId: t.workspaceId,
        createdBy: t.userId,
        name: "other",
      });
      const ok = await bridgeAttachment(t.db, t.channelId);
      const stray = await bridgeAttachment(t.db, other.id);
      const run = await t.enqueue();
      await t.flush();
      const out = t.outbound({ runId: run.id, text: "", attachmentIds: [ok, stray] });
      const { messageId } = await t.orch.onCanonical(out, "openclaw", FAKE_GATEWAY_ID);
      const stored = await getMessage(t.db, messageId ?? "");
      expect(stored).toMatchObject({ bodyMd: "", attachments: [{ id: ok }] });
      expect(t.logger.warn).toHaveBeenCalledWith(
        { outboundId: out.outboundId, dropped: [stray] },
        "outbound attachments dropped",
      );
      // 본문 없는(미디어만) 정본도 라우팅된다
      expect(t.onAgentMessage).toHaveBeenCalledWith(
        expect.objectContaining({ id: messageId }),
        expect.anything(),
      );
      await t.orch.stop();
    });
  });

  describe("진단 로그 — 본문·토큰 없이 런 종료 한 줄, 상한으로 닫힐 때 한 줄", () => {
    type Spy = ReturnType<typeof vi.fn>;
    const lines = (spy: Spy, msg: string) =>
      spy.mock.calls.filter((call) => call[1] === msg).map((call) => call[0] as Record<string, unknown>);
    /** 로그 객체의 키가 정확히 이것뿐이고, 어느 값에도 메시지 본문이 없다 */
    const expectOnlyKeys = (line: Record<string, unknown> | undefined, keys: string[], bodies: string[]) => {
      expect(Object.keys(line ?? {}).sort()).toEqual([...keys].sort());
      for (const body of bodies) expect(JSON.stringify(line)).not.toContain(body);
    };
    const ENDED_KEYS = ["runId", "channelId", "agentId", "status", "durationMs"];
    const TIMEOUT_KEYS = ["runId", "reason", "statusBefore", "elapsedMs"];

    it("done(plugin) — info 「run ended」 한 줄(finalSource·durationMs), 상한 줄 없음", async () => {
      const t = await setup();
      const run = await t.enqueue(await t.say("@dev 비밀 질문"));
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      await vi.advanceTimersByTimeAsync(3_000);
      await t.orch.onCanonical(t.outbound({ runId: run.id, text: "비밀 답" }), "openclaw", FAKE_GATEWAY_ID);
      await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "비밀 답" });

      const ended = lines(t.logger.info, "run ended");
      expect(ended).toEqual([
        {
          runId: run.id,
          channelId: t.channelId,
          agentId: t.agentId,
          status: "done",
          finalSource: "plugin",
          durationMs: 3_000,
        },
      ]);
      expectOnlyKeys(ended[0], [...ENDED_KEYS, "finalSource"], ["비밀 질문", "비밀 답"]);
      expect(lines(t.logger.warn, "run closed by timeout")).toEqual([]);
      expect(lines(t.logger.info, "run closed by timeout")).toEqual([]);
      await t.orch.stop();
    });

    it("queue_timeout — warn 「run closed by timeout」(queued·120s) 뒤 info 「run ended」(error·TIMEOUT)", async () => {
      const t = await setup();
      const run = await t.enqueue(await t.say("@dev 비밀 질문"));
      await t.flush();
      await vi.advanceTimersByTimeAsync(120_000);

      const closed = lines(t.logger.warn, "run closed by timeout");
      expect(closed).toEqual([
        { runId: run.id, reason: "queue_timeout", statusBefore: "queued", elapsedMs: 120_000 },
      ]);
      expectOnlyKeys(closed[0], TIMEOUT_KEYS, ["비밀 질문"]);
      const ended = lines(t.logger.info, "run ended");
      expect(ended).toEqual([
        {
          runId: run.id,
          channelId: t.channelId,
          agentId: t.agentId,
          status: "error",
          errorCode: "TIMEOUT",
          durationMs: 120_000,
        },
      ]);
      expectOnlyKeys(ended[0], [...ENDED_KEYS, "errorCode"], ["비밀 질문", "queued timeout"]);
      // 원인(상한)이 결과(종료)보다 먼저 찍힌다
      const warnAt = t.logger.warn.mock.invocationCallOrder[
        t.logger.warn.mock.calls.findIndex((c) => c[1] === "run closed by timeout")
      ] as number;
      const infoAt = t.logger.info.mock.invocationCallOrder[
        t.logger.info.mock.calls.findIndex((c) => c[1] === "run ended")
      ] as number;
      expect(warnAt).toBeLessThan(infoAt);
      await t.orch.stop();
    });

    it("run_timeout — warn(reason run_timeout, statusBefore tool)", async () => {
      const t = await setup({ timeouts: { runMs: RUN_MS } });
      const run = await t.enqueue();
      await t.flush();
      await vi.advanceTimersByTimeAsync(1_000);
      await t.orch.signal(run.id, { kind: "tool_start" });
      await vi.advanceTimersByTimeAsync(600_000);

      expect(lines(t.logger.warn, "run closed by timeout")).toEqual([
        { runId: run.id, reason: "run_timeout", statusBefore: "tool", elapsedMs: 601_000 },
      ]);
      expect(lines(t.logger.info, "run ended")).toEqual([
        expect.objectContaining({
          runId: run.id,
          status: "error",
          errorCode: "TIMEOUT",
          durationMs: 601_000,
        }),
      ]);
      await t.orch.stop();
    });

    it("ack 전 상한 — warn(reason undelivered, statusBefore queued)", async () => {
      const t = await setup();
      t.adapter.script(() => new Promise(() => undefined)); // ack 가 오지 않는다
      const run = await t.enqueue();
      await t.flush();
      await vi.advanceTimersByTimeAsync(120_000);

      expect(lines(t.logger.warn, "run closed by timeout")).toEqual([
        { runId: run.id, reason: "undelivered", statusBefore: "queued", elapsedMs: 120_000 },
      ]);
      expect(lines(t.logger.info, "run ended")).toEqual([
        expect.objectContaining({ runId: run.id, status: "error", errorCode: "ADAPTER_UNAVAILABLE" }),
      ]);
      await t.orch.stop();
    });

    it("final_timeout 은 정상 경로일 수 있어 info — 정본이 먼저 온 queued 런도, 스냅샷 경로도", async () => {
      const t = await setup();
      const early = await t.enqueue(await t.say("@dev 하나"));
      await t.flush();
      await t.orch.onCanonical(t.outbound({ runId: early.id, text: "비밀 답" }), "openclaw", FAKE_GATEWAY_ID);
      await vi.advanceTimersByTimeAsync(10_000);
      const late = await t.enqueue(await t.say("@dev 둘"));
      await t.flush();
      await t.orch.signal(late.id, { kind: "gateway_started" });
      await t.orch.signal(late.id, { kind: "gateway_final" }, { message: "비밀 스냅샷" });
      await vi.advanceTimersByTimeAsync(10_000);

      const closed = lines(t.logger.info, "run closed by timeout");
      expect(closed).toEqual([
        { runId: early.id, reason: "final_timeout", statusBefore: "finalizing", elapsedMs: 10_000 },
        { runId: late.id, reason: "final_timeout", statusBefore: "finalizing", elapsedMs: 10_000 },
      ]);
      for (const line of closed) expectOnlyKeys(line, TIMEOUT_KEYS, ["비밀 답", "비밀 스냅샷"]);
      expect(lines(t.logger.warn, "run closed by timeout")).toEqual([]);
      const ended = lines(t.logger.info, "run ended");
      expect(ended).toEqual([
        expect.objectContaining({
          runId: early.id,
          status: "done",
          finalSource: "plugin",
          durationMs: 10_000,
        }),
        expect.objectContaining({
          runId: late.id,
          status: "done",
          finalSource: "gateway",
          durationMs: 10_000,
        }),
      ]);
      for (const line of ended)
        expectOnlyKeys(line, [...ENDED_KEYS, "finalSource"], ["비밀 답", "비밀 스냅샷"]);
      await t.orch.stop();
    });

    it("abort·Gateway 오류로 끝나도 「run ended」 한 줄, 상한 줄은 없다", async () => {
      const t = await setup();
      const aborted = await t.enqueue(await t.say("@dev 하나"));
      await t.flush();
      await t.orch.abort(aborted.id);
      const errored = await t.enqueue(await t.say("@dev 둘"));
      await t.flush();
      await t.orch.signal(errored.id, {
        kind: "gateway_error",
        code: "provider_error",
        message: "비밀 오류 본문",
      });

      const ended = lines(t.logger.info, "run ended");
      expect(ended).toEqual([
        expect.objectContaining({ runId: aborted.id, status: "aborted" }),
        expect.objectContaining({ runId: errored.id, status: "error", errorCode: "provider_error" }),
      ]);
      expectOnlyKeys(ended[0], ENDED_KEYS, []);
      expectOnlyKeys(ended[1], [...ENDED_KEYS, "errorCode"], ["비밀 오류 본문"]);
      expect(lines(t.logger.warn, "run closed by timeout")).toEqual([]);
      await t.orch.stop();
    });
  });

  describe("스레드 런", () => {
    /** 루트와 그 스레드 답글 @dev 로 스레드 런 하나 */
    async function threadRun(t: Awaited<ReturnType<typeof setup>>) {
      const root = await t.say("루트");
      const reply = await t.say("@dev 스레드", t, root.id);
      const run = await t.enqueue(reply, { threadRootId: root.id });
      return { root, reply, run };
    }

    it("스레드 세션 키·threadRootId 로 런을 만들고 인바운드에 threadId 를 싣는다 — 정본은 그 스레드에 저장", async () => {
      const t = await setup();
      const { root, run } = await threadRun(t);
      await t.flush();
      const threadKey = `${t.sessionKey}:thread:${root.id}`;
      expect(run).toMatchObject({ sessionKey: threadKey, threadRootId: root.id });
      expect(t.states[0]).toMatchObject({ id: run.id, threadRootId: root.id });
      expect(t.adapter.calls.send).toEqual([
        expect.objectContaining({ runId: run.id, sessionKey: threadKey, threadId: root.id }),
      ]);
      const { messageId } = await t.orch.onCanonical(
        t.outbound({ runId: run.id, sessionKey: threadKey, threadId: root.id }),
        "openclaw",
        FAKE_GATEWAY_ID,
      );
      expect(await getMessage(t.db, messageId ?? "")).toMatchObject({ runId: run.id, threadRootId: root.id });
      await t.orch.stop();
    });

    it("채널 런과 스레드 런은 세션 큐가 달라 동시에 send 된다", async () => {
      const t = await setup();
      const channelRun = await t.enqueue();
      const { run } = await threadRun(t);
      await t.flush();
      expect(t.adapter.calls.send.map((d) => d.runId)).toEqual([channelRun.id, run.id]);
      await t.orch.stop();
    });

    it("붙은 플러그인이 스레드를 모르면 send 없이 PLUGIN_OUTDATED — 스레드에 run_error 카드(다시 실행), 채널 런은 정상", async () => {
      const t = await setup();
      t.adapter.setPluginCapabilities(["run_id_in_outbound", "config.set"]);
      const { root, run } = await threadRun(t);
      const channelRun = await t.enqueue();
      await t.flush();
      expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "PLUGIN_OUTDATED" } });
      expect(t.adapter.calls.send.map((d) => d.runId)).toEqual([channelRun.id]);
      expect(await systemMessages(t.db)).toEqual([
        expect.objectContaining({
          threadRootId: root.id,
          bodyMd: "@dev 가 스레드에서 답하지 못했습니다. 플러그인을 새로 설치해야 합니다(설정 → 연결)",
          systemMeta: { kind: "run_error", runId: run.id },
          components: expect.objectContaining({
            blocks: [expect.objectContaining({ items: [expect.objectContaining({ id: "retry_run" })] })],
          }),
        }),
      ]);
      await t.orch.stop();
    });

    // 에이전트별로 가르는 어댑터(러너)는 내부 id 를 모른다 — 내부 id 를 넘기면 스레드 런이 조용히 PLUGIN_OUTDATED 로 닫힌다
    it("스레드 지원 여부는 내부 에이전트 id 가 아니라 providerAgentId 로 묻는다", async () => {
      const t = await setup();
      const supports = vi.spyOn(t.adapter, "supports");
      await threadRun(t);
      await t.flush();
      expect(supports).toHaveBeenCalledWith("dev", FAKE_GATEWAY_ID, "threads");
      expect(supports.mock.calls.map(([agentId]) => agentId)).not.toContain(t.agentId);
      await t.orch.stop();
    });

    it("붙은 플러그인이 없으면 PLUGIN_OUTDATED 로 단정하지 않고 보낸다(어댑터가 플러그인을 기다린다)", async () => {
      const t = await setup();
      t.adapter.setPluginCapabilities([]);
      t.adapter.setSetupDetail({
        ...t.adapter.setupDetail(),
        bridge: { state: "down", plugin: null },
      });
      const { run } = await threadRun(t);
      await t.flush();
      expect(t.adapter.calls.send.map((d) => d.runId)).toEqual([run.id]);
      expect((await t.runOf(run.id)).status).toBe("queued");
      await t.orch.stop();
    });

    // Gateway 둘 — 「플러그인 붙음」은 첫 Gateway(setupDetail)가 아니라 그 런의 연결을 본다. 에이전트는 둘째 Gateway(B)에 묶는다
    async function onSecondGateway(
      t: Awaited<ReturnType<typeof setup>>,
      plugins: { a: boolean; b: boolean },
      bThreads: boolean,
    ) {
      const b = await insertGateway(t.db, t.workspaceId, { id: uuid(), name: "둘째" });
      await t.db.update(agents).set({ gatewayId: b.id }).where(eq(agents.id, t.agentId));
      const base = t.adapter.setupDetail();
      if (base.provider !== "openclaw") throw new Error("openclaw fake expected");
      const plugin = base.bridge.plugin;
      const entry = (id: string, attached: boolean) => ({
        id,
        name: id,
        url: "ws://127.0.0.1:19001",
        enabled: true,
        gateway: base.gateway,
        bridge: attached ? base.bridge : { state: "down" as const, plugin: null },
      });
      // 계약의 단수 상세는 첫 Gateway(A) 것이다
      t.adapter.setSetupDetail({ ...base, bridge: entry(FAKE_GATEWAY_ID, plugins.a).bridge });
      vi.spyOn(t.adapter, "gatewaySetupDetails").mockReturnValue([
        entry(FAKE_GATEWAY_ID, plugins.a),
        entry(b.id, plugins.b),
      ]);
      vi.spyOn(t.adapter, "supports").mockImplementation(
        (_agent, connectionId) => connectionId === b.id && plugins.b && plugin !== null && bThreads,
      );
      return b;
    }

    it("첫 Gateway 에 플러그인이 붙어 있어도 그 런의 Gateway 에 없으면 PLUGIN_OUTDATED 로 단정하지 않고 보낸다", async () => {
      const t = await setup();
      const b = await onSecondGateway(t, { a: true, b: false }, false);
      const { run } = await threadRun(t);
      await t.flush();
      expect(t.adapter.calls.connections.send).toEqual([b.id]);
      expect((await t.runOf(run.id)).status).toBe("queued");
      await t.orch.stop();
    });

    it("첫 Gateway 에 플러그인이 없어도 그 런의 Gateway 플러그인이 스레드를 모르면 PLUGIN_OUTDATED", async () => {
      const t = await setup();
      await onSecondGateway(t, { a: false, b: true }, false);
      const { run } = await threadRun(t);
      await t.flush();
      expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "PLUGIN_OUTDATED" } });
      expect(t.adapter.calls.send).toEqual([]);
      await t.orch.stop();
    });

    // 어댑터 목록에 없는 Gateway(부팅 때 못 넣었거나 그 사이 빠진 것) — 실물 supports 는 모르는 연결이면 false 라, 첫 Gateway
    // 플러그인으로 대신 보면 재설치 안내(PLUGIN_OUTDATED)가 잘못 뜬다. 단정하지 않고 보내면 실물 send 가 ADAPTER_UNAVAILABLE 로 닫는다
    it("그 런의 Gateway 가 어댑터 목록에 없으면 첫 Gateway 에 플러그인이 붙어 있어도 PLUGIN_OUTDATED 로 단정하지 않고 보낸다", async () => {
      const t = await setup();
      const unknown = await insertGateway(t.db, t.workspaceId, { id: uuid(), name: "모름" });
      await t.db.update(agents).set({ gatewayId: unknown.id }).where(eq(agents.id, t.agentId));
      const detail = t.adapter.setupDetail();
      expect(detail.provider === "openclaw" && detail.bridge.plugin).toBeTruthy();
      expect(t.adapter.gatewaySetupDetails().map((g) => g.id)).toEqual([FAKE_GATEWAY_ID]);
      const known = new Set(t.adapter.gatewaySetupDetails().map((g) => g.id));
      vi.spyOn(t.adapter, "supports").mockImplementation((_agent, connectionId) =>
        known.has(connectionId ?? ""),
      );
      const { run } = await threadRun(t);
      await t.flush();
      expect(t.adapter.calls.connections.send).toEqual([unknown.id]);
      expect((await t.runOf(run.id)).status).toBe("queued");
      await t.orch.stop();
    });

    it("정본의 threadId 가 세션 키·런의 스레드와 다르면 저장하지 않고 VALIDATION·warn", async () => {
      const t = await setup();
      const { root, run } = await threadRun(t);
      await t.flush();
      const threadKey = `${t.sessionKey}:thread:${root.id}`;
      const other = await t.say("다른 루트");
      const cases: Partial<OutboundMessage>[] = [
        { runId: run.id, sessionKey: threadKey }, // threadId 없음
        { runId: run.id, sessionKey: threadKey, threadId: other.id }, // 키와 다름
        { runId: run.id, sessionKey: `${t.sessionKey}:thread:${other.id}`, threadId: other.id }, // 런의 스레드와 다름
        { runId: run.id, sessionKey: t.sessionKey }, // 스레드 런에 채널 키
      ];
      for (const over of cases) {
        await expect(t.orch.onCanonical(t.outbound(over), "openclaw", FAKE_GATEWAY_ID)).rejects.toMatchObject(
          {
            body: { code: "VALIDATION" },
          },
        );
      }
      expect(await t.db.select().from(messages).where(eq(messages.kind, "normal"))).toHaveLength(3);
      expect(t.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ runId: run.id }),
        "canonical thread mismatch — rejected",
      );
      expect((await t.runOf(run.id)).hasCanonical).toBe(false);
      await t.orch.stop();
    });

    it("스레드 런의 정본이 채널 키에 그 런의 threadId 를 실으면 거절한다(키 쪽 대조)", async () => {
      const t = await setup();
      const { root, run } = await threadRun(t);
      await t.flush();
      await expect(
        t.orch.onCanonical(
          t.outbound({ runId: run.id, sessionKey: t.sessionKey, threadId: root.id }),
          "openclaw",
          FAKE_GATEWAY_ID,
        ),
      ).rejects.toMatchObject({
        body: { code: "VALIDATION", message: expect.stringContaining("threadId does not match") },
      });
      expect(await t.db.select().from(messages).where(eq(messages.kind, "normal"))).toHaveLength(2);
      await t.orch.stop();
    });

    it("런 없는 정본은 세션 키의 스레드에 저장하고, 채널 키에 threadId 가 붙으면 거절한다", async () => {
      const t = await setup();
      const root = await t.say("루트");
      await seedAgentSession(t.db, {
        conversationId: t.conversationId,
        agentId: t.agentId,
        threadRootId: root.id,
      });
      const { messageId } = await t.orch.onCanonical(
        t.outbound({ text: "혼잣말", sessionKey: `${t.sessionKey}:thread:${root.id}`, threadId: root.id }),
        "openclaw",
        FAKE_GATEWAY_ID,
      );
      expect(await getMessage(t.db, messageId ?? "")).toMatchObject({
        authorId: t.agentId,
        threadRootId: root.id,
      });
      expect((await getMessage(t.db, messageId ?? ""))?.runId).toBeUndefined();

      await expect(
        t.orch.onCanonical(
          t.outbound({ text: "샌 말", sessionKey: t.sessionKey, threadId: root.id }),
          "openclaw",
          FAKE_GATEWAY_ID,
        ),
      ).rejects.toMatchObject({ body: { code: "VALIDATION" } });
      expect(await t.db.select().from(messages).where(eq(messages.bodyMd, "샌 말"))).toEqual([]);
      await t.orch.stop();
    });

    it("채널 런에 스레드 정본이 오면 거절한다", async () => {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      const root = await t.say("루트");
      await expect(
        t.orch.onCanonical(
          t.outbound({ runId: run.id, sessionKey: `${t.sessionKey}:thread:${root.id}`, threadId: root.id }),
          "openclaw",
          FAKE_GATEWAY_ID,
        ),
      ).rejects.toMatchObject({ body: { code: "VALIDATION" } });
      await t.orch.stop();
    });

    it("finalizing 상한의 스냅샷 메시지도 런의 스레드에 저장한다", async () => {
      const t = await setup();
      const { root, run } = await threadRun(t);
      await t.flush();
      t.adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
      t.adapter.emit({
        kind: "run_signal",
        runId: run.id,
        signal: { kind: "gateway_final" },
        snapshotText: "스냅샷 답",
      });
      await t.db.idle();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await t.runOf(run.id)).toMatchObject({ status: "done", finalSource: "gateway" });
      const stored = (await t.db.select().from(messages).where(eq(messages.runId, run.id))).map(rowToMessage);
      expect(stored).toEqual([expect.objectContaining({ bodyMd: "스냅샷 답", threadRootId: root.id })]);
      await t.orch.stop();
    });
  });

  it("저장된 providerAgentId 가 세션 키 규칙 밖이면 런을 만들어 곧바로 error(INVALID_AGENT_ID) — 사유 있는 run_error 카드, send 없음", async () => {
    const t = await setup();
    await t.db.update(agents).set({ providerAgentId: "dev:main" }).where(eq(agents.id, t.agentId));
    const run = await t.enqueue();
    await t.flush();
    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "INVALID_AGENT_ID" } });
    expect(t.adapter.calls.send).toEqual([]);
    expect((await t.eventsOf(run.id)).map((e) => e.type)).toEqual([
      "RUN_QUEUED",
      "STATE_SNAPSHOT",
      "RUN_ERROR",
    ]);
    expect(await systemMessages(t.db)).toEqual([
      expect.objectContaining({
        bodyMd:
          "@dev 실행이 실패했습니다: OpenClaw 에이전트 id 가 세션 키 규칙(영문, 숫자, _, -)에 맞지 않습니다. 올바른 id로 에이전트를 다시 등록하세요",
        systemMeta: { kind: "run_error", runId: run.id },
      }),
    ]);
    expect((await systemMessages(t.db))[0]?.components).toBeUndefined();
    await t.orch.stop();
  });

  it("Gateway 의 사유 모를 실패(unknown)는 run_error 카드 + 「다시 실행」, 사유 있는 provider_error 는 카드 없음", async () => {
    const t = await setup();
    const unknown = await t.enqueue(await t.say("@dev 하나"));
    await t.flush();
    t.adapter.emit({
      kind: "run_signal",
      runId: unknown.id,
      signal: { kind: "gateway_error", code: "unknown", message: "" },
    });
    await t.db.idle();
    expect(await t.runOf(unknown.id)).toMatchObject({ status: "error", error: { code: "unknown" } });
    expect(await systemMessages(t.db)).toEqual([
      expect.objectContaining({
        bodyMd: "@dev 실행이 실패했습니다: unknown",
        systemMeta: { kind: "run_error", runId: unknown.id },
        components: expect.objectContaining({
          blocks: [expect.objectContaining({ items: [expect.objectContaining({ id: "retry_run" })] })],
        }),
      }),
    ]);

    const provider = await t.enqueue(await t.say("@dev 둘"));
    await t.flush();
    t.adapter.emit({
      kind: "run_signal",
      runId: provider.id,
      signal: { kind: "gateway_error", code: "provider_error", message: "provider failed" },
    });
    await t.db.idle();
    expect(await t.runOf(provider.id)).toMatchObject({ status: "error", error: { code: "provider_error" } });
    expect(await systemMessages(t.db)).toHaveLength(1);
    await t.orch.stop();
  });

  describe("답이 이미 채널에 있는 런의 「다시 실행」", () => {
    const itemIds = (card: Message | undefined): string[] =>
      (card?.components?.blocks ?? []).flatMap((block) =>
        block.type === "actions" ? block.items.map((item) => item.id) : [],
      );

    it("정본이 저장된 뒤 런 상한(TIMEOUT)으로 닫히면 run_error 카드에 「다시 실행」을 싣지 않는다", async () => {
      const t = await setup({ timeouts: { runMs: 50 } });
      const run = await t.enqueue();
      await t.flush();
      await t.orch.signal(run.id, { kind: "gateway_started" });
      await t.orch.onCanonical(t.outbound({ runId: run.id, text: "답" }), "openclaw", FAKE_GATEWAY_ID);
      expect(await t.runOf(run.id)).toMatchObject({ status: "streaming", hasCanonical: true });

      await vi.advanceTimersByTimeAsync(51);

      expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "TIMEOUT" } });
      const [card] = await systemMessages(t.db);
      expect(card).toMatchObject({
        bodyMd: "@dev 실행이 실패했습니다: TIMEOUT",
        systemMeta: { kind: "run_error", runId: run.id },
      });
      expect(card?.components).toBeUndefined();
      await t.orch.stop();
    });

    it.each([
      ["TIMEOUT", { kind: "run_timeout" } as const],
      ["unknown", { kind: "gateway_error", code: "unknown", message: "" } as const],
      ["ADAPTER_UNAVAILABLE", { kind: "gateway_error", code: "ADAPTER_UNAVAILABLE", message: "x" } as const],
    ])(
      "%s 로 닫힌 뒤 정본이 늦게 오면 저장·릴레이는 하고 그 런의 「다시 실행」 카드를 닫는다",
      async (_code, signal) => {
        const t = await setup();
        const run = await t.enqueue();
        await t.flush();
        await t.orch.signal(run.id, { kind: "gateway_started" });
        await t.orch.signal(run.id, signal);
        const [card] = await systemMessages(t.db);
        expect(itemIds(card)).toEqual(["retry_run"]);
        expect(card?.componentState?.consumed).toEqual([]);
        const updated: Message[] = [];
        t.bus.on("message.updated", (p) => updated.push(p.message));

        const ack = await t.orch.onCanonical(
          t.outbound({ runId: run.id, text: "늦은 답" }),
          "openclaw",
          FAKE_GATEWAY_ID,
        );

        expect(await getMessage(t.db, ack.messageId ?? "")).toMatchObject({
          runId: run.id,
          bodyMd: "늦은 답",
        });
        expect(t.onAgentMessage).toHaveBeenCalledWith(
          expect.objectContaining({ id: ack.messageId }),
          expect.objectContaining({ id: run.id }),
        );
        expect((await getMessage(t.db, card?.id ?? ""))?.componentState?.consumed).toEqual(["retry_run"]);
        expect(updated.map((m) => m.id)).toEqual([card?.id]);
        await t.orch.stop();
      },
    );
  });

  it("보관한 에이전트의 런이 실패로 닫힌 뒤 정본이 늦게 와도(보관 갈래) 저장만 하고 「다시 실행」 카드를 닫는다", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_started" });
    await t.orch.signal(run.id, { kind: "gateway_error", code: "unknown", message: "" });
    const [card] = await systemMessages(t.db);
    expect(card?.componentState?.consumed).toEqual([]);
    await t.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, t.agentId));

    const ack = await t.orch.onCanonical(
      t.outbound({ runId: run.id, text: "늦은 답" }),
      "openclaw",
      FAKE_GATEWAY_ID,
    );

    expect(await getMessage(t.db, ack.messageId ?? "")).toMatchObject({ runId: run.id, bodyMd: "늦은 답" });
    expect(t.onAgentMessage).not.toHaveBeenCalled();
    expect((await getMessage(t.db, card?.id ?? ""))?.componentState?.consumed).toEqual(["retry_run"]);
    await t.orch.stop();
  });

  it("러너 로그인 실패(PROVIDER_AUTH)는 사유 있는 run_error 카드 — 코드가 아니라 할 일을 보이고, 다시 로그인한 뒤 「다시 실행」", async () => {
    const t = await setup();
    const run = await t.enqueue();
    await t.flush();
    t.adapter.emit({
      kind: "run_signal",
      runId: run.id,
      signal: { kind: "gateway_error", code: "PROVIDER_AUTH", message: "Not logged in" },
    });
    await t.db.idle();
    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "PROVIDER_AUTH" } });
    expect(await systemMessages(t.db)).toEqual([
      expect.objectContaining({
        bodyMd: "@dev 실행이 실패했습니다: 러너의 Claude Code 로그인을 확인하세요",
        systemMeta: { kind: "run_error", runId: run.id },
        components: expect.objectContaining({
          blocks: [expect.objectContaining({ items: [expect.objectContaining({ id: "retry_run" })] })],
        }),
      }),
    ]);
    await t.orch.stop();
  });

  it("러너가 거절한 까닭은 아는 글일 때만 카드에 보인다", async () => {
    for (const [message, shown] of [
      [runnerFailureText("sandbox", "claude"), runnerFailureText("sandbox", "claude")],
      // 옛 서버를 위해 머리를 붙여 온 것은 떼고 보인다
      [runnerFailureMessage("compaction", "claude"), runnerFailureText("compaction", "claude")],
      ["[눌러](https://x) @all", undefined],
    ] as const) {
      const t = await setup();
      const run = await t.enqueue();
      await t.flush();
      t.adapter.emit({
        kind: "run_signal",
        runId: run.id,
        signal: { kind: "gateway_error", code: "INTERNAL", message },
      });
      await t.db.idle();
      expect((await systemMessages(t.db)).map((m) => m.bodyMd)).toEqual(
        shown === undefined ? [] : [`@dev 실행이 실패했습니다: ${shown}`],
      );
      await t.orch.stop();
    }
  });

  it("새 워크트리에서 하던 일이면 그 워크트리를 말하고, 러너가 거절한 까닭은 거기서도 그대로 보인다", async () => {
    for (const [code, message, shown] of [
      [
        "RUNNER_CEILING",
        "path:tree_elsewhere",
        "이 서브세션의 워크트리(브랜치 `board/7`)를 사용할 수 없습니다",
      ],
      ["RUNNER_CEILING", "permissionMode", "러너 설정이 이 에이전트를 허용하지 않습니다(permissionMode)"],
      ["INTERNAL", runnerFailureText("sandbox", "codex"), runnerFailureText("sandbox", "codex")],
    ] as const) {
      const t = await setup();
      const runnerTokenId = await insertRunnerToken(t.db, t.workspaceId);
      const tree = uuid();
      await t.db.insert(runnerProjects).values({
        id: tree,
        workspaceId: t.workspaceId,
        runnerTokenId,
        rootId: "src",
        relPath: "app-7",
        label: "app-7",
        branch: "board/7",
        origin: "board",
        createdAt: new Date(),
      });
      await t.db
        .update(conversations)
        .set({ worktreeProjectId: tree })
        .where(eq(conversations.id, t.conversationId));
      const run = await t.enqueue();
      await t.db.update(runs).set({ program: "codex" }).where(eq(runs.id, run.id));
      await t.flush();
      t.adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_error", code, message } });
      await t.db.idle();
      const [card] = await systemMessages(t.db);
      expect(card?.bodyMd).toContain(shown);
      await t.orch.stop();
    }
  });

  it("usage CUSTOM 은 저장하지 않고 runs.usage 를 갱신하고, 어댑터 status 는 bus adapter.status 로", async () => {
    const t = await setup();
    const statuses: AdapterStatus[] = [];
    t.bus.on("adapter.status", (s) => statuses.push(s));
    const run = await t.enqueue();
    await t.flush();
    t.adapter.emit({
      kind: "run_event",
      runId: run.id,
      event: {
        type: "CUSTOM",
        runId: run.id,
        name: "openclaw.usage",
        value: { inputTokens: 10, outputTokens: 5, model: "m" },
      },
    });
    await t.db.idle();
    expect((await t.runOf(run.id)).usage).toEqual({ inputTokens: 10, outputTokens: 5, model: "m" });
    expect((await t.eventsOf(run.id)).map((e) => e.type)).toEqual(["RUN_QUEUED"]);

    const status: AdapterStatus = {
      provider: "openclaw",
      gateways: [fakeGatewayStatus({ gateway: "reconnecting", bridge: "down" })],
    };
    t.adapter.emit({
      kind: "status",
      status,
      capabilities: {
        agentsList: true,
        configSet: true,
        promptEveryRun: false,
        serverSessionIds: false,
      },
    });
    await t.db.idle();
    expect(statuses).toEqual([status]);

    await t.orch.stop();
    t.adapter.emit({ kind: "status", status, capabilities: t.adapter.capabilities() });
    await t.db.idle();
    expect(statuses).toHaveLength(1); // stop 뒤엔 구독 해제
  });
});

describe("리액션 — 다음 런에 싣고, send 가 받아들여졌을 때만 커서를 올린다(리액션 계획 판정 PR1)", () => {
  const T0 = new Date("2026-10-07T00:00:00.000Z");
  const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
  const dispatch: Parameters<FakeAdapter["script"]>[0] = (input) => ({
    admission: "dispatch",
    providerRunId: input.runId,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 채널 세션 행을 T0 커서로 먼저 만들고, 에이전트 답 하나와 그 답에 리액션을 다는 손잡이를 준다 */
  async function reactionSetup() {
    const t = await setup();
    const mia = uuid();
    await t.db.insert(users).values({
      id: mia,
      workspaceId: t.workspaceId,
      handle: "mia",
      displayName: "mia",
      authProvider: "local",
      createdAt: T0,
    });
    const session = (
      await ensureSession(t.db, t.adapter, {
        conversationId: t.conversationId,
        agentId: t.agentId,
      })
    ).session;
    const answer = await createAgentMessage(t.db, new ServerBus(), {
      conversationId: t.conversationId,
      agentId: t.agentId,
      bodyMd: "배포 순서는 먼저 DB 마이그레이션",
      externalId: "ext-answer",
    });
    const react = async (emoji: string, sec: number, userId = mia) =>
      t.db.insert(messageReactions).values({ messageId: answer.id, userId, emoji, createdAt: at(sec) });
    const cursor = async () =>
      (await one(t.db.select().from(agentSessions).where(eq(agentSessions.id, session.id))))?.reactionsSeenAt;
    /** n 번째 send 에 실린 리액션 — `by emoji at초` */
    const carried = (n: number) =>
      t.adapter.calls.send[n]?.context.reactions?.map(
        (r) => `${r.by} ${r.emoji} ${(Date.parse(r.at) - T0.getTime()) / 1000}`,
      );
    /** 런을 정본으로 끝낸다 — 같은 세션의 다음 런이 나갈 수 있다 */
    const finish = async (runId: string) => {
      await t.orch.signal(runId, { kind: "gateway_final" });
      await t.orch.signal(runId, { kind: "canonical_received" });
    };
    return { ...t, mia, session, answer, react, cursor, carried, finish };
  }

  it("실은 것 가운데 가장 늦은 시각으로 커서를 올린다 — ack 를 기다리는 사이 달린 것은 다음 런에 남는다", async () => {
    const t = await reactionSetup();
    await t.react("👍", 1);
    await t.react("🎉", 2, t.userId);
    vi.setSystemTime(at(10));

    const first = await t.enqueue();
    expect(t.carried(0)).toEqual(["mia 👍 1", "owner 🎉 2"]);
    expect(t.adapter.calls.send[0]?.context.reactionsOmitted).toBeUndefined();
    await t.react("👀", 5);
    await t.flush();
    expect(await t.cursor()).toEqual(at(2));

    await t.finish(first.id);
    const second = await t.enqueue();
    expect(t.carried(1)).toEqual(["mia 👀 5"]);
    await t.flush();
    await t.finish(second.id);
    await t.enqueue();
    expect(t.adapter.calls.send[2]?.context.reactions).toBeUndefined();
    await t.orch.stop();
  });

  it("drop 이면 커서를 올리지 않는다 — 다음 런에 다시 실린다", async () => {
    const t = await reactionSetup();
    await t.react("👍", 1);
    t.adapter.script(() => ({ admission: "drop", reason: "bot-loop-protection" }));
    const dropped = await t.enqueue();
    await t.flush();
    expect((await t.runOf(dropped.id)).status).toBe("error");
    expect(t.carried(0)).toEqual(["mia 👍 1"]);
    expect(await t.cursor()).toEqual(T0);

    t.adapter.script(dispatch);
    await t.enqueue();
    expect(t.carried(1)).toEqual(["mia 👍 1"]);
    await t.orch.stop();
  });

  it("send 가 던지면 커서를 올리지 않는다 — 다음 런에 다시 실린다", async () => {
    const t = await reactionSetup();
    await t.react("👍", 1);
    t.adapter.script(() => {
      throw new AdapterError("ADAPTER_UNAVAILABLE", "plugin gone");
    });
    const failed = await t.enqueue();
    await t.flush();
    expect((await t.runOf(failed.id)).status).toBe("error");
    expect(await t.cursor()).toEqual(T0);

    t.adapter.script(dispatch);
    await t.enqueue();
    expect(t.carried(1)).toEqual(["mia 👍 1"]);
    await t.orch.stop();
  });

  it("ack 전에 중지한 런은 늦게 받아들여져도 커서를 올리지 않는다 — 다음 런에 다시 실린다(Review Focus 2)", async () => {
    const t = await reactionSetup();
    await t.react("👍", 1);
    let accept: (() => void) | undefined;
    t.adapter.script(
      (input) =>
        new Promise((resolve) => {
          accept = () => resolve({ admission: "dispatch", providerRunId: input.runId });
        }),
    );
    const run = await t.enqueue();
    expect(t.carried(0)).toEqual(["mia 👍 1"]);
    await t.orch.abort(run.id);
    expect((await t.runOf(run.id)).status).toBe("aborted");
    accept?.();
    await t.flush();
    expect(await t.cursor()).toEqual(T0);

    t.adapter.script(dispatch);
    await t.enqueue();
    expect(t.carried(1)).toEqual(["mia 👍 1"]);
    await t.orch.stop();
  });

  it("커서가 null 인 세션은 싣지 않고, 받아들여지면 그때 시각으로 채운다", async () => {
    const t = await reactionSetup();
    await t.db.update(agentSessions).set({ reactionsSeenAt: null }).where(eq(agentSessions.id, t.session.id));
    await t.react("👍", 1);
    vi.setSystemTime(at(10));
    let accept: (() => void) | undefined;
    t.adapter.script(
      (input) =>
        new Promise((resolve) => {
          accept = () => resolve({ admission: "dispatch", providerRunId: input.runId });
        }),
    );
    const first = await t.enqueue();
    expect(t.adapter.calls.send[0]?.context.reactions).toBeUndefined();
    vi.setSystemTime(at(12));
    accept?.();
    await t.flush();
    expect(await t.cursor()).toEqual(at(12));

    await t.finish(first.id);
    await t.react("🎉", 13);
    await t.enqueue();
    expect(t.carried(1)).toEqual(["mia 🎉 13"]);
    await t.orch.stop();
  });

  // 러너 대기열에 선 것도 send 가 성공한 것이다(리액션 스펙 「런에 싣기」 절) — 그 런이 시작 전에 중지돼도 다시 싣지 않는다
  // (OpenClaw 의 ack 뒤 중지와 같은 꼴)
  it("러너가 자기 대기열에 세운 런(queued: true)도 받아들여진 것이라 커서를 올린다 — 다음 런에 다시 싣지 않는다", async () => {
    const t = await reactionSetup();
    t.adapter.setCapabilities({
      agentsList: true,
      configSet: true,
      promptEveryRun: true,
      serverSessionIds: true,
    });
    t.adapter.script((input) => ({ admission: "dispatch", providerRunId: input.runId, queued: true }));
    await t.react("👍", 1);
    vi.setSystemTime(at(10));

    const first = await t.enqueue();
    expect(t.carried(0)).toEqual(["mia 👍 1"]);
    await t.flush();
    expect((await t.runOf(first.id)).status).toBe("queued");
    expect(await t.cursor()).toEqual(at(1));

    await t.finish(first.id);
    await t.enqueue();
    expect(t.adapter.calls.send[1]?.context.reactions).toBeUndefined();
    await t.orch.stop();
  });

  it("싣지 않은 런은 커서를 건드리지 않는다", async () => {
    const t = await reactionSetup();
    vi.setSystemTime(at(10));
    await t.enqueue();
    await t.flush();
    expect(t.adapter.calls.send[0]?.context.reactions).toBeUndefined();
    expect(await t.cursor()).toEqual(T0);
    await t.orch.stop();
  });

  it("러너 세션을 새로 여는 런(채널 규칙 리비전 변경)은 그 전에 달린 리액션을 싣지 않는다 — 판정 뒤의 커서로 고른다", async () => {
    const t = await reactionSetup();
    t.adapter.setCapabilities({
      agentsList: true,
      configSet: true,
      promptEveryRun: true,
      serverSessionIds: true,
    });
    const first = await t.enqueue();
    await t.flush();
    await t.finish(first.id);
    await t.react("👍", 1);
    await updateChannel(t.db, t.channelId, { prompt: "짧게 답해" });
    vi.setSystemTime(at(10));

    await t.enqueue();
    // 새 세션으로 열렸다(세션 id 가 바뀜)
    expect(t.adapter.calls.sendOpts[1]?.providerSessionId).not.toBe(
      t.adapter.calls.sendOpts[0]?.providerSessionId,
    );
    expect(t.adapter.calls.send[1]?.context.reactions).toBeUndefined();
    await t.flush();
    expect(await t.cursor()).toEqual(at(10));
    await t.orch.stop();
  });
});

describe("에이전트 명령 런(에이전트 명령 스펙 5.1·C13)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const commandRun = async (t: Awaited<ReturnType<typeof setup>>, body: string, name: string, args = "") =>
    t.enqueue(await t.say(body), { triggerKind: "command", command: { name, args } });
  const agentMessages = async (db: DbOrTx) =>
    (await db.select().from(messages).where(eq(messages.authorType, "agent"))).map(rowToMessage);

  it("command run deliver carries command", async () => {
    const t = await setup();
    await commandRun(t, "@dev /think high", "think", "high");
    await t.flush();
    expect(t.adapter.calls.send).toHaveLength(1);
    expect(t.adapter.calls.send[0]?.command).toEqual({ name: "think", args: "high" });
    // 평범한 멘션 런에는 싣지 않는다
    await t.enqueue(await t.say("@dev 안녕"));
    await t.orch.stop();
  });

  it("평범한 멘션 런의 deliver 에는 command 가 없다", async () => {
    const t = await setup();
    await t.enqueue(await t.say("@dev /status 는 뭐야"));
    await t.flush();
    expect(t.adapter.calls.send[0]?.command).toBeUndefined();
    await t.orch.stop();
  });

  it('handled drop closes command run as done with "/status 완료"', async () => {
    const t = await setup();
    t.adapter.script(() => ({ admission: "drop", reason: "handled" }));
    const run = await commandRun(t, "@dev /status", "status");
    await t.flush();
    expect((await t.runOf(run.id)).status).toBe("finalizing");
    await vi.advanceTimersByTimeAsync(DEFAULT_RUN_TIMEOUTS.finalizingMs);
    expect(await t.runOf(run.id)).toMatchObject({ status: "done" });
    expect((await agentMessages(t.db)).map((m) => [m.bodyMd, m.runId])).toEqual([["`/status` 완료", run.id]]);
    expect(await systemMessages(t.db)).toEqual([]);
    await t.orch.stop();
  });

  it("handled drop 뒤 답 글이 오면 그 글로 닫고 「완료」 줄을 붙이지 않는다", async () => {
    const t = await setup();
    t.adapter.script(() => ({ admission: "drop", reason: "handled" }));
    const run = await commandRun(t, "@dev /status", "status");
    await t.flush();
    await t.orch.onCanonical(t.outbound({ text: "상태: 좋음" }), "openclaw", FAKE_GATEWAY_ID);
    await vi.advanceTimersByTimeAsync(DEFAULT_RUN_TIMEOUTS.finalizingMs);
    expect((await t.runOf(run.id)).status).toBe("done");
    expect((await agentMessages(t.db)).map((m) => m.bodyMd)).toEqual(["상태: 좋음"]);
    await t.orch.stop();
  });

  it('empty final → "/compact 완료"', async () => {
    const t = await setup();
    const run = await commandRun(t, "@dev /compact", "compact");
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "" });
    await vi.advanceTimersByTimeAsync(DEFAULT_RUN_TIMEOUTS.finalizingMs);
    expect((await t.runOf(run.id)).status).toBe("done");
    expect((await agentMessages(t.db)).map((m) => m.bodyMd)).toEqual(["`/compact` 완료"]);
    await t.orch.stop();
  });

  it("non-command handled drop still errors", async () => {
    const t = await setup();
    t.adapter.script(() => ({ admission: "drop", reason: "handled" }));
    const run = await t.enqueue(await t.say("@dev 안녕"));
    await t.flush();
    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "DROPPED:handled" } });
    await t.orch.stop();
  });

  it("평범한 런의 빈 final 은 「완료」 줄을 남기지 않는다", async () => {
    const t = await setup();
    const run = await t.enqueue(await t.say("@dev 안녕"));
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_final" }, { message: "" });
    await vi.advanceTimersByTimeAsync(DEFAULT_RUN_TIMEOUTS.finalizingMs);
    expect((await t.runOf(run.id)).status).toBe("done");
    expect(await agentMessages(t.db)).toEqual([]);
    await t.orch.stop();
  });

  it("명령 런이 명령 없이 들어오면(서버를 다시 띄운 뒤 트리거 글이 명령이 아니다) 평범한 글로 보내지 않고 닫는다", async () => {
    const t = await setup();
    const run = await t.enqueue(await t.say("@dev 안녕"), { triggerKind: "command" });
    await t.flush();
    expect(t.adapter.calls.send).toHaveLength(0);
    expect(await t.runOf(run.id)).toMatchObject({ status: "error", error: { code: "VALIDATION" } });
    await t.orch.stop();
  });

  it("다시 푼 명령이 막히는 것이면 보내지 않고 VALIDATION 으로 닫는다(재리뷰 N7)", async () => {
    const t = await setup();
    const run = await t.enqueue(await t.say("@dev /think high /elevated full"), { triggerKind: "command" });
    await t.flush();
    expect(t.adapter.calls.send).toHaveLength(0);
    expect(await t.runOf(run.id)).toMatchObject({
      status: "error",
      error: { code: "VALIDATION", message: "명령 인수에 다른 `/` 명령을 넣을 수 없습니다" },
    });
    await t.orch.stop();
  });

  it("맡을 때 명령이 없으면 트리거 글을 다시 푼다", async () => {
    const t = await setup();
    await t.enqueue(await t.say("@dev /help"), { triggerKind: "command" });
    await t.flush();
    expect(t.adapter.calls.send[0]?.command).toEqual({ name: "help", args: "" });
    await t.orch.stop();
  });

  it("supportsCommands — 붙은 플러그인의 능력, 플러그인이 없으면 막지 않는다", async () => {
    const t = await setup();
    const agent = { id: t.agentId, provider: "openclaw", providerAgentId: "dev" } as const;
    expect(await t.orch.supportsCommands(agent)).toBe(true);
    t.adapter.setPluginCapabilities(["threads"]);
    expect(await t.orch.supportsCommands(agent)).toBe(false);
    await t.orch.stop();
  });
});

describe("전달 커서 — 다음 런의 context.deliveredUpTo(이어 가는 세션은 지난 턴 뒤 새 글만)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-27T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const finish = async (t: Awaited<ReturnType<typeof setup>>, runId: string) => {
    await t.orch.signal(runId, { kind: "gateway_final" });
    await t.orch.signal(runId, { kind: "canonical_received" });
  };
  const sessionRow = async (t: Awaited<ReturnType<typeof setup>>, threadRootId: string | null = null) =>
    (await t.db.select().from(agentSessions)).find((r) => r.threadRootId === threadRootId);

  it("첫 런은 필드가 없고, 둘째 런은 첫 런의 트리거 글 시각을 싣는다 — 커서는 ack 가 아니라 런 시작에서 오른다", async () => {
    const t = await setup();
    const m1 = await t.say("@dev 첫째");
    const first = await t.enqueue(m1);
    await t.flush();
    expect(t.adapter.calls.send[0]?.context.deliveredUpTo).toBeUndefined();
    // ack(dispatch) 만으로는 오르지 않는다 — 프롬프트가 세션에 들어갔다는 신호(started 전이)를 기다린다
    expect((await sessionRow(t))?.deliveredUpTo).toBeNull();
    await t.orch.signal(first.id, { kind: "gateway_started" });
    expect((await sessionRow(t))?.deliveredUpTo?.toISOString()).toBe(m1.createdAt);
    await finish(t, first.id);
    vi.setSystemTime(new Date("2026-11-27T00:01:00.000Z"));
    const second = await t.enqueue(await t.say("@dev 둘째"));
    await t.flush();
    expect(t.adapter.calls.send[1]?.context.deliveredUpTo).toBe(m1.createdAt);
    await finish(t, second.id);
    await t.orch.stop();
  });

  const startedRun = async (t: Awaited<ReturnType<typeof setup>>, text: string) => {
    const m = await t.say(text);
    const run = await t.enqueue(m);
    await t.flush();
    await t.orch.signal(run.id, { kind: "gateway_started" });
    await finish(t, run.id);
    return m;
  };

  it("러너가 받고 거절하면(ack 뒤 RUNNER_CEILING 등 — 시작 없이 닫힘) 커서는 앞 값 그대로", async () => {
    const t = await setup();
    const m1 = await startedRun(t, "@dev 첫째");
    vi.setSystemTime(new Date("2026-11-27T00:01:00.000Z"));
    const rejected = await t.enqueue(await t.say("@dev 천장에 걸림"));
    await t.flush();
    await t.orch.signal(rejected.id, { kind: "gateway_error", code: "RUNNER_CEILING", message: "x" });
    expect((await sessionRow(t))?.deliveredUpTo?.toISOString()).toBe(m1.createdAt);
    vi.setSystemTime(new Date("2026-11-27T00:02:00.000Z"));
    await t.enqueue(await t.say("@dev 다시 해 줘"));
    await t.flush();
    expect(t.adapter.calls.send.at(-1)?.context.deliveredUpTo).toBe(m1.createdAt);
    await t.orch.stop();
  });

  it("러너 대기열에 섰다가(queued: true) 시작 전에 중지되면 커서는 앞 값 그대로", async () => {
    const t = await setup();
    const m1 = await startedRun(t, "@dev 첫째");
    vi.setSystemTime(new Date("2026-11-27T00:01:00.000Z"));
    t.adapter.script((input) => ({ admission: "dispatch", providerRunId: input.runId, queued: true }));
    const waiting = await t.enqueue(await t.say("@dev 기다림"));
    await t.flush();
    await t.orch.abort(waiting.id);
    expect((await sessionRow(t))?.deliveredUpTo?.toISOString()).toBe(m1.createdAt);
    t.adapter.script(() => ({ admission: "dispatch" }));
    vi.setSystemTime(new Date("2026-11-27T00:02:00.000Z"));
    await t.enqueue(await t.say("@dev 다음"));
    await t.flush();
    expect(t.adapter.calls.send.at(-1)?.context.deliveredUpTo).toBe(m1.createdAt);
    await t.orch.stop();
  });

  it("drop 이면 커서를 올리지 않는다", async () => {
    const t = await setup();
    t.adapter.script(() => ({ admission: "drop", reason: "bot-loop-protection" }));
    await t.enqueue(await t.say("@dev 첫째"));
    await t.flush();
    expect((await sessionRow(t))?.deliveredUpTo).toBeNull();
    await t.orch.stop();
  });

  it("명령 런은 대화 블록을 싣지 않으니 커서를 올리지 않는다", async () => {
    const t = await setup();
    await t.enqueue(await t.say("@dev /status"), {
      triggerKind: "command",
      command: { name: "status", args: "" },
    });
    await t.flush();
    expect(t.adapter.calls.send).toHaveLength(1);
    expect((await sessionRow(t))?.deliveredUpTo).toBeNull();
    await t.orch.stop();
  });

  it("스레드 세션은 대화 세션과 따로 — 첫 스레드 런은 필드가 없다", async () => {
    const t = await setup();
    const root = await t.say("루트 글");
    const first = await t.enqueue(await t.say("@dev 대화"));
    await t.flush();
    await finish(t, first.id);
    const reply = await t.say("@dev 스레드", undefined, root.id);
    const threadRun = await t.enqueue(reply, { threadRootId: root.id, rootMessageId: root.id });
    await t.flush();
    expect(t.adapter.calls.send[1]?.threadId).toBe(root.id);
    expect(t.adapter.calls.send[1]?.context.deliveredUpTo).toBeUndefined();
    await t.orch.signal(threadRun.id, { kind: "gateway_started" });
    expect((await sessionRow(t, root.id))?.deliveredUpTo?.toISOString()).toBe(reply.createdAt);
    await t.orch.stop();
  });
});
