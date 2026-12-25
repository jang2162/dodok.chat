import { RunEvent, type RunEventBody } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { messages, runEvents } from "../src/db/schema";
import { createAgentMessage, createUserMessage } from "../src/modules/messages/service";
import {
  appendRunEvent,
  chainHashes,
  countRunsToday,
  countSubagentEvents,
  findOpenRunBySession,
  findRunByTriggerMessage,
  getRun,
  insertRun,
  listOpenRuns,
  listRunEvents,
  listRunMessageIds,
  listRunsWithOpenSubagents,
  openSubagents,
  toRunState,
  updateRun,
} from "../src/modules/runs/store";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb, tid } from "./helpers/db";
import { channelConversation, seedChannelWithAgent } from "./helpers/seed";

async function setup() {
  const db = await newTestDb();
  const bus = new ServerBus();
  const ids = await seedChannelWithAgent(db);
  const sessionKey = `agent:dev:dodok:channel:${ids.conversationId}`;
  const newRun = async (over: Partial<Parameters<typeof insertRun>[1]> = {}) =>
    insertRun(db, {
      channelId: ids.channelId,
      conversationId: ids.conversationId,
      agentId: ids.agentId,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey,
      createdAt: new Date(),
      ...over,
    });
  return { db, bus, sessionKey, newRun, ...ids };
}

describe("runs store", () => {
  it("openSubagents 는 시작했고 끝나지 않은 것만, countSubagentEvents 는 그 서브에이전트의 이벤트를 모두 센다", async () => {
    const { db, newRun } = await setup();
    const run = await newRun();
    const other = await newRun();
    const [a, b, c] = [uuid(), uuid(), uuid()];
    const add = async (event: RunEventBody) => appendRunEvent(db, event.runId, event, new Date());
    const start = async (runId: string, subagentRunId: string) =>
      add({ type: "SUBAGENT_STARTED", runId, subagentRunId, name: "Explore" });
    expect(await openSubagents(db, run.id)).toEqual(new Set());
    await start(run.id, a);
    await start(run.id, b);
    await start(run.id, c);
    await start(other.id, uuid());
    await add({ type: "STEP_STARTED", runId: run.id, stepName: "안", subagentRunId: a });
    await add({ type: "STEP_STARTED", runId: run.id, stepName: "본 답" });
    await add({ type: "SUBAGENT_FINISHED", runId: run.id, subagentRunId: b });
    await add({ type: "SUBAGENT_ERROR", runId: run.id, subagentRunId: c, message: "x", code: "모르는 값" });
    expect(await openSubagents(db, run.id)).toEqual(new Set([a]));
    expect(await countSubagentEvents(db, run.id, a)).toBe(2);
    expect(await countSubagentEvents(db, run.id, uuid())).toBe(0);
  });

  it("listRunEvents 는 attributed 를 줄 때만 소속 붙은 이벤트를 싣고, 아니면 SUBAGENT_STARTED 에 label 을 채운다", async () => {
    const { db, bus, newRun, conversationId, agentId } = await setup();
    const run = await newRun();
    const runId = run.id;
    const sub = uuid();
    const add = async (event: RunEventBody) => appendRunEvent(db, runId, event, new Date());
    await add({ type: "SUBAGENT_STARTED", runId, subagentRunId: sub, name: "Explore" });
    await add({ type: "TEXT_MESSAGE_START", runId, messageId: "s", role: "assistant", subagentRunId: sub });
    await add({ type: "TEXT_MESSAGE_CONTENT", runId, messageId: "s", delta: "안의 글", subagentRunId: sub });
    await add({
      type: "REASONING_MESSAGE_CONTENT",
      runId,
      messageId: "r",
      delta: "안의 생각",
      subagentRunId: sub,
    });
    await add({ type: "TEXT_MESSAGE_CONTENT", runId, messageId: "m", delta: "본 답" });
    await add({
      type: "SUBAGENT_ERROR",
      runId,
      subagentRunId: sub,
      message: "안의 마지막 글",
      code: "failed",
    });

    const plain = await listRunEvents(db, runId, 0);
    expect(plain.map((e) => [e.seq, e.type])).toEqual([
      [1, "SUBAGENT_STARTED"],
      [5, "TEXT_MESSAGE_CONTENT"],
      [6, "SUBAGENT_ERROR"],
    ]);
    expect(plain[0]).toMatchObject({ name: "Explore", label: "Explore" });
    expect((await listRunEvents(db, runId, 2)).map((e) => e.seq)).toEqual([5, 6]);

    const all = await listRunEvents(db, runId, 0, { attributed: true });
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(all[0]).not.toHaveProperty("label");
    expect(all[2]).toMatchObject({ delta: "안의 글", subagentRunId: sub });
    expect(all[5]).toMatchObject({ message: "안의 마지막 글" });

    // 답 메시지를 지우면 서브에이전트의 글·생각 본문과 실패 문구도 걷힌다 — 줄의 시작과 실패했다는 사실은 남는다
    const reply = await createAgentMessage(db, bus, {
      conversationId,
      agentId,
      runId,
      externalId: "o1",
      bodyMd: "본 답",
    });
    await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, reply.id));
    for (const [opts, seqs] of [
      [{ attributed: true }, [1, 2, 6]],
      [{}, [1, 6]],
    ] as const) {
      const cleared = await listRunEvents(db, runId, 0, opts);
      expect(cleared.map((e) => e.seq)).toEqual(seqs);
      expect(cleared.at(-1)).toMatchObject({ type: "SUBAGENT_ERROR", message: "", code: "failed" });
    }
  });

  it("listRunsWithOpenSubagents 는 그 연결의 끝난 런 중 기간 안의 것만 준다", async () => {
    const { db, newRun } = await setup();
    const at = (min: number) => new Date(Date.UTC(2026, 8, 15, 1, min));
    const make = async (over: {
      connectionId?: string;
      created?: number;
      ended?: number;
      closed?: boolean;
      label?: string;
    }) => {
      const run = await newRun({
        connectionId: over.connectionId ?? tid("r1"),
        createdAt: at(over.created ?? 10),
      });
      if (over.ended !== undefined) await updateRun(db, run.id, { status: "done", endedAt: at(over.ended) });
      const subagentRunId = uuid();
      await appendRunEvent(
        db,
        run.id,
        {
          type: "SUBAGENT_STARTED",
          runId: run.id,
          subagentRunId,
          name: "Explore",
          ...(over.label === undefined ? {} : { label: over.label }),
        },
        at(11),
      );
      if (over.closed)
        await appendRunEvent(db, run.id, { type: "SUBAGENT_FINISHED", runId: run.id, subagentRunId }, at(12));
      return run.id;
    };
    const hit = await make({ ended: 20 });
    await make({}); // 아직 도는 런
    await make({ ended: 20, connectionId: tid("r2") });
    await make({ ended: 20, closed: true });
    await make({ ended: 20, label: "Explore" }); // 옛 러너의 기록
    await make({ ended: 14 }); // 기간보다 먼저 끝났다
    await make({ created: 31, ended: 32 }); // 러너가 붙은 뒤에 만든 런
    const found = await listRunsWithOpenSubagents(db, tid("r1"), {
      endedSince: at(15),
      createdBefore: at(30),
    });
    expect(found.map((r) => [r.run.id, r.open.size])).toEqual([[hit, 1]]);
  });

  it("스레드 런은 thread_root_id 를 저장하고 Run·RunState 가 싣는다", async () => {
    const { newRun, db } = await setup();
    const threadRootId = uuid();
    const run = await newRun({ threadRootId });
    expect(run.threadRootId).toBe(threadRootId);
    expect((await getRun(db, run.id))?.threadRootId).toBe(threadRootId);
    expect(toRunState(run).threadRootId).toBe(threadRootId);
    expect(await newRun()).not.toHaveProperty("threadRootId", expect.anything());
  });

  it("toRunState 는 추가 응답 런의 backgroundOriginRunId 를 싣는다(백그라운드 작업 스펙 5.7)", async () => {
    const { newRun } = await setup();
    const origin = await newRun();
    const followup = await newRun({ triggerKind: "background", backgroundOriginRunId: origin.id });
    expect(toRunState(followup).backgroundOriginRunId).toBe(origin.id);
    expect(toRunState(origin)).not.toHaveProperty("backgroundOriginRunId");
  });

  it("insertRun 은 queued 행을 만들고 getRun·updateRun 이 Run 도메인으로 돌려준다", async () => {
    const { db, newRun, channelId, agentId, sessionKey } = await setup();
    const triggerInteractionId = uuid();
    const run = await newRun({ triggerKind: "interaction", triggerInteractionId, relayHash: "h1" });
    expect(run).toEqual({
      id: run.id,
      channelId,
      conversationId: await channelConversation(db, channelId),
      agentId,
      triggerKind: "interaction",
      triggerInteractionId,
      rootMessageId: run.rootMessageId,
      relayDepth: 0,
      sessionKey,
      status: "queued",
      hasCanonical: false,
      createdAt: run.createdAt,
    });
    expect(await getRun(db, run.id)).toEqual(run);
    expect(await getRun(db, uuid())).toBeUndefined();

    const endedAt = new Date("2026-09-15T03:00:00.000Z");
    const updated = await updateRun(db, run.id, {
      status: "error",
      error: { code: "TIMEOUT", message: "queued timeout" },
      providerRunId: "p-1",
      usage: { inputTokens: 3 },
      endedAt,
    });
    expect(updated).toMatchObject({
      status: "error",
      error: { code: "TIMEOUT", message: "queued timeout" },
      providerRunId: "p-1",
      usage: { inputTokens: 3 },
      endedAt: endedAt.toISOString(),
    });
    expect(await getRun(db, run.id)).toEqual(updated);
    await expect(async () => updateRun(db, uuid(), { status: "done" })).rejects.toThrow();
  });

  it("appendRunEvent 는 런별로 seq 를 1부터 매기고 listRunEvents 는 afterSeq 초과를 순서대로 준다", async () => {
    const { db, newRun } = await setup();
    const a = await newRun();
    const b = await newRun();
    const ts = new Date("2026-09-15T01:00:00.000Z");
    const first = await appendRunEvent(db, a.id, { type: "RUN_QUEUED", runId: a.id, position: 0 }, ts);
    expect(first).toEqual({ type: "RUN_QUEUED", runId: a.id, position: 0, seq: 1, ts: ts.toISOString() });
    await appendRunEvent(db, b.id, { type: "RUN_QUEUED", runId: b.id }, ts);
    const second = await appendRunEvent(
      db,
      a.id,
      { type: "TEXT_MESSAGE_CONTENT", runId: a.id, messageId: "m", delta: "hi" },
      ts,
    );
    expect(second.seq).toBe(2);
    expect(
      (await appendRunEvent(db, b.id, { type: "STEP_STARTED", runId: b.id, stepName: "x" }, ts)).seq,
    ).toBe(2);

    expect(await listRunEvents(db, a.id, 0)).toEqual([first, second]);
    expect(await listRunEvents(db, a.id, 1)).toEqual([second]);
    expect(await listRunEvents(db, a.id, 2)).toEqual([]);
    for (const e of await listRunEvents(db, b.id, 0)) expect(RunEvent.safeParse(e).success).toBe(true);
    // 계약을 어긴 이벤트는 저장하지 않는다
    await expect(async () =>
      appendRunEvent(db, a.id, { type: "TEXT_MESSAGE_CONTENT", runId: a.id, messageId: "m", delta: "" }, ts),
    ).rejects.toThrow();
    expect(await db.select().from(runEvents)).toHaveLength(4);
  });

  it("findOpenRunBySession 은 그 연결·세션의 가장 오래된 미종료 런, listOpenRuns 는 미종료 전부", async () => {
    const { workspaceId, db, newRun, sessionKey } = await setup();
    const t = (s: number) => new Date(Date.UTC(2026, 8, 15, 0, 0, s));
    const done = await newRun({ createdAt: t(1), connectionId: tid("g1") });
    await updateRun(db, done.id, { status: "done" });
    // 다른 연결의 같은 세션 키(두 Gateway 의 같은 id 에이전트) — 더 먼저 만들었어도 g1 의 런이 아니다
    const elsewhere = await newRun({ createdAt: t(1), connectionId: tid("g2") });
    const head = await newRun({ createdAt: t(2), connectionId: tid("g1") });
    await updateRun(db, head.id, { status: "streaming" });
    const waiting = await newRun({ createdAt: t(3), connectionId: tid("g1") });
    const other = await newRun({
      createdAt: t(4),
      sessionKey: "agent:fin:dodok:channel:x",
      connectionId: tid("g1"),
    });

    expect((await findOpenRunBySession(db, tid("g1"), sessionKey))?.id).toBe(head.id);
    expect((await findOpenRunBySession(db, tid("g2"), sessionKey))?.id).toBe(elsewhere.id);
    expect(await findOpenRunBySession(db, tid("g1"), "agent:nobody:dodok:channel:x")).toBeUndefined();
    expect(await findOpenRunBySession(db, tid("g3"), sessionKey)).toBeUndefined();
    expect((await listOpenRuns(db, { workspaceId })).map((r) => r.id)).toEqual([
      elsewhere.id,
      head.id,
      waiting.id,
      other.id,
    ]);
  });

  it("findRunByTriggerMessage 는 트리거 메시지(와 에이전트)로 가장 최근 런을 찾는다", async () => {
    const { db, bus, newRun, channelId, userId, agentId } = await setup();
    const m = await createUserMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      authorId: userId,
      bodyMd: "@dev hi",
      clientMsgId: "c1",
    });
    const t = (s: number) => new Date(Date.UTC(2026, 8, 15, 0, 0, s));
    await newRun({ triggerMessageId: m.id, createdAt: t(1) });
    const latest = await newRun({ triggerMessageId: m.id, createdAt: t(2) });
    expect((await findRunByTriggerMessage(db, m.id))?.id).toBe(latest.id);
    expect((await findRunByTriggerMessage(db, m.id, agentId))?.id).toBe(latest.id);
    expect(await findRunByTriggerMessage(db, m.id, uuid())).toBeUndefined();
    expect(await findRunByTriggerMessage(db, uuid())).toBeUndefined();
  });

  it("countRunsToday 는 서버 로컬 자정 이후 그 채널 런 수, chainHashes 는 루트 체인의 relayHash 집합", async () => {
    const { db, newRun, channelId } = await setup();
    const now = new Date(2026, 8, 15, 12, 0, 0);
    const midnight = new Date(2026, 8, 15, 0, 0, 0);
    await newRun({ createdAt: new Date(midnight.getTime() - 1) });
    await newRun({ createdAt: midnight });
    await newRun({ createdAt: now });
    expect(await countRunsToday(db, channelId, now)).toBe(2);
    const other = await seedChannelWithAgent(db);
    expect(await countRunsToday(db, other.channelId, now)).toBe(0);

    const root = uuid();
    await newRun({ rootMessageId: root, relayHash: "a", createdAt: midnight });
    await newRun({ rootMessageId: root, relayHash: "b", createdAt: midnight });
    await newRun({ rootMessageId: root, createdAt: midnight });
    await newRun({ rootMessageId: uuid(), relayHash: "c", createdAt: midnight });
    expect(await chainHashes(db, root)).toEqual(new Set(["a", "b"]));
    expect(await chainHashes(db, uuid())).toEqual(new Set());
  });

  it("listRunMessageIds 는 그 런이 만든 메시지 id 를 seq 순으로", async () => {
    const { db, bus, newRun, channelId, agentId } = await setup();
    const run = await newRun();
    const m1 = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId,
      runId: run.id,
      externalId: "o1",
      bodyMd: "a",
    });
    await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId,
      externalId: "o2",
      bodyMd: "b",
    });
    const m3 = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId,
      runId: run.id,
      externalId: "o3",
      bodyMd: "c",
    });
    expect(await listRunMessageIds(db, run.id)).toEqual([m1.id, m3.id]);
  });
});
