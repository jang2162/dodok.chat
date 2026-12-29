import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { agentProgramSessions, agentSessions, agents, runs } from "../src/db/schema";
import { updateAgent } from "../src/modules/agents/service";
import { createAgentMessage, hydrateForClient } from "../src/modules/messages/service";
import { getRunProgram, insertRun, updateRun } from "../src/modules/runs/store";
import {
  advanceDeliveredCursor,
  ensureProviderSessionId,
  ensureSession,
  getSessionRow,
  renewSessionOnPromptChange,
  storeProgramSessionId,
  useProgramSession,
} from "../src/modules/sessions/service";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb } from "./helpers/db";
import { channelConversation, createRunnerAgentForTest, seedChannelWithAgent } from "./helpers/seed";

// 실행 프로그램 스펙 5.3 — 세션은 프로그램마다 따로이고, 실행은 그때의 프로그램과 모델을 남긴다

const AT = new Date("2026-12-29T00:00:00.000Z");
let db: Db;
let agentId: string;
let channelId: string;
let conversationId: string;
let sessionId: string;

beforeEach(async () => {
  db = await newTestDb();
  const ids = await seedChannelWithAgent(db);
  channelId = ids.channelId;
  conversationId = await channelConversation(db, channelId);
  agentId = (await createRunnerAgentForTest(db, { workspaceId: ids.workspaceId, handle: "coder" })).agent.id;
  sessionId = (await ensureSession(db, new FakeAdapter(), { conversationId, agentId })).session.id;
});

const row = async () => (await getSessionRow(db, sessionId))!;
const parked = () => db.select().from(agentProgramSessions);

describe("useProgramSession", () => {
  it("앞 버전이 만든 세션(program 이 빈 행)은 비우지 않고 이름만 적는다 — 도는 중인 대화가 이어진다", async () => {
    const id = await ensureProviderSessionId(db, sessionId);
    await advanceDeliveredCursor(db, sessionId, AT);
    await db.update(agentSessions).set({ program: null });
    expect(await useProgramSession(db, sessionId, "claude")).toBe(false);
    expect(await row()).toMatchObject({ program: "claude", providerSessionId: id, deliveredUpTo: AT });
    expect(await useProgramSession(db, sessionId, "claude")).toBe(false);
    expect(await parked()).toEqual([]);
  });

  it("다른 프로그램으로 가면 새 세션이고, 돌아오면 앞의 세션과 커서를 되찾는다", async () => {
    await useProgramSession(db, sessionId, "claude");
    const claude = await ensureProviderSessionId(db, sessionId);
    await advanceDeliveredCursor(db, sessionId, AT);

    expect(await useProgramSession(db, sessionId, "codex")).toBe(true);
    expect(await row()).toMatchObject({ program: "codex", providerSessionId: null, deliveredUpTo: null });
    expect(await storeProgramSessionId(db, sessionId, "thread_a", "codex")).toBe(true);
    const later = new Date(AT.getTime() + 60_000);
    await advanceDeliveredCursor(db, sessionId, later);

    expect(await useProgramSession(db, sessionId, "claude")).toBe(true);
    expect(await row()).toMatchObject({ program: "claude", providerSessionId: claude, deliveredUpTo: AT });
    expect((await parked()).map((p) => [p.program, p.providerSessionId])).toEqual([["codex", "thread_a"]]);

    await useProgramSession(db, sessionId, "codex");
    expect(await row()).toMatchObject({ providerSessionId: "thread_a", deliveredUpTo: later });
    expect((await parked()).map((p) => p.program)).toEqual(["claude"]);
  });

  it("쉬는 동안 지시가 바뀌었으면 돌아왔을 때 새로 연다 — 처음 가는 프로그램은 지금 리비전으로 시작한다", async () => {
    await useProgramSession(db, sessionId, "claude");
    const old = await ensureProviderSessionId(db, sessionId);
    await useProgramSession(db, sessionId, "codex");
    await updateAgent(db, agentId, { basePrompt: "바뀐 지시" });
    await useProgramSession(db, sessionId, "opencode");
    expect(await renewSessionOnPromptChange(db, sessionId)).toBe(false);
    await useProgramSession(db, sessionId, "claude");
    expect(await renewSessionOnPromptChange(db, sessionId)).toBe(true);
    expect(await ensureProviderSessionId(db, sessionId)).not.toBe(old);
  });

  it("앞 프로그램의 늦은 run.session 은 버린다", async () => {
    await useProgramSession(db, sessionId, "codex");
    await useProgramSession(db, sessionId, "opencode");
    expect(await storeProgramSessionId(db, sessionId, "thread_late", "codex")).toBe(false);
    expect((await row()).providerSessionId).toBeNull();
    expect(await storeProgramSessionId(db, sessionId, "ses_1", "opencode")).toBe(true);
  });

  it("세션이 지워지면 쉬던 것도 지워진다", async () => {
    await useProgramSession(db, sessionId, "claude");
    await ensureProviderSessionId(db, sessionId);
    await useProgramSession(db, sessionId, "codex");
    expect(await parked()).toHaveLength(1);
    await db.delete(agentSessions).where(eq(agentSessions.id, sessionId));
    expect(await parked()).toEqual([]);
  });
});

describe("실행이 남기는 것과 답 옆의 이름", () => {
  const run = (over: object = {}) =>
    insertRun(db, {
      channelId,
      conversationId,
      agentId,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: "k",
      createdAt: AT,
      ...over,
    });
  const answer = async (runId: string) => {
    const message = await createAgentMessage(db, new ServerBus(), {
      conversationId,
      agentId,
      bodyMd: "답",
      externalId: `run:${runId}`,
      runId,
    });
    return async () => (await hydrateForClient(db, [message]))[0]?.answeredBy;
  };

  it("에이전트의 프로그램을 바꿔도 지난 답의 이름은 그대로다", async () => {
    const { id } = await run();
    expect(await getRunProgram(db, id)).toBe("claude");
    const shown = await answer(id);
    expect(await shown()).toEqual({ program: "claude" });
    await updateRun(db, id, { program: "claude", model: null, modelLabel: "Opus 5.6" });
    await db.update(agents).set({ program: "codex" }).where(eq(agents.id, agentId));
    expect(await shown()).toEqual({ program: "claude", model: "Opus 5.6" });
  });

  it("앞 버전이 만든 실행은 에이전트의 프로그램만 보인다", async () => {
    const { id } = await run();
    await db.update(runs).set({ program: null });
    expect(await (await answer(id))()).toEqual({ program: "claude" });
  });

  it("추가 응답은 원래 실행의 것을 물려받는다 — 같은 프로세스가 답한다", async () => {
    const { id } = await run();
    await updateRun(db, id, { modelLabel: "Opus 5.6", permissionMode: "plan" });
    await db.update(agents).set({ program: "codex" }).where(eq(agents.id, agentId));
    const next = await run({ triggerKind: "background", backgroundOriginRunId: id });
    const [saved] = await db.select().from(runs).where(eq(runs.id, next.id));
    expect(saved).toMatchObject({ program: "claude", modelLabel: "Opus 5.6", permissionMode: "plan" });
  });
});
