/**
 * 러너가 다시 붙은 뒤의 기다림(BACKGROUND_RESYNC_MS)이 끝난 순간 러너가 또 끊긴다 — 끊김이 먼저 줄을 섰으면 살아 있는 작업을 잃은 것으로
 * 보지 않는다. 순서를 정해야 해서 서버를 띄우지 않고 서비스만 가짜 시계로 돌린다
 */
import { type BackgroundTask, dodokSessionKey } from "@dodok/shared";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterRegistry } from "../src/adapters/registry";
import { addMember } from "../src/modules/channels/service";
import { createUserMessage } from "../src/modules/messages/service";
import { BACKGROUND_RESYNC_MS, createBackgroundService } from "../src/modules/runs/background";
import { appendRunEvent, insertRun, updateRun } from "../src/modules/runs/store";
import { ServerBus } from "../src/realtime/bus";
import { holdLine, newTestDb } from "./helpers/db";
import { createRunnerAgentForTest, seedAgentSession, seedChannelWithAgent } from "./helpers/seed";

async function setup() {
  const db = await newTestDb();
  const ids = await seedChannelWithAgent(db);
  const { agent, runnerTokenId } = await createRunnerAgentForTest(db, {
    workspaceId: ids.workspaceId,
    handle: "coder",
  });
  await addMember(db, ids.channelId, { memberType: "agent", memberId: agent.id }, { warn: vi.fn() });
  await seedAgentSession(db, { conversationId: ids.conversationId, agentId: agent.id });
  const sessionKey = dodokSessionKey(agent.providerAgentId, ids.conversationId);
  const bus = new ServerBus();
  const message = await createUserMessage(db, bus, {
    conversationId: ids.conversationId,
    authorId: ids.userId,
    bodyMd: "@coder 테스트 돌려줘",
    clientMsgId: "c1",
  });
  const run = await insertRun(db, {
    channelId: ids.channelId,
    conversationId: ids.conversationId,
    agentId: agent.id,
    triggerKind: "mention",
    triggerMessageId: message.id,
    rootMessageId: message.id,
    relayDepth: 0,
    sessionKey,
    connectionId: runnerTokenId,
    createdAt: new Date(),
  });
  await updateRun(db, run.id, { status: "done", endedAt: new Date() });
  const subagentRunId = randomUUID();
  await appendRunEvent(
    db,
    run.id,
    { type: "SUBAGENT_STARTED", runId: run.id, subagentRunId, name: "Explore" },
    new Date(),
  );

  let connectedAt: string | undefined;
  let onEvent: (event: { kind: "setup" }) => void = () => {};
  const registry = {
    onEvent: (fn: typeof onEvent) => {
      onEvent = fn;
      return () => {};
    },
    forProvider: () => ({
      stopTask: async () => true,
      releaseSession: () => {},
      runnerInfo: () => (connectedAt === undefined ? null : {}),
      setupDetail: () => ({
        provider: "runner",
        runners: connectedAt === undefined ? [] : [{ tokenId: runnerTokenId, connectedAt }],
      }),
    }),
  } as unknown as AdapterRegistry;
  const appendLateSubagentEvents = vi.fn(async () => {});
  const service = createBackgroundService({
    db,
    bus,
    registry,
    orchestrator: { adoptRun: vi.fn(), signal: vi.fn(), appendLateSubagentEvents },
    gate: { check: vi.fn() },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const attach = () => {
    connectedAt = new Date().toISOString();
    onEvent({ kind: "setup" });
  };
  const detach = () => {
    connectedAt = undefined;
    service.onTasks(runnerTokenId, { disconnected: true });
    onEvent({ kind: "setup" });
  };
  const task: BackgroundTask = {
    taskId: "bash_1",
    kind: "shell",
    description: "npm test --watch",
    startedAt: new Date().toISOString(),
    originRunId: run.id,
  };
  const sendTasks = () => service.onTasks(runnerTokenId, { sessionKey, tasks: [task] });
  return { db, service, runnerTokenId, attach, detach, sendTasks, appendLateSubagentEvents };
}

describe("러너 백그라운드 작업 — 기다림이 끝난 순간 또 끊긴다", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 작업이 있는 러너가 끊겼다 다시 붙고, 기다림이 끝나기 1초 전에 줄을 붙잡는다 */
  async function heldBeforeDue() {
    const t = await setup();
    t.attach();
    await t.db.idle();
    t.sendTasks();
    await t.db.idle();
    t.detach();
    await t.db.idle();
    await vi.advanceTimersByTimeAsync(1_000);
    t.attach();
    await t.db.idle();
    await vi.advanceTimersByTimeAsync(BACKGROUND_RESYNC_MS - 1_000);
    expect(t.service.taskCount(t.runnerTokenId)).toBe(1);
    expect(t.appendLateSubagentEvents).not.toHaveBeenCalled();
    return { ...t, release: holdLine(t.db) };
  }

  it("끊김이 먼저 줄을 섰으면 작업을 지우거나 서브에이전트를 닫지 않는다", async () => {
    const t = await heldBeforeDue();
    t.detach();
    vi.advanceTimersByTime(2_000);
    await t.release();
    expect(t.service.taskCount(t.runnerTokenId)).toBe(1);
    expect(t.appendLateSubagentEvents).not.toHaveBeenCalled();

    // 다시 붙어 목록이 오지 않으면 그때 잃은 것으로 본다
    t.attach();
    await t.db.idle();
    await vi.advanceTimersByTimeAsync(BACKGROUND_RESYNC_MS + 1_000);
    expect(t.service.taskCount(t.runnerTokenId)).toBe(0);
    expect(t.appendLateSubagentEvents).toHaveBeenCalledTimes(1);
    t.service.close();
  });

  it("그사이 닫았으면(종료) 아무것도 하지 않는다", async () => {
    const t = await heldBeforeDue();
    vi.advanceTimersByTime(2_000);
    t.service.close();
    await t.release();
    expect(t.service.taskCount(t.runnerTokenId)).toBe(1);
    expect(t.appendLateSubagentEvents).not.toHaveBeenCalled();
  });
});
