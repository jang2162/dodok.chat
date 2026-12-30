import {
  type AutomationCreated,
  type Channel,
  type ConversationAgentSettings,
  RUNNER_PROGRAM_NAME,
  type RunnerProgramStatus,
  type RunnerRunStart,
  runnerFailureMessage,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages, runs } from "../src/db/schema";
import { QUIET_REFRESH_MS } from "../src/modules/runners/models.routes";
import { issueRunnerToken } from "../src/modules/runners/tokens";
import {
  FAKE_CLAUDE_PROGRAM,
  FAKE_CODEX_PROGRAM,
  type FakeRunner,
  fakeRunnerHello,
  startFakeRunner,
} from "./fakes/fake-runner";
import { bootLiveApp, type LiveApp } from "./helpers/live-app";
import { openChannelWire, rest, sendMessage, type WireLog } from "./helpers/scenario-steps";
import { createRunnerAgentForTest, seedConversation } from "./helpers/seed";
import type { WireClient } from "./helpers/wire";

// 「기본」으로 하던 대화가 쓰던 모델을 유지하는가, 그리고 창에 보인 이름과 실제로 쓴 모델과 답 옆의 이름이 같은가. 실제 서버와 어댑터에 가짜
// 러너를 붙인다 — 러너는 OpenCode 처럼 마지막에 쓴 모델(last)을 기본으로 삼는다

vi.setConfig({ testTimeout: 30_000, hookTimeout: 20_000 });

const NAMES: Record<string, string> = { "a/m1": "M1", "a/m2": "M2", "a/m3": "M3" };
let last: string;
let listed: string[];
let runner: FakeRunner;
let runners: FakeRunner[];
let sockets: WireClient[];
let live: LiveApp;
let token: string;
let runnerId: string;
let agentId: string;
let channelId: string;
let conversationId: string;
let log: WireLog;
let clock: number;

const opencode = (): RunnerProgramStatus => {
  const models = [
    { value: "default", displayName: "Default", efforts: [], resolvedLabel: NAMES[last]! },
    ...listed.map((value) => ({ value, displayName: NAMES[value]!, efforts: [] })),
  ];
  return { ...FAKE_CODEX_PROGRAM, program: "opencode", models };
};
const programs = () => [
  { ...FAKE_CLAUDE_PROGRAM, models: [{ value: "opus", displayName: "Opus 5.6", efforts: [] }] },
  opencode(),
];
/** old 는 0.26.0 — 유지할 줄도, 실제로 쓴 모델을 알릴 줄도 모른다 */
async function connect(old = false) {
  const capabilities = fakeRunnerHello().capabilities.concat(
    "modelsRefresh",
    ...(old ? [] : (["keepModel"] as const)),
  );
  runner = await startFakeRunner({
    url: live.app.url,
    token,
    hello: { programs: programs(), capabilities },
    script: async (run) => {
      const { program, model, keepModel } = run.start.agent;
      if (program !== "opencode") return run.final("답");
      if (run.start.providerSessionId === undefined) run.session(`ses-${run.runId}`);
      const used = model ?? keepModel ?? last;
      if (!listed.includes(used)) return run.error("INTERNAL", runnerFailureMessage("keptModel", "opencode"));
      last = used;
      if (!old) run.model(used, NAMES[used]!);
      // 고른 모델의 이름은 받았다는 답 뒤에 적힌다 — 진짜 모델은 그보다 늦게 답한다
      else await new Promise((resolve) => setTimeout(resolve, 200));
      run.text("…");
      run.final("답");
    },
  });
  runners.push(runner);
  runner.onModelsRefresh = programs;
}
/** 터미널에서 다른 모델을 썼고, 러너가 그것을 다시 읽었다 */
async function terminal(model: string) {
  last = model;
  clock += QUIET_REFRESH_MS;
  expect((await refresh(true)).status).toBe(200);
}
const refresh = (quiet: boolean) =>
  rest<{ code?: string }>(
    live,
    "POST",
    `/orgs/default/agents/${agentId}/models/refresh${quiet ? "?quiet=1" : ""}`,
  );

beforeEach(async () => {
  [last, listed, runners, sockets, clock] = ["a/m1", Object.keys(NAMES), [], [], Date.now()];
  live = await bootLiveApp({ deps: { limitClock: () => clock } });
  const issued = await issueRunnerToken(live.app.db, live.app.workspaceId, "맥", null);
  [token, runnerId] = [issued.token, issued.record.id];
  await connect();
  const made = await createRunnerAgentForTest(live.app.db, {
    workspaceId: live.app.workspaceId,
    handle: "coder",
    runnerTokenId: runnerId,
    program: "opencode",
  });
  agentId = made.agent.id;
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

const query = <T>(work: () => Promise<T>) => live.app.db.section(work);
const choose = async (body: object) => {
  const res = await rest<ConversationAgentSettings>(
    live,
    "PATCH",
    `/conversations/${conversationId}/agent-settings/${agentId}`,
    body,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
/** 창과 입력칸이 보일 「기본」 — [이름, 유지하는가] */
async function shown(conversation = conversationId, threadRootId?: string) {
  const res = await rest<{ settings: ConversationAgentSettings[] }>(
    live,
    "GET",
    `/conversations/${conversation}/agent-settings${threadRootId ? `?threadRootId=${threadRootId}` : ""}`,
  );
  const row = res.body.settings.find((s) => s.agentId === agentId)!;
  const at = row.programs!.find((p) => p.program === "opencode")!;
  const basic = at.models.find((m) => m.value === "default")?.resolvedLabel;
  if (row.program === "opencode") expect(row.models).toEqual(at.models);
  return [basic, at.kept];
}
/** 그 글이 만든 실행 — 러너가 받은 것, 끝, 실시간으로 온 답에 붙은 이름 */
async function follow(messageId: string) {
  const row = await log.until(
    async () =>
      (
        await query(async () => live.app.db.select().from(runs).where(eq(runs.triggerMessageId, messageId)))
      )[0],
    "실행",
  );
  const end = await log.terminal(row.id);
  const start = runner.runStarts.find((s) => s.deliver.runId === row.id) as RunnerRunStart;
  if (end.status !== "done") return { start, end, label: undefined };
  const answer = await log.until(
    async () => log.created.find((m) => m.authorType === "agent" && m.runId === row.id),
    "답",
  );
  return { start, end, label: answer.answeredBy?.model };
}
async function ask(text: string, opts: { conversationId?: string; threadRootId?: string } = {}) {
  const sent = await sendMessage(log.socket, channelId, `<@a:${agentId}> ${text}`, {
    ...(opts.threadRootId === undefined ? { conversationId } : {}),
    ...opts,
  });
  return { ...(await follow(sent.id)), message: sent };
}

describe("하던 대화의 「기본」", () => {
  it("터미널에서 다른 모델을 써도 하던 대화는 그대로고, 새 세션만 따라간다. 보인 이름이 답 옆의 이름이다", async () => {
    expect(await shown()).toEqual(["M1", undefined]);
    const first = await ask("하나");
    expect(first.start.agent).not.toHaveProperty("keepModel");
    expect(first.label).toBe("M1");

    await terminal("a/m2");
    expect(await shown()).toEqual(["M1", "ok"]);
    const second = await ask("둘");
    expect(second.start.agent).toMatchObject({ model: null, keepModel: "a/m1" });
    expect(second.label).toBe("M1");

    await terminal("a/m2");
    const fresh = await query(async () => seedConversation(live.app.db, channelId));
    expect(await shown(fresh)).toEqual(["M2", undefined]);
    const other = await ask("새 세션", { conversationId: fresh });
    expect(other.start.agent).not.toHaveProperty("keepModel");
    expect(other.label).toBe("M2");
  });

  it("다른 모델을 골랐다가 「기본」으로 돌아오면 마지막에 쓴 그 모델을 유지한다", async () => {
    await ask("하나");
    await choose({ model: "a/m3" });
    const picked = await ask("둘");
    expect(picked.start.agent).toMatchObject({ model: "a/m3" });
    expect(picked.start.agent).not.toHaveProperty("keepModel");
    expect(picked.label).toBe("M3");
    await choose({ model: null });
    await terminal("a/m2");
    expect(await shown()).toEqual(["M3", "ok"]);
    expect((await ask("셋")).label).toBe("M3");
  });

  it("고르기만 하고 실행하지 않은 모델은 유지하지 않는다", async () => {
    await ask("하나");
    await choose({ model: "a/m3" });
    await choose({ model: null });
    expect(await shown()).toEqual(["M1", "ok"]);
    expect((await ask("둘")).label).toBe("M1");
  });

  it("다른 프로그램에 다녀와도, 세션을 닫았다가 다시 열어도, 러너가 다시 붙어도 같다", async () => {
    await ask("하나");
    await choose({ program: "claude" });
    expect((await ask("둘")).start.agent).not.toHaveProperty("keepModel");
    await terminal("a/m2");
    // 돌아가기 전에도 창의 OpenCode 자리는 돌아가면 쓸 모델을 말한다
    expect(await shown()).toEqual(["M1", "ok"]);
    await choose({ program: "opencode" });
    expect((await ask("셋")).label).toBe("M1");

    for (const closed of [true, false])
      expect((await rest(live, "PATCH", `/conversations/${conversationId}`, { closed })).status).toBe(200);
    last = "a/m2";
    runner.close();
    await connect();
    expect(await shown()).toEqual(["M1", "ok"]);
    expect((await ask("넷")).label).toBe("M1");
  });

  it("스레드는 따로 이어진다 — 첫 실행은 그때의 기본, 그 뒤로는 자기 것을 유지한다", async () => {
    const root = (await ask("뿌리")).message.id;
    await terminal("a/m2");
    expect(await shown(conversationId, root)).toEqual(["M2", undefined]);
    expect((await ask("스레드 하나", { threadRootId: root })).label).toBe("M2");
    await terminal("a/m3");
    expect(await shown(conversationId, root)).toEqual(["M2", "ok"]);
    expect((await ask("스레드 둘", { threadRootId: root })).label).toBe("M2");
    expect(await shown()).toEqual(["M1", "ok"]);
  });

  it("자동화가 시작한 실행도 그 세션의 규칙을 따른다", async () => {
    const made = await rest<AutomationCreated>(live, "POST", "/automations", {
      kind: "webhook",
      name: "점검",
      channelId,
      bodyMd: `<@a:${agentId}> 점검`,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const seen = new Set<string>();
    for (const model of ["a/m2", "a/m3"]) {
      await terminal(model);
      const { id } = made.body.automation;
      expect((await rest(live, "POST", `/automations/${id}/run`)).status).toBeLessThan(300);
      const post = await log.until(
        async () => log.created.find((m) => m.authorType === "automation" && !seen.has(m.id)),
        "자동화 글",
      );
      seen.add(post.id);
      const { label, start } = await follow(post.id);
      const kept = start.agent.keepModel;
      expect(label).toBe(NAMES[kept ?? model]);
      expect(await shown(post.conversationId)).toEqual([label, "ok"]);
    }
  });

  it("쓰던 모델이 사라지면 다른 모델로 넘어가지 않고 까닭을 말한다. 다른 모델을 고르면 이어진다", async () => {
    await ask("하나");
    listed = ["a/m2", "a/m3"];
    await terminal("a/m2");
    expect(await shown()).toEqual(["M1", "gone"]);
    const failed = await ask("둘");
    expect(failed.start.agent.keepModel).toBe("a/m1");
    expect(failed.end.status).toBe("error");
    await vi.waitFor(async () => {
      const cards = await query(async () =>
        live.app.db.select({ body: messages.bodyMd }).from(messages).where(eq(messages.authorType, "system")),
      );
      expect(cards.map((c) => c.body).join()).toContain(
        `이 대화에서 사용하던 모델을 ${RUNNER_PROGRAM_NAME.opencode}에서 더 이상 사용할 수 없어`,
      );
    });
    // 실패가 유지할 모델을 지우지 않는다
    expect(await shown()).toEqual(["M1", "gone"]);
    await choose({ model: "a/m3" });
    expect((await ask("셋")).label).toBe("M3");
    await choose({ model: null });
    expect(await shown()).toEqual(["M3", "ok"]);
  });
});

it("0.26.0 의 러너에는 유지할 모델을 보내지도, 유지한다고 말하지도 않는다. 답 옆에는 짐작한 이름을 적지 않는다", async () => {
  await ask("하나");
  runner.close();
  await connect(true);
  await terminal("a/m2");
  expect(await shown()).toEqual(["M2", undefined]);
  const run = await ask("둘");
  expect(run.start.agent).not.toHaveProperty("keepModel");
  expect(run.label).toBeUndefined();
  expect(run.end.status).toBe("done");
  // 직접 고른 모델의 이름은 안다
  await choose({ model: "a/m3" });
  expect((await ask("셋")).label).toBe("M3");
});

it("창이 열릴 때의 새로고침은 러너마다 30초에 한 번이고, 사람이 누르는 한도를 쓰지 않는다", async () => {
  let asked = 0;
  runner.onModelsRefresh = () => (asked++, programs());
  for (let i = 0; i < 20; i++) expect((await refresh(true)).status).toBe(200);
  expect(asked).toBe(1);
  for (let i = 0; i < 6; i++) expect((await refresh(false)).status).toBe(200);
  expect((await refresh(false)).status).toBe(429);
  expect(asked).toBe(7);
  // 사람이 방금 물었어도 다시 묻지 않는다. 한도를 다 썼어도 30초가 지나면 묻는다
  clock += QUIET_REFRESH_MS - 1;
  await refresh(true);
  expect(asked).toBe(7);
  clock += 1;
  await refresh(true);
  expect(asked).toBe(8);
});
