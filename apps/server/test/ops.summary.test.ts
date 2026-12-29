import {
  OPS_DM_ROW_ID,
  OpsRunsSummary,
  type RunnerProgram,
  type RunStatus,
  type RunUsage,
} from "@dodok/shared";
import { eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { v7 as uuid } from "uuid";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { agents, runs, users } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { createChannel } from "../src/modules/channels/service";
import { createOpsService, type OpsService } from "../src/modules/ops/service";
import { runsSummary, USAGE_TRUSTED_PROGRAMS } from "../src/modules/ops/summary";
import { insertRun } from "../src/modules/runs/store";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb, inOrg } from "./helpers/db";
import {
  channelConversation,
  createDirectChannelForTest,
  createDmChannelForTest,
  createRunnerAgentForTest,
  seedWorkspace,
  seedConversation,
} from "./helpers/seed";

// 「하루」는 서버 현지 자정 — 현지 시각 생성자로 TZ 와 무관하게 경계를 만든다
const DAY = (d: number, h = 12, m = 0, s = 0, ms = 0) => new Date(2026, 8, d, h, m, s, ms);
const NOW = DAY(25, 12);
const ROOT = uuid();

let db: Db;
let workspaceId: string;
let userId: string;
let ops: OpsService;
let clock: Date;
let dev: string;
let fin: string;
let general: string;
let random: string;

beforeEach(async () => {
  db = await newTestDb();
  ({ workspaceId, userId } = await seedWorkspace(db));
  clock = NOW;
  ops = await createOpsService({
    db,
    bus: new ServerBus(),
    logger: pino({ level: "silent" }),
    workspaceId,
    now: () => clock,
  });
  dev = (await createAgent(db, { workspaceId, providerAgentId: "dev", handle: "dev", name: "Dev" })).id;
  fin = (await createAgent(db, { workspaceId, providerAgentId: "fin", handle: "fin", name: "Fin" })).id;
  general = (await createChannel(db, { workspaceId, createdBy: userId, name: "general" })).id;
  random = (await createChannel(db, { workspaceId, createdBy: userId, name: "random" })).id;
});

async function run(
  channelId: string,
  agentId: string,
  createdAt: Date,
  status: RunStatus = "done",
  usage?: RunUsage,
): Promise<void> {
  const { id } = await insertRun(db, {
    channelId,
    conversationId: await channelConversation(db, channelId),
    agentId,
    triggerKind: "mention",
    rootMessageId: ROOT,
    relayDepth: 0,
    sessionKey: `k:${agentId}`,
    createdAt,
  });
  await db
    .update(runs)
    .set({ status, ...(usage ? { usage } : {}) })
    .where(eq(runs.id, id));
}

/** clock 을 at 으로 옮겨 run_limit 사건을 남긴다(관문이 남기는 모양) */
async function blocked(key: string, at: Date): Promise<void> {
  clock = at;
  await ops.record({ kind: "run_limit", key, severity: "warn", detail: { limit: 1 } });
  clock = NOW;
}

const summary = async (days: 1 | 7, usageTrustedPrograms?: ReadonlySet<RunnerProgram>) =>
  runsSummary(db, {
    days,
    now: NOW,
    ops,
    workspaceId,
    ...(usageTrustedPrograms === undefined ? {} : { usageTrustedPrograms }),
  });
const row = (rows: OpsRunsSummary["byChannel"], id: string) => rows.find((r) => r.id === id);

describe("runsSummary 기간", () => {
  beforeEach(async () => {
    await run(general, dev, DAY(25, 0, 0, 0, 0)); // 오늘 0시 정각 — 오늘
    await run(general, dev, DAY(24, 23, 59, 59, 999)); // 어제 끝 — 7일에만
    await run(general, dev, DAY(19, 0, 0, 0, 0)); // 6일 전 0시 정각 — 7일에만
    await run(general, dev, DAY(18, 23, 59, 59, 999)); // 7일 전 끝 — 어디에도 없다
  });

  it("days=1 은 오늘 0시부터, days=7 은 6일 전 0시부터 [주입한 now]", async () => {
    expect(row((await summary(1)).byChannel, general)?.runs).toBe(1);
    expect(row((await summary(7)).byChannel, general)?.runs).toBe(3);
    expect((await summary(1)).days).toBe(1);
    expect((await summary(7)).days).toBe(7);
  });

  it("run_limit 사건도 같은 기간 — lastAt 이 기간 안인 줄만", async () => {
    await blocked(`channel:${general}`, DAY(24, 23, 30)); // 어제 — 7일에만
    await blocked(`channel:${random}`, DAY(18, 23, 0)); // 7일 전 — 어디에도 없다
    expect(row((await summary(1)).byChannel, general)?.blocked).toBe(0);
    expect(row((await summary(7)).byChannel, general)?.blocked).toBe(1);
    expect(row((await summary(7)).byChannel, random)).toBeUndefined();
  });
});

describe("runsSummary 합계", () => {
  beforeEach(async () => {
    await run(general, dev, DAY(25, 9), "done");
    await run(general, dev, DAY(25, 9), "error");
    await run(general, fin, DAY(25, 9), "aborted");
    await run(general, fin, DAY(25, 9), "error");
    await run(random, dev, DAY(25, 10), "streaming");
  });

  it("채널별·에이전트별 런·실패(error)·중지(aborted) — 이름을 싣는다", async () => {
    const s = await summary(1);
    expect(OpsRunsSummary.parse(s)).toEqual(s);
    expect(row(s.byChannel, general)).toEqual({
      id: general,
      name: "general",
      runs: 4,
      failed: 2,
      aborted: 1,
      blocked: 0,
    });
    expect(row(s.byChannel, random)).toMatchObject({ name: "random", runs: 1, failed: 0, aborted: 0 });
    expect(row(s.byAgent, dev)).toEqual({ id: dev, name: "Dev", runs: 3, failed: 1, aborted: 0, blocked: 0 });
    expect(row(s.byAgent, fin)).toMatchObject({ name: "Fin", runs: 2, failed: 1, aborted: 1 });
  });

  it("blocked 는 채널 한도 사건만 채널 행에 — 워크스페이스 차단은 어느 행에도 없다, 런 없이 막히기만 한 채널도 행이 있다", async () => {
    const quiet = (await createChannel(db, { workspaceId, createdBy: userId, name: "quiet" })).id;
    await blocked(`channel:${general}`, DAY(25, 11));
    await blocked(`channel:${general}`, DAY(25, 11, 30)); // 같은 줄로 묶여 count 2
    await blocked(`channel:${quiet}`, DAY(25, 11));
    await blocked("workspace", DAY(25, 11));
    const s = await summary(1);
    expect(row(s.byChannel, general)?.blocked).toBe(2);
    expect(row(s.byChannel, quiet)).toEqual({
      id: quiet,
      name: "quiet",
      runs: 0,
      failed: 0,
      aborted: 0,
      blocked: 1,
    });
    expect(s.byChannel.reduce((n, r) => n + r.blocked, 0)).toBe(3);
    expect(s.byAgent.every((r) => r.blocked === 0)).toBe(true);
  });

  it("다른 워크스페이스의 런은 세지 않는다", async () => {
    const other = await seedWorkspace(db, { userHandle: "other" });
    const agent = await createAgent(inOrg(db, other.workspaceId), {
      workspaceId: other.workspaceId,
      providerAgentId: "xx",
      handle: "xx",
      name: "X",
    });
    const ch = await createChannel(inOrg(db, other.workspaceId), {
      workspaceId: other.workspaceId,
      createdBy: other.userId,
      name: "theirs",
    });
    await insertRun(inOrg(db, other.workspaceId), {
      channelId: ch.id,
      conversationId: await seedConversation(inOrg(db, other.workspaceId), ch.id),
      agentId: agent.id,
      triggerKind: "mention",
      rootMessageId: ROOT,
      relayDepth: 0,
      sessionKey: "k",
      createdAt: DAY(25, 9),
    });
    const s = await summary(1);
    expect(row(s.byChannel, ch.id)).toBeUndefined();
    expect(row(s.byAgent, agent.id)).toBeUndefined();
  });

  it("행은 런 수 내림차순", async () => {
    expect((await summary(1)).byChannel.map((r) => r.name)).toEqual(["general", "random"]);
  });
});

// DM 은 채널 이름·주인 없이 「DM」 한 줄로(에이전트 DM 계획 판정 PD5) — owner·admin 이 누구의 DM 이 몇 개인지 알 수 없게
describe("runsSummary DM", () => {
  it("주인이 다른 DM 둘의 런은 「DM」 한 줄로 합쳐진다 — 채널 id·이름·주인 id 가 응답에 없다", async () => {
    const other = uuid();
    await db.insert(users).values({
      id: other,
      workspaceId,
      handle: "mia",
      displayName: "mia",
      authProvider: "local",
      createdAt: NOW,
    });
    const mine = await createDmChannelForTest(db, { workspaceId, ownerId: userId, agentId: dev });
    const theirs = await createDmChannelForTest(db, { workspaceId, ownerId: other, agentId: fin });
    const quiet = await createDmChannelForTest(db, { workspaceId, ownerId: other, agentId: dev });
    await run(general, dev, DAY(25, 9));
    await run(mine.id, dev, DAY(25, 9), "done");
    await run(theirs.id, fin, DAY(25, 10), "error");
    await blocked(`channel:${theirs.id}`, DAY(25, 11));
    await blocked(`channel:${quiet.id}`, DAY(25, 11)); // 런 없이 막히기만 한 DM 도 같은 줄로
    const s = await summary(1);
    expect(OpsRunsSummary.parse(s)).toEqual(s);
    expect(s.byChannel.filter((r) => r.kind === "dm")).toEqual([
      { id: OPS_DM_ROW_ID, name: "DM", kind: "dm", runs: 2, failed: 1, aborted: 0, blocked: 2 },
    ]);
    expect(row(s.byChannel, general)).toEqual({
      id: general,
      name: "general",
      runs: 1,
      failed: 0,
      aborted: 0,
      blocked: 0,
    });
    const text = JSON.stringify(s);
    for (const secret of [mine.id, theirs.id, quiet.id, other]) expect(text).not.toContain(secret);
    // DM 채널의 내부 이름(「dm」)도 없다
    expect(text).not.toContain('"name":"dm"');
    // 에이전트별 행은 DM 런도 그 에이전트에 센다 — 내용·주인이 없다
    expect(row(s.byAgent, dev)?.runs).toBe(2);
    expect(row(s.byAgent, fin)?.runs).toBe(1);
  });

  it("DM 런이 없으면 「DM」 줄도 없다", async () => {
    await run(general, dev, DAY(25, 9));
    expect((await summary(1)).byChannel.some((r) => r.kind === "dm")).toBe(false);
  });

  // 사람 DM·그룹 DM(direct)도 같은 「DM」 한 줄에(사람 간 DM 스펙 7.5) — 이름(「direct」)·참여자가 응답에 없다
  const mia = async () => {
    const id = uuid();
    await db
      .insert(users)
      .values({ id, workspaceId, handle: "mia", displayName: "mia", authProvider: "local", createdAt: NOW });
    return id;
  };

  it("direct 런과 dm 런은 같은 「DM」 한 줄에 합쳐진다 — 채널 id·이름·참여자 id 가 응답에 없다", async () => {
    const other = await mia();
    const group = await createDirectChannelForTest(db, {
      workspaceId,
      createdBy: userId,
      userIds: [other],
      agentIds: [dev],
    });
    const dm = await createDmChannelForTest(db, { workspaceId, ownerId: other, agentId: fin });
    await run(general, dev, DAY(25, 9));
    await run(group.id, dev, DAY(25, 9), "error");
    await run(dm.id, fin, DAY(25, 10));
    const s = await summary(1);
    expect(OpsRunsSummary.parse(s)).toEqual(s);
    expect(s.byChannel.filter((r) => r.id !== general)).toEqual([
      { id: OPS_DM_ROW_ID, name: "DM", kind: "dm", runs: 2, failed: 1, aborted: 0, blocked: 0 },
    ]);
    const text = JSON.stringify(s);
    for (const secret of [group.id, dm.id, other]) expect(text).not.toContain(secret);
    expect(text).not.toContain('"name":"direct"');
  });

  it("direct 런만 있어도 그 줄은 kind 가 dm 인 「DM」 줄이다", async () => {
    const group = await createDirectChannelForTest(db, {
      workspaceId,
      createdBy: userId,
      userIds: [await mia()],
    });
    await run(group.id, dev, DAY(25, 9));
    expect((await summary(1)).byChannel).toEqual([
      { id: OPS_DM_ROW_ID, name: "DM", kind: "dm", runs: 1, failed: 0, aborted: 0, blocked: 0 },
    ]);
  });

  it("모르는 kind 채널의 런은 채널별 줄에 이름으로 실리지 않는다", async () => {
    const strange = (await createChannel(db, { workspaceId, createdBy: userId, name: "secret-zzz" })).id;
    await db.execute(sql`UPDATE channels SET kind = 'zzz' WHERE id = ${strange}`);
    await run(general, dev, DAY(25, 9));
    await run(strange, dev, DAY(25, 9));
    const s = await summary(1);
    expect(s.byChannel.map((r) => r.id)).toEqual([general]);
    expect(JSON.stringify(s)).not.toContain("secret-zzz");
    // 에이전트별 행은 그 런도 그 에이전트에 센다(채널 사실이 없다)
    expect(row(s.byAgent, dev)?.runs).toBe(2);
  });
});

describe("runsSummary usage", () => {
  let coder: string;
  beforeEach(async () => {
    coder = (await createAgent(db, { workspaceId, providerAgentId: "coder", handle: "coder", name: "Coder" }))
      .id;
    await db.update(agents).set({ provider: "runner", program: "claude" }).where(eq(agents.id, coder));
    await run(general, dev, DAY(25, 9), "done", { inputTokens: 100, outputTokens: 20, costUsd: 0.25 });
    await run(general, dev, DAY(25, 9), "done", { inputTokens: 5, costUsd: 0.5 });
    await run(general, fin, DAY(25, 9), "done"); // usage 없음 — 0 으로 더한다
  });

  it("믿는 프로그램은 claude 뿐 — OpenClaw 런만 있으면 tokens·costUsd 키가 없다", async () => {
    expect([...USAGE_TRUSTED_PROGRAMS]).toEqual(["claude"]);
    const s = await summary(1);
    expect(s.usageTrustedPrograms).toEqual(["claude"]);
    for (const r of [...s.byChannel, ...s.byAgent]) {
      expect(r).not.toHaveProperty("tokens");
      expect(r).not.toHaveProperty("costUsd");
    }
  });

  it("에이전트의 프로그램이 바뀌어도 지난 실행의 집계가 그대로이고, 남긴 값이 없는 앞 버전의 실행은 에이전트의 것으로 본다", async () => {
    const usage = { inputTokens: 7, outputTokens: 3, costUsd: 0.125 };
    await run(general, coder, DAY(25, 10), "done", usage);
    const before = row((await summary(1)).byAgent, coder);
    expect(before?.tokens).toBe(10);
    await db.update(agents).set({ program: "codex" }).where(eq(agents.id, coder));
    expect(row((await summary(1)).byAgent, coder)?.tokens).toBe(10);
    // 바뀐 뒤의 실행은 codex 라 더하지 않는다
    await run(general, coder, DAY(25, 11), "done", { ...usage, inputTokens: 1000 });
    expect(row((await summary(1)).byAgent, coder)?.tokens).toBe(10);
    // 0.8.0 이 만든 행
    await db.update(runs).set({ program: null });
    await db.update(agents).set({ program: "claude" }).where(eq(agents.id, coder));
    expect(row((await summary(1)).byAgent, coder)?.tokens).toBe(10 + 1003);
  });

  it("믿는 프로그램의 런만 입력+출력 토큰과 costUsd 를 더한다 — 채널 행도 그 런만", async () => {
    await run(general, coder, DAY(25, 10), "done", { inputTokens: 7, outputTokens: 3, costUsd: 0.125 });
    await run(general, coder, DAY(25, 10), "error"); // usage 없음 — 0 으로 더한다
    const s = await summary(1);
    expect(OpsRunsSummary.parse(s)).toEqual(s);
    // 채널 행은 믿는 런만 더한 부분합 — 더한 런 수(measuredRuns)를 함께 실어 웹이 「일부」를 가른다
    expect(row(s.byChannel, general)).toMatchObject({ runs: 5, measuredRuns: 2, tokens: 10, costUsd: 0.125 });
    expect(row(s.byAgent, coder)).toMatchObject({ runs: 2, measuredRuns: 2, tokens: 10, costUsd: 0.125 });
    for (const id of [dev, fin]) {
      expect(row(s.byAgent, id)).not.toHaveProperty("tokens");
      expect(row(s.byAgent, id)).not.toHaveProperty("costUsd");
      expect(row(s.byAgent, id)).not.toHaveProperty("measuredRuns");
    }
  });

  it("USAGE_TRUSTED 는 program claude 런만 — 같은 러너 제공자라도 다른 프로그램의 런은 더하지 않는다", async () => {
    const other = (await createRunnerAgentForTest(db, { workspaceId, handle: "other", program: "codex" }))
      .agent.id;
    await run(general, other, DAY(25, 10), "done", { inputTokens: 40, outputTokens: 2, costUsd: 4 });
    await run(general, coder, DAY(25, 10), "done", { inputTokens: 7, outputTokens: 3, costUsd: 0.125 });
    const s = await summary(1);
    expect(row(s.byAgent, other)).not.toHaveProperty("tokens");
    expect(row(s.byAgent, other)).not.toHaveProperty("measuredRuns");
    expect(row(s.byAgent, coder)).toMatchObject({ measuredRuns: 1, tokens: 10, costUsd: 0.125 });
    expect(row(s.byChannel, general)).toMatchObject({ runs: 5, measuredRuns: 1, tokens: 10, costUsd: 0.125 });
  });

  it("믿는 프로그램 집합을 바꾸면 그 프로그램으로 — 비우면 어느 행에도 키가 없다", async () => {
    await db
      .update(agents)
      .set({ provider: "runner", program: "codex" })
      .where(inArray(agents.id, [dev, fin]));
    const s = await summary(1, new Set(["codex"]));
    expect(s.usageTrustedPrograms).toEqual(["codex"]);
    expect(row(s.byChannel, general)).toMatchObject({ tokens: 125, costUsd: 0.75 });
    expect(row(s.byAgent, dev)).toMatchObject({ tokens: 125, costUsd: 0.75 });
    expect(row(s.byAgent, fin)).toMatchObject({ tokens: 0, costUsd: 0 });

    const none = await summary(1, new Set());
    expect(none.usageTrustedPrograms).toEqual([]);
    for (const r of [...none.byChannel, ...none.byAgent]) expect(r).not.toHaveProperty("tokens");
  });

  it("costEstimated — 믿는 런 가운데 구독 환산(subscription_estimate)이 하나라도 있으면 true, api 만이면 false", async () => {
    const writer = (
      await createAgent(db, {
        workspaceId,
        providerAgentId: "writer",
        handle: "writer",
        name: "Writer",
      })
    ).id;
    await db.update(agents).set({ provider: "runner", program: "claude" }).where(eq(agents.id, writer));
    await run(general, coder, DAY(25, 10), "done", { inputTokens: 1, costUsd: 0.1, costKind: "api" });
    await run(general, coder, DAY(25, 10), "done", {
      inputTokens: 1,
      costUsd: 0.2,
      costKind: "subscription_estimate",
    });
    await run(random, writer, DAY(25, 10), "done", { inputTokens: 1, costUsd: 0.3, costKind: "api" });
    await run(random, writer, DAY(25, 10), "done"); // usage 없음 — 환산 아님
    // 믿지 않는 에이전트(openclaw — 프로그램 없음)의 환산 런은 세지 않는다
    await run(random, dev, DAY(25, 10), "done", {
      inputTokens: 1,
      costUsd: 9,
      costKind: "subscription_estimate",
    });
    const s = await summary(1);
    expect(OpsRunsSummary.parse(s)).toEqual(s);
    expect(row(s.byAgent, coder)).toMatchObject({ costEstimated: true });
    expect(row(s.byAgent, coder)?.costUsd).toBeCloseTo(0.3);
    expect(row(s.byAgent, writer)).toMatchObject({ costUsd: 0.3, costEstimated: false });
    expect(row(s.byChannel, general)).toMatchObject({ costEstimated: true });
    expect(row(s.byChannel, random)).toMatchObject({
      runs: 3,
      measuredRuns: 2,
      costUsd: 0.3,
      costEstimated: false,
    });
    // 믿는 런이 없는 행에는 키가 없다
    expect(row(s.byAgent, dev)).not.toHaveProperty("costEstimated");
  });

  it("런 없이 막히기만 한 채널 행에는 믿는 런이 없으니 tokens·costUsd 키가 없다", async () => {
    await blocked(`channel:${random}`, DAY(25, 11));
    const r = row((await summary(1, new Set(["codex"]))).byChannel, random);
    expect(r).toMatchObject({ runs: 0, blocked: 1 });
    expect(r).not.toHaveProperty("tokens");
  });
});
