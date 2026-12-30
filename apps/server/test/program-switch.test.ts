import {
  type Channel,
  type ChannelWork,
  type ConversationAgentSettings,
  type RunnerProgramStatus,
  type RunnerRunStart,
} from "@dodok/shared";
import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentProgramSessions,
  agents,
  agentSessions,
  channels,
  conversationAgentSettings,
  conversations,
  messages,
  opsEvents,
  runs,
} from "../src/db/schema";
import { createUserMessage } from "../src/modules/messages/service";
import { runnerAgentDefinition } from "../src/modules/runners/definition";
import { issueRunnerToken } from "../src/modules/runners/tokens";
import {
  FAKE_CLAUDE_PROGRAM,
  FAKE_CODEX_PROGRAM,
  type FakeRunner,
  type FakeRunnerRun,
  fakeRunnerHello,
  startFakeRunner,
} from "./fakes/fake-runner";
import { userWithRole } from "./helpers/app";
import { openTransactions } from "./helpers/pg";
import { bootLiveApp, type LiveApp } from "./helpers/live-app";
import { openChannelWire, rest, sendMessage, subscribe, type WireLog } from "./helpers/scenario-steps";
import { createRunnerAgentForTest, seedConversation } from "./helpers/seed";
import { DEPLOY } from "./helpers/surfaces";
import { connectWire, type WireClient } from "./helpers/wire";

// 대화 중 프로그램 바꾸기(실행 프로그램 스펙 5장) — 실제 서버와 실제 러너 어댑터, 가짜 러너. 모델은 부르지 않는다

vi.setConfig({ testTimeout: 30_000, hookTimeout: 20_000 });

const CLAUDE = { ...FAKE_CLAUDE_PROGRAM, models: [{ value: "opus", displayName: "Opus 5.6", efforts: [] }] };
const CODEX = {
  ...FAKE_CODEX_PROGRAM,
  models: [{ value: "gpt-6-luna", displayName: "GPT-6-Luna", efforts: [] }],
};
const CAPABILITIES = fakeRunnerHello().capabilities.concat(
  "backgroundTasks",
  "commands",
  "modelsRefresh",
  "remoteUpdate",
);
const LATEST = "0.99.0";
const texts = (s: RunnerRunStart) => s.deliver.context.recentMessages.map((m) => m.text);

let live: LiveApp;
let runner: FakeRunner;
let token: string;
let runnerId: string;
let agentId: string;
let providerAgentId: string;
let channelId: string;
let conversationId: string;
let log: WireLog;
let codexThreads: number;
let sockets: WireClient[];
let runners: FakeRunner[];

/** 프로그램마다 다른 말로 답한다. Codex 는 세션 번호를 스스로 짓는다 */
const answer = (run: FakeRunnerRun) => {
  const { program } = run.start.agent;
  if (program === "codex" && run.start.providerSessionId === undefined)
    run.session(`thread-${++codexThreads}`);
  run.text("…");
  run.final(`${program} 답: ${run.start.deliver.message.text}`);
};
const connect = async (programs: RunnerProgramStatus[]) => {
  runner = await startFakeRunner({
    url: live.app.url,
    token,
    script: answer,
    hello: { programs, capabilities: CAPABILITIES },
  });
  runners.push(runner);
};

beforeEach(async () => {
  [sockets, runners, codexThreads] = [[], [], 0];
  live = await bootLiveApp({
    deps: { latestRunner: { get: async () => LATEST, peek: () => ({ value: LATEST, fresh: true }) } },
  });
  const issued = await issueRunnerToken(live.app.db, live.app.workspaceId, "맥", null);
  [token, runnerId] = [issued.token, issued.record.id];
  await connect([CLAUDE, CODEX]);
  const made = await createRunnerAgentForTest(live.app.db, {
    workspaceId: live.app.workspaceId,
    handle: "coder",
    runnerTokenId: runnerId,
  });
  agentId = made.agent.id;
  providerAgentId = made.agent.providerAgentId;
  channelId = (await rest<{ channel: Channel }>(live, "POST", "/channels", { name: "앱" })).body.channel.id;
  await rest(live, "POST", `/channels/${channelId}/members`, { memberType: "agent", memberId: agentId });
  conversationId = await seedConversation(live.app.db, channelId);
  log = await openChannelWire(live, channelId, sockets);
});
afterEach(async () => {
  for (const r of runners) r.close();
  for (const s of sockets) s.close();
  await live.close();
});

const settingsUrl = (conversation = conversationId) =>
  `/conversations/${conversation}/agent-settings/${agentId}`;
const choose = async (body: object, conversation = conversationId) => {
  const res = await rest<ConversationAgentSettings>(live, "PATCH", settingsUrl(conversation), body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const refused = async (body: object) => {
  const res = await rest<{ code: string; message: string }>(live, "PATCH", settingsUrl(), body);
  expect(res.status).toBeGreaterThanOrEqual(400);
  return res.body.message;
};
/** 멘션을 보내고 그 실행이 끝날 때까지 — 러너가 받은 run.start 를 돌려준다 */
async function ask(text: string, opts: { conversationId?: string; threadRootId?: string } = {}) {
  const at = runner.runStarts.length;
  const sent = await sendMessage(log.socket, channelId, `<@a:${agentId}> ${text}`, {
    ...(opts.threadRootId === undefined ? { conversationId } : {}),
    ...opts,
  });
  const run = await log.until(
    async () => log.states.find((s) => s.triggerMessageId === sent.id),
    `실행 ${text}`,
  );
  await log.terminal(run.id);
  // 답이 저장된 뒤에 다음 글을 보낸다
  await vi.waitFor(async () => {
    const rows = await db().section(async () =>
      db().select({ id: messages.id }).from(messages).where(eq(messages.runId, run.id)),
    );
    expect(rows.length).toBeGreaterThan(0);
  });
  return { start: runner.runStarts[at]!, runId: run.id, message: sent };
}
const db = () => live.app.db;
const query = <T>(work: () => Promise<T>) => db().section(work);
const session = async (threadRootId: string | null = null) =>
  (
    await query(async () =>
      db().select().from(agentSessions).where(eq(agentSessions.conversationId, conversationId)),
    )
  ).find((s) => s.threadRootId === threadRootId)!;
const notices = async () =>
  (
    await query(async () =>
      db()
        .select({ body: messages.bodyMd })
        .from(messages)
        .where(
          and(eq(messages.conversationId, conversationId), sql`${messages.systemMeta} ->> 'kind' = 'info'`),
        ),
    )
  ).map((m) => m.body);

describe("바꾼 뒤의 실행", () => {
  it("새 프로그램은 앞의 대화를 받고 새 세션으로 시작한다. 넘긴 것임을 알고, 채널에 한 줄이 한 번 남는다", async () => {
    const first = await ask("하나");
    expect(first.start.agent).toMatchObject({ program: "claude", model: null });
    const claudeId = first.start.providerSessionId;
    expect(first.start.turnFacts).not.toContain("프로그램 전환");

    const saved = await choose({ program: "codex", model: "gpt-6-luna" });
    expect(saved).toMatchObject({ program: "codex", model: "gpt-6-luna", ceiling: "default" });
    const second = await ask("둘");
    expect(second.start.agent).toMatchObject({ program: "codex", model: "gpt-6-luna" });
    expect(second.start.providerSessionId).toBeUndefined();
    expect(second.start.channelRulesAppend).toContain("This Codex session");
    expect(texts(second.start)).toEqual(["@coder 하나", "claude 답: @coder 하나"]);
    expect(second.start.deliver.context.deliveredUpTo).toBeUndefined();
    expect(second.start.turnFacts).toContain("일부는 Claude Code가 했습니다");
    expect(second.start.turnFacts).toContain("지금의 지시가 아닙니다");
    // 앞 프로그램이 붙들던 것은 새 실행보다 먼저 놓는다
    expect(runner.releases).toEqual([{ sessionKey: second.start.deliver.sessionKey }]);
    expect(await notices()).toEqual([
      "@coder: Codex가 이어받았습니다. 최근 대화 2개를 넘겼고, 읽은 파일과 도구 결과는 넘기지 않았습니다.",
    ]);

    const third = await ask("셋");
    expect(third.start.providerSessionId).toBe("thread-1");
    expect(third.start.deliver.context.deliveredUpTo).toBeDefined();
    expect(third.start.turnFacts).not.toContain("프로그램 전환");
    expect(await notices()).toHaveLength(1);
    expect(runner.releases).toHaveLength(1);

    // 돌아오면 앞의 세션이 이어지고, 그 사이의 글만 받는다. Codex 가 한 답도 그 안에 있다
    await choose({ program: "claude" });
    const back = await ask("넷");
    expect(back.start.agent).toMatchObject({ program: "claude", model: null });
    expect(back.start.providerSessionId).toBe(claudeId);
    expect(texts(back.start)).toEqual([
      "@coder 둘",
      "codex 답: @coder 둘",
      "@coder 셋",
      "codex 답: @coder 셋",
    ]);
    // 커서를 함께 주면 러너가 자기 이름의 답을 빼 버린다
    expect(back.start.deliver.context.deliveredUpTo).toBeUndefined();
    expect(back.start.turnFacts).toContain("일부는 Codex가 했습니다");
    expect(await notices()).toHaveLength(2);
    // Codex 의 세션은 남아 있다
    await choose({ program: "codex" });
    expect((await ask("다섯")).start.providerSessionId).toBe("thread-1");
  });

  it("다른 세션과 스레드의 글, 안내, 지운 글의 본문은 넘어가지 않는다", async () => {
    const { message } = await ask("비밀번호는 hunter2");
    await ask("보이는 글");
    const other = await query(async () => seedConversation(db(), channelId));
    await sendMessage(log.socket, channelId, "다른 세션의 글", { conversationId: other });
    await sendMessage(log.socket, channelId, "스레드의 글", { threadRootId: message.id });
    const gone = await rest(live, "PATCH", `/messages/${message.id}`, {});
    expect(gone.status).toBeGreaterThanOrEqual(400);
    await query(async () =>
      db().update(messages).set({ deletedAt: new Date(), bodyMd: "" }).where(eq(messages.id, message.id)),
    );
    await choose({ program: "codex" });
    const { start } = await ask("이어서");
    expect(texts(start)).toEqual([
      "(삭제된 메시지)",
      "claude 답: @coder 비밀번호는 hunter2",
      "@coder 보이는 글",
      "claude 답: @coder 보이는 글",
    ]);
    expect(JSON.stringify(start)).not.toMatch(/다른 세션의 글|스레드의 글/);
    // 다른 세션은 그대로 Claude Code 다
    expect((await ask("거기", { conversationId: other })).start.agent.program).toBe("claude");
  });

  it("스레드는 세션을 따로 갖고, 넘기는 글도 그 스레드의 것이다", async () => {
    const { message } = await ask("뿌리");
    await ask("스레드 하나", { threadRootId: message.id });
    await choose({ program: "codex" });
    const { start } = await ask("스레드 둘", { threadRootId: message.id });
    expect(start.agent.program).toBe("codex");
    expect(start.deliver.context.thread?.recentMessages.map((m) => m.text)).toEqual([
      "@coder 스레드 하나",
      "claude 답: @coder 스레드 하나",
    ]);
    expect(start.turnFacts).toContain("Claude Code가 했습니다");
    expect((await session()).program).toBe("claude");
    expect((await session(message.id)).program).toBe("codex");
  });

  it("스무 개를 넘으면 최근 스무 개만 넘기고, 더 있다고 알린다", async () => {
    await ask("처음");
    await query(async () => {
      for (let i = 0; i < 19; i++)
        await createUserMessage(db(), live.app.bus, {
          conversationId,
          authorId: live.app.ownerUserId,
          bodyMd: `글 ${i}`,
          clientMsgId: randomUUID(),
        });
    });
    await choose({ program: "codex" });
    // 첫 답은 스무 개 안에 있다
    const { start } = await ask("넘겨");
    expect(texts(start)).toHaveLength(20);
    expect(texts(start)[0]).toBe("claude 답: @coder 처음");
    expect(start.turnFacts).toContain("read_messages");
  });
});

it("프로그램을 적지 않는 앞 버전으로 되돌렸던 동안의 답도 다시 올린 뒤에 넘어간다", async () => {
  await ask("하나");
  await choose({ program: "codex" });
  await ask("둘");
  // 0.10.0 은 이 세션을 에이전트의 프로그램으로 돌리면서 같은 행의 커서를 올리고, 실행에 프로그램을 적지 않는다
  const { runId } = await ask("되돌린 동안");
  await query(async () => db().update(runs).set({ program: null }).where(eq(runs.id, runId)));
  const { start } = await ask("다시 올린 뒤");
  expect(start.agent.program).toBe("codex");
  expect(texts(start)).toHaveLength(6);
  expect(start.deliver.context.deliveredUpTo).toBeUndefined();
  expect(start.turnFacts).toContain("Claude Code가 했습니다");
  expect((await ask("그다음")).start.turnFacts).not.toContain("프로그램 전환");
});

describe("실행하는 동안과 함께 바꿀 때", () => {
  it("도는 실행은 그대로 끝나고 기다리던 것부터 바뀐다. 앞 실행이 늦게 알린 세션 번호는 새 프로그램에 붙지 않는다", async () => {
    const claudeId = (await ask("준비")).start.providerSessionId;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    runner.script = async (run) => {
      if (run.start.agent.program === "claude") await held;
      answer(run);
    };
    const at = runner.runStarts.length;
    const running = await sendMessage(log.socket, channelId, `<@a:${agentId}> 도는 중`, { conversationId });
    await vi.waitFor(() => expect(runner.runStarts).toHaveLength(at + 1));
    const waiting = await sendMessage(log.socket, channelId, `<@a:${agentId}> 기다림`, { conversationId });
    await choose({ program: "codex" });
    await choose({ program: "claude" });
    await choose({ program: "codex" });
    // 도는 실행의 세션은 건드리지 않는다
    expect(await session()).toMatchObject({ program: "claude", providerSessionId: claudeId });
    release();
    await vi.waitFor(() => expect(runner.runStarts).toHaveLength(at + 2));
    const [a, b] = runner.runStarts.slice(at);
    expect([a!.agent.program, a!.providerSessionId]).toEqual(["claude", claudeId]);
    expect([b!.agent.program, b!.providerSessionId]).toEqual(["codex", undefined]);
    await log.terminal(b!.deliver.runId);
    const rows = await query(async () =>
      db().select({ trigger: runs.triggerMessageId, program: runs.program }).from(runs),
    );
    expect(rows.find((r) => r.trigger === running.id)?.program).toBe("claude");
    expect(rows.find((r) => r.trigger === waiting.id)?.program).toBe("codex");
    expect(await session()).toMatchObject({ program: "codex", providerSessionId: "thread-1" });
    const [rest_] = await query(async () => db().select().from(agentProgramSessions));
    expect(rest_).toMatchObject({ program: "claude", providerSessionId: claudeId });
  });

  it("보내기로 정한 뒤 바뀌어도 그 실행은 정한 프로그램과 그 모델로 돈다", async () => {
    await choose({ model: "opus" });
    await choose({ program: "codex", model: "gpt-6-luna" });
    const at = (program?: "claude" | "codex") =>
      query(async () =>
        runnerAgentDefinition(db(), live.app.workspaceId, providerAgentId, runnerId, conversationId, program),
      );
    expect((await at("claude"))?.agent).toMatchObject({ program: "claude", model: "opus" });
    expect((await at())?.agent).toMatchObject({ program: "codex", model: "gpt-6-luna" });
  });

  it("둘이 함께 바꾸면 하나가 남고, 모델은 저마다의 프로그램에 남는다", async () => {
    const [a, b] = await Promise.all([
      rest<ConversationAgentSettings>(live, "PATCH", settingsUrl(), {
        program: "codex",
        model: "gpt-6-luna",
      }),
      rest<ConversationAgentSettings>(live, "PATCH", settingsUrl(), { program: "claude", model: "opus" }),
      rest(live, "PATCH", settingsUrl(), { permissionMode: "plan" }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const now = (
      await rest<{ settings: ConversationAgentSettings[] }>(
        live,
        "GET",
        `/conversations/${conversationId}/agent-settings`,
      )
    ).body.settings[0]!;
    expect(now.programs?.map((p) => [p.program, p.model])).toEqual([
      ["claude", "opus"],
      ["codex", "gpt-6-luna"],
    ]);
    expect(now).toMatchObject({
      permissionMode: "plan",
      model: now.program === "codex" ? "gpt-6-luna" : "opus",
    });
  });

  it("옮겨 간 뒤에 온 앞 프로그램의 추가 응답은 받지 않는다", async () => {
    const { start } = await ask("작업");
    const req = { originRunId: start.deliver.runId, sessionKey: start.deliver.sessionKey, taskIds: ["t1"] };
    await choose({ program: "codex" });
    await ask("다음");
    expect((await runner.followup(req)).result).toEqual({ ok: false, reason: "unknown" });
  });
});

describe("업데이트, 카드, 목록의 표시와 함께", () => {
  it("업데이트하는 동안 붙들린 실행은 그사이 바꾼 프로그램으로 나간다. 앞 프로그램으로는 한 번도 나가지 않는다", async () => {
    const claudeId = (await ask("하나")).start.providerSessionId;
    const at = runner.runStarts.length;
    const update = await rest(live, "POST", "/orgs/default/updates", {
      items: [{ kind: "runner", id: runnerId }],
    });
    expect([update.status, runner.updateRequests]).toEqual([202, [{ version: LATEST }]]);
    const sent = await sendMessage(log.socket, channelId, `<@a:${agentId}> 기다림`, { conversationId });
    const held = await log.until(
      async () => log.states.find((s) => s.triggerMessageId === sent.id),
      "붙들린 실행",
    );
    await choose({ program: "codex", model: "gpt-6-luna" });
    const before = runner;
    before.close();
    runner = await startFakeRunner({
      url: live.app.url,
      token,
      script: answer,
      hello: { runnerVersion: LATEST, programs: [CLAUDE, CODEX], capabilities: CAPABILITIES },
    });
    runners.push(runner);
    await log.terminal(held.id);
    expect(before.runStarts).toHaveLength(at);
    expect(runner.runStarts).toHaveLength(1);
    const [start] = runner.runStarts;
    expect(start!.agent).toMatchObject({ program: "codex", model: "gpt-6-luna" });
    expect(start!.providerSessionId).toBeUndefined();
    expect(texts(start!)).toEqual(["@coder 하나", "claude 답: @coder 하나"]);
    expect(log.states.findLast((s) => s.id === held.id)).toMatchObject({ status: "done", program: "codex" });
    await choose({ program: "claude" });
    expect((await ask("돌아옴")).start.providerSessionId).toBe(claudeId);
  });

  it("앞 프로그램이 보낸 카드의 버튼은 지금 프로그램이 받고, 그 카드를 고칠 수 있다", async () => {
    let card = { messageId: "", surfaceId: "" };
    runner.script = async (run) => {
      const made = await run.post({
        text: "배포를 시작했습니다",
        surface: { format: "express", code: DEPLOY, ttlMs: 60_000, reusable: false },
      });
      if (made.ok) card = { messageId: made.messageId, surfaceId: made.surfaceId ?? "" };
      run.final("카드를 보냈습니다");
    };
    await ask("배포해 줘");
    expect(card.surfaceId).not.toBe("");
    runner.script = answer;
    await ask("카드 뒤의 글");
    await choose({ program: "codex" });
    const edits: unknown[] = [];
    runner.script = async (run) => {
      run.session("thread-card");
      edits.push(await run.surface(card.surfaceId, "$/done = 8"));
      run.final("멈췄습니다");
    };
    const at = runner.runStarts.length;
    const pressed = await log.socket.emitWithAck("surface.action", {
      ...card,
      sourceComponentId: "stop",
      componentsRevision: 1,
      inputs: {},
      seenContext: { total: 8 },
      seenTexts: ["중지", "배포 중지"],
    });
    expect(pressed).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(runner.runStarts).toHaveLength(at + 1));
    const start = runner.runStarts[at]!;
    await log.terminal(start.deliver.runId);
    expect(start.agent.program).toBe("codex");
    expect(start.providerSessionId).toBeUndefined();
    const [head, json] = start.deliver.message.text.split("\n");
    expect(head).toContain("[dodok a2ui action] user=@owner");
    expect(JSON.parse(json ?? "")).toMatchObject({
      action: { name: "stop_deploy", surfaceId: card.surfaceId },
    });
    expect(texts(start).join("\n")).toContain("배포를 시작했습니다");
    expect(start.turnFacts).toContain("일부는 Claude Code가 했습니다");
    expect(edits).toEqual([{ ok: true, surfaceId: card.surfaceId, revision: 2 }]);
    // 누른 카드까지의 글만 받는다. 그 뒤의 글은 잃지 않고 다음 실행에 간다
    expect(texts(start).join()).not.toContain("카드 뒤의 글");
    runner.script = answer;
    const { start: next } = await ask("이어서");
    expect(next.providerSessionId).toBe("thread-card");
    expect(texts(next)).toEqual(
      expect.arrayContaining(["@coder 카드 뒤의 글", "claude 답: @coder 카드 뒤의 글"]),
    );
    expect(next.turnFacts).toContain("일부는 Claude Code가 했습니다");
  });

  it("「답 필요」와 「작업 중」은 바꿔도 남은 실행을 따라가고, 새 프로그램의 실행까지 끝나면 꺼진다", async () => {
    const works: ChannelWork[] = [];
    log.socket.on("channel.work", (w) => works.push(w));
    const now = () => {
      const w = works.at(-1);
      return w && { working: w.agentIds.length > 0, needsReply: w.needsReply };
    };
    let finish = () => {};
    const codexHeld = new Promise<void>((r) => (finish = r));
    runner.script = async (run) => {
      if (run.start.agent.program === "claude") await run.approval({ toolName: "Bash", summary: "ls" });
      else await codexHeld;
      answer(run);
    };
    const at = runner.runStarts.length;
    await sendMessage(log.socket, channelId, `<@a:${agentId}> 도는 중`, { conversationId });
    await vi.waitFor(() => expect(now()).toEqual({ working: true, needsReply: true }));
    await sendMessage(log.socket, channelId, `<@a:${agentId}> 기다림`, { conversationId });
    await choose({ program: "codex" });
    // 바꾼 것만으로는 앞 프로그램이 물은 것이 사라지지 않는다
    expect(now()).toEqual({ working: true, needsReply: true });
    const [approval] = log.approvals;
    expect(
      await log.socket.emitWithAck("approval.resolve", { approvalId: approval!.id, decision: "allow-once" }),
    ).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(runner.runStarts).toHaveLength(at + 2));
    expect(runner.runStarts[at + 1]!.agent.program).toBe("codex");
    await vi.waitFor(() => expect(now()).toEqual({ working: true, needsReply: false }));
    finish();
    await vi.waitFor(() => expect(now()).toEqual({ working: false, needsReply: false }));
  });
});

describe("바꿀 수 있는 사람과 프로그램", () => {
  it("한 사람이 프로그램을, 다른 사람이 추론 강도를 함께 바꿔도 서로 지우지 않는다", async () => {
    await choose({ model: "opus", effort: "high" });
    for (const order of [0, 1]) {
      const patches = [{ program: "codex", model: "gpt-6-luna" }, { effort: "low" }];
      if (order === 1) patches.reverse();
      await Promise.all(patches.map(async (p) => choose(p)));
      const [row] = (
        await rest<{ settings: ConversationAgentSettings[] }>(
          live,
          "GET",
          `/conversations/${conversationId}/agent-settings`,
        )
      ).body.settings;
      const of = (program: string) => row!.programs!.find((p) => p.program === program)!;
      expect(row).toMatchObject({ program: "codex", model: "gpt-6-luna" });
      expect(of("claude").model).toBe("opus");
      // 어느 쪽이 먼저 닿았든 추론 강도는 한 프로그램에만 저장된다
      expect([of("claude").effort, of("codex").effort]).toContain("low");
      await choose({ program: "claude", model: "opus", effort: "high" });
      await choose({ program: "codex", effort: null });
      await choose({ program: "claude" });
    }
  });

  it("다음 실행이 넘겨받는지 화면이 알게 마지막 실행의 프로그램을 싣는다. 실행의 상태에도 그 프로그램이 있다", async () => {
    expect((await choose({ model: null })).lastProgram).toBeUndefined();
    const { runId } = await ask("하나");
    expect(await choose({ program: "codex" })).toMatchObject({ program: "codex", lastProgram: "claude" });
    expect(log.states.filter((s) => s.id === runId).at(-1)).toMatchObject({ program: "claude" });
    await ask("둘");
    expect((await choose({ program: "claude" })).lastProgram).toBe("codex");
  });

  it("모델 목록을 새로고침하면 다시 붙지 않아도 바뀐다. 러너마다 분당 여섯 번이고, 모르는 러너는 업데이트하라고 한다", async () => {
    const refresh = (at = `/orgs/default/agents/${agentId}/models/refresh`) =>
      rest<{ code: string; message: string }>(live, "POST", at);
    const models = async () => (await choose({ model: null })).programs?.find((p) => p.program === "codex");
    runner.onModelsRefresh = () => [
      CLAUDE,
      { ...CODEX, available: false, issue: "outdated", reason: "0.180.0 이상이 필요합니다" },
    ];
    expect((await refresh()).status).toBe(200);
    expect(await models()).toMatchObject({ available: false, issue: "outdated" });
    runner.onModelsRefresh = () => [
      CLAUDE,
      { ...CODEX, models: [{ value: "gpt-7", displayName: "GPT-7", efforts: [] }] },
    ];
    expect((await refresh(`/orgs/default/runners/${runnerId}/models/refresh`)).status).toBe(200);
    expect((await models())?.models.map((m) => m.value)).toEqual(["gpt-7"]);
    // 두 주소가 한 상한을 나눠 쓴다
    for (let i = 0; i < 4; i++) expect((await refresh()).status).toBe(200);
    expect(await refresh()).toMatchObject({ status: 429, body: { code: "rate_limited" } });

    // 상한의 기록은 기다리지 않는다 — 처리기의 트랜잭션에 섞이면 기록이 사라지고 DB 연결 하나가 열린 채 남는다
    await vi.waitFor(async () => {
      const kept = await query(async () => db().select().from(opsEvents));
      expect(kept.filter((e) => e.kind === "ratelimit")).toHaveLength(1);
    });
    const { rows } = await query(async () => db().execute(sql`select current_database() as name`));
    expect(await openTransactions(String(rows[0]!.name))).toBe(0);

    runner.close();
    await vi.waitFor(async () => expect((await refresh()).status).toBe(503));
    const old = await startFakeRunner({ url: live.app.url, token, hello: { programs: [CLAUDE] } });
    runners.push(old);
    expect(await refresh()).toMatchObject({ status: 409, body: { code: "conflict" } });
  });

  it("만들 때 고른 모델과 추론 강도가 새 세션 시작값이 된다", async () => {
    const project = await query(
      async () => (await db().select().from(agents).where(eq(agents.id, agentId)))[0]!,
    );
    const made = await rest<{ agent: { sessionDefaults: object; program: string } }>(
      live,
      "POST",
      "/agents",
      {
        provider: "runner",
        runnerProjectId: project.runnerProjectId,
        program: "codex",
        handle: "lens",
        name: "lens",
        sessionDefaults: { model: "gpt-6-luna", effort: "high" },
      },
    );
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.agent).toMatchObject({
      program: "codex",
      sessionDefaults: { model: "gpt-6-luna", effort: "high", permissionMode: null },
    });
  });

  it("모델을 바꿀 수 있는 사람이면 바꾼다. 그 대화를 못 읽으면 404", async () => {
    const mia = await userWithRole(live.app, "mia", "member");
    const as = (method: "PATCH", url: string, payload: object, bearer?: string) =>
      live.app.fastify.inject({
        method,
        url: `/api/v1${url}`,
        payload,
        headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
      });
    expect((await as("PATCH", settingsUrl(), { program: "codex" }, mia.token)).statusCode).toBe(200);
    expect((await as("PATCH", settingsUrl(), { program: "claude" })).statusCode).toBe(401);
    expect((await as("PATCH", settingsUrl(randomUUID()), { program: "claude" }, mia.token)).statusCode).toBe(
      404,
    );
    // 에이전트의 프로그램은 연결의 소유자와 관리자만
    expect((await as("PATCH", `/agents/${agentId}`, { program: "codex" }, mia.token)).statusCode).toBe(403);
  });

  it("권한이 그 프로그램의 최대 권한보다 높으면 거절한다 — 함께 낮추면 된다", async () => {
    await choose({ permissionMode: "acceptEdits" });
    expect(await refused({ program: "codex" })).toContain("최대 권한은 default입니다");
    expect(await choose({ program: "codex", permissionMode: "default" })).toMatchObject({
      program: "codex",
      permissionMode: "default",
    });
  });

  it("작업 디렉터리 밖을 허용한 에이전트, MCP 서버를 쓰는 봇은 그것이 되는 프로그램으로만", async () => {
    await query(async () => db().update(agents).set({ allowOutsideWorkdir: true }));
    expect(await refused({ program: "codex" })).toContain("작업 디렉터리 밖");
    await query(async () =>
      db()
        .update(agents)
        .set({
          allowOutsideWorkdir: false,
          runnerBot: {
            purpose: "",
            watches: "",
            does: "",
            reports: "",
            mcpServers: { docs: { type: "http", url: "https://example.com/mcp" } },
          } as never,
        }),
    );
    expect(await refused({ program: "codex" })).toContain("MCP 서버를 쓰는 봇");
  });

  it("새 세션의 첫 글로 고른 프로그램도 같은 검사를 지난다 — 거절되면 세션도 글도 생기지 않고, 상한을 열면 그 글이 그대로 간다", async () => {
    await query(async () => db().update(agents).set({ allowOutsideWorkdir: true }));
    const counts = () =>
      query(async () => [
        (await db().select().from(conversations).where(eq(conversations.channelId, channelId))).length,
        (await db().select().from(messages).where(eq(messages.channelId, channelId))).length,
      ]);
    const before = await counts();
    const first = () =>
      log.socket.emitWithAck("message.send", {
        channelId,
        clientMsgId: "first-1",
        bodyMd: `<@a:${agentId}> 새 세션`,
        newConversation: {},
        agentSettings: [{ agentId, program: "codex" }],
      });
    expect(await first()).toMatchObject({
      ok: false,
      error: { code: "VALIDATION", details: { field: "outsideWorkdir" } },
    });
    expect(await counts()).toEqual(before);
    runner.close();
    await connect([CLAUDE, { ...CODEX, ceiling: { ...CODEX.ceiling, allowOutsideWorkdir: true } }]);
    await vi.waitFor(async () => expect(await first()).toMatchObject({ ok: true }));
    await vi.waitFor(() =>
      expect(runner.runStarts.at(-1)?.agent).toMatchObject({ program: "codex", allowOutsideWorkdir: true }),
    );
  });

  it("없거나 꺼진 프로그램은 까닭과 함께 거절하고, 러너가 끊겼으면 확인하지 못했다고 한다", async () => {
    runner.close();
    await vi.waitFor(async () => expect(await refused({ program: "codex" })).toContain("연결되어 있지 않아"));
    await connect([CLAUDE, { ...CODEX, available: false, reason: "설치되어 있지 않습니다" }]);
    expect(await refused({ program: "codex" })).toBe(
      "이 러너에서 Codex를 쓸 수 없습니다: 설치되어 있지 않습니다",
    );
    expect(await refused({ program: "opencode" })).toBe("이 러너에서 OpenCode를 쓸 수 없습니다");
  });

  it("바꾼 뒤 프로그램이 사라져도 다른 프로그램으로 말없이 돌지 않는다. 돌아오는 것은 늘 된다", async () => {
    await ask("하나");
    await choose({ program: "codex" });
    runner.close();
    await connect([CLAUDE]);
    const { start } = await ask("둘");
    expect(start.agent.program).toBe("codex");
    runner.close();
    await vi.waitFor(async () => expect((await choose({ program: "claude" })).program).toBe("claude"));
  });

  it("슬래시 명령은 Claude Code 에서만 — 다른 프로그램에는 글로 보내지 않고 까닭을 알린다", async () => {
    const commands = async () =>
      (
        await rest<{ agents: { supported: boolean }[] }>(
          live,
          "GET",
          `/conversations/${conversationId}/agent-commands`,
        )
      ).body.agents[0]?.supported;
    expect(await commands()).toBe(true);
    await choose({ program: "codex" });
    expect(await commands()).toBe(false);
    const at = runner.runStarts.length;
    await sendMessage(log.socket, channelId, `<@a:${agentId}> /compact`, { conversationId });
    await vi.waitFor(async () => {
      const cards = await query(async () =>
        db()
          .select({ body: messages.bodyMd })
          .from(messages)
          .where(sql`${messages.systemMeta} ->> 'kind' = 'run_error'`),
      );
      expect(cards.map((c) => c.body).join()).toContain("Codex에서는 슬래시 명령을 쓸 수 없어");
    });
    expect(runner.runStarts).toHaveLength(at);
  });
});

describe("에이전트의 프로그램 바꾸기", () => {
  it("지금 있는 세션은 옛 프로그램에 남고, 그 뒤에 여는 세션부터 바뀐다", async () => {
    const claudeId = (await ask("하나")).start.providerSessionId;
    await query(async () => db().update(agents).set({ sessionDefaultModel: "opus" }));
    const picked = await query(async () => seedConversation(db(), channelId));
    await choose({ model: "sonnet", effort: "low" }, picked);
    const moved = await query(async () => seedConversation(db(), channelId));
    await choose({ program: "codex", model: "gpt-6-luna" }, moved);

    const res = await rest<{ agent: { program: string } }>(live, "PATCH", `/agents/${agentId}`, {
      program: "codex",
    });
    expect([res.status, res.body.agent.program]).toEqual([200, "codex"]);

    // 설정을 고른 적 없이 실행만 한 세션도 이어진다
    const again = await ask("둘");
    expect(again.start.agent).toMatchObject({ program: "claude", model: "opus" });
    expect(again.start.providerSessionId).toBe(claudeId);
    expect((await ask("셋", { conversationId: picked })).start.agent).toMatchObject({
      program: "claude",
      model: "sonnet",
      effort: "low",
    });
    expect((await ask("넷", { conversationId: moved })).start.agent).toMatchObject({
      program: "codex",
      model: "gpt-6-luna",
    });
    const fresh = await query(async () => seedConversation(db(), channelId));
    expect((await ask("다섯", { conversationId: fresh })).start.agent).toMatchObject({
      program: "codex",
      model: null,
    });
  });
});

it("앞 버전의 서버가 읽는 칸에는 늘 에이전트의 프로그램이 쓰는 모델만 있다", async () => {
  const columns = async () =>
    (
      await query(async () =>
        db()
          .select({
            model: conversationAgentSettings.model,
            choices: conversationAgentSettings.programChoices,
          })
          .from(conversationAgentSettings),
      )
    )[0];
  await choose({ model: "opus" });
  await choose({ program: "codex", model: "gpt-6-luna" });
  expect(await columns()).toEqual({
    model: "opus",
    choices: { codex: { model: "gpt-6-luna", effort: null } },
  });
  await choose({ model: "gpt-5.6-luna" });
  expect((await columns())?.model).toBe("opus");
  await rest(live, "PATCH", `/agents/${agentId}`, { program: "codex" });
  expect(await columns()).toEqual({
    model: "gpt-5.6-luna",
    choices: { claude: { model: "opus", effort: null } },
  });
});

describe("비공개 채널에서", () => {
  const OPENCODE = {
    ...FAKE_CODEX_PROGRAM,
    program: "opencode" as const,
    models: [{ value: "a/m1", displayName: "M1", efforts: [] }],
  };
  const PRIVATE_LINE =
    "비공개 채널: 초대한 사람만 보는 대화입니다. 이 채널의 이름과 내용을 다른 대화에 옮기지 마세요.";
  /** 참여자는 만든 사람과 미아(멤버) — 준은 다른 관리자이고 참여하지 않는다 */
  async function closed() {
    await connect([CLAUDE, CODEX, OPENCODE]);
    const mia = await userWithRole(live.app, "mia", "member");
    const jun = await userWithRole(live.app, "jun", "admin");
    await rest(live, "POST", `/channels/${channelId}/members`, { memberType: "user", memberId: mia.id });
    await query(async () =>
      db().update(channels).set({ kind: "private", visibility: "private" }).where(eq(channels.id, channelId)),
    );
    const wire = async (token: string) => {
      const socket = await connectWire(live.app, token);
      sockets.push(socket);
      const seen: string[] = [];
      socket.onAny((event: string, p: unknown) => seen.push(`${event} ${JSON.stringify(p)}`));
      return { socket, seen };
    };
    return { mia: await wire(mia.token), jun: await wire(jun.token) };
  }

  it("세 프로그램이 모두 비공개 채널의 줄을 받고, 바꾸면 그 세션의 대화만 넘어간다. 한 줄 안내도 참여자에게만 간다", async () => {
    const { mia, jun } = await closed();
    await subscribe(mia.socket, channelId);
    const other = await query(async () => seedConversation(db(), channelId));
    await sendMessage(log.socket, channelId, "다른 세션의 글", { conversationId: other });
    const first = await ask("급여 이야기");
    expect(first.start.turnFacts.split("\n")[1]).toBe(PRIVATE_LINE);
    for (const program of ["codex", "opencode", "claude"] as const) {
      await choose({ program });
      const { start } = await ask(`${program} 에게`);
      expect(start.agent.program).toBe(program);
      expect(start.turnFacts.split("\n")[1]).toBe(PRIVATE_LINE);
      expect(start.turnFacts).toContain("프로그램 전환");
      expect(JSON.stringify(start)).not.toContain("다른 세션의 글");
    }
    expect(await notices()).toHaveLength(3);
    await vi.waitFor(() => expect(mia.seen.join()).toContain("이어받았습니다"));
    expect(jun.seen.join()).not.toContain(channelId);
    expect(jun.seen.join()).not.toContain(conversationId);
  });

  it("도구 승인의 규칙은 세 프로그램이 같다 — 에이전트의 DM 허용과 역할, 참여만 본다", async () => {
    const { mia, jun } = await closed();
    const press = async (socket: WireClient, approvalId: string) => {
      const ack = (await socket.emitWithAck("approval.resolve", {
        approvalId,
        decision: "allow-once",
      } as never)) as { ok: boolean; error?: { code: string } };
      return ack.ok ? "ok" : ack.error!.code;
    };
    runner.script = async (run) => {
      const decided = await run.approval({ toolName: "Shell", summary: "ls" });
      if (run.start.agent.program !== "claude" && run.start.providerSessionId === undefined)
        run.session(`s-${++codexThreads}`);
      run.final(`결정 ${decided?.decision}`);
    };
    for (const program of ["claude", "codex", "opencode"] as const) {
      await choose({ program });
      for (const dmAccess of ["admins", "everyone"] as const) {
        expect((await rest(live, "PATCH", `/agents/${agentId}`, { dmAccess })).status).toBe(200);
        const known = log.approvals.length;
        const asked = ask(`${program} ${dmAccess}`);
        const { id } = await log.until(async () => log.approvals[known], "승인 카드", 15_000);
        expect(await press(jun.socket, id), program).toBe("NOT_FOUND");
        const byMia = await press(mia.socket, id);
        expect(byMia, `${program} ${dmAccess}`).toBe(dmAccess === "everyone" ? "ok" : "FORBIDDEN");
        if (byMia !== "ok") expect(await press(log.socket, id)).toBe("ok");
        await asked;
      }
    }
  });
});
