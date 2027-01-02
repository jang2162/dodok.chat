/**
 * 러너 에이전트의 세션 설정 REST·wire(세션 설정 스펙 5.2·5.3) — 권한(S2)·러너 상한·남의 DM·OpenClaw·wire 알림·컨텍스트 %(S7·S9),
 * 그리고 새 세션 첫 글의 agentSettings(S11, Review Focus 1·2). 역할 매트릭스의 전수는 roles.matrix.test.ts
 */
import type {
  AgentSettingsEntry,
  ConversationAgentSettings,
  Conversation,
  RunnerContextBreakdown,
  RunnerModelOption,
  RunnerPermissionMode,
} from "@dodok/shared";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { conversationAgentSettings, conversations, runs } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { createUserMessage } from "../src/modules/messages/service";
import { issueRunnerToken } from "../src/modules/runners/tokens";
import { insertRun } from "../src/modules/runs/store";
import { FAKE_CLAUDE_PROGRAM, type FakeRunner, startFakeRunner } from "./fakes/fake-runner";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { createDmChannelForTest, createRunnerAgentForTest, seedConversation } from "./helpers/seed";
import { connectWire, waitFor, type WireClient } from "./helpers/wire";

describe("세션 설정 REST·첫 글 [세션 설정 스펙 5.2·5.3]", () => {
  let app: App;
  let owner: string;
  const admin = { id: "", cookie: "" };
  const mia = { id: "", cookie: "" };
  const noah = { id: "", cookie: "" };
  const fakeRunners: FakeRunner[] = [];
  const sockets: WireClient[] = [];
  /**
   * 주인 없는 러너(상한 acceptEdits), mia 의 러너(상한 acceptEdits), 상한 default 인 러너, 모델 목록을 알린 admin 의 러너,
   * 상한을 bypassPermissions 까지 연 주인 없는 러너·mia 의 러너
   */
  const runner = { open: "", mine: "", low: "", models: "", labeled: "", wide: "", wideMine: "" };
  const MODELS = [
    { value: "default", displayName: "Default (recommended)", efforts: ["low", "medium", "high"] },
    { value: "opus", displayName: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"] },
  ] satisfies RunnerModelOption[];
  /** 새 러너 — default 줄에 「기본」이 지금 도는 모델의 표시 이름(채널 UI·권한 모드 스펙 2장). MODELS 는 그 필드가 없는 옛 러너의 꼴 */
  const LABELED: RunnerModelOption[] = [{ ...MODELS[0]!, resolvedLabel: "Opus 5.5" }, MODELS[1]!];
  let n = 0;

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], runnerAdapter: true });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = (await login(app)).cookie;
    Object.assign(admin, await userWithRole(app, "ada", "admin"));
    Object.assign(mia, await userWithRole(app, "mia", "member"));
    Object.assign(noah, await userWithRole(app, "noah", "member"));
    const connect = async (
      label: string,
      ownerId: string | null,
      max: RunnerPermissionMode,
      models?: RunnerModelOption[],
    ) => {
      const issued = await issueRunnerToken(app.db, app.workspaceId, label, ownerId);
      fakeRunners.push(
        await startFakeRunner({
          url: app.url,
          token: issued.token,
          hello: {
            programs: [
              {
                ...FAKE_CLAUDE_PROGRAM,
                ceiling: { maxPermissionMode: max, allowedToolsCeiling: null },
                ...(models === undefined ? {} : { models }),
              },
            ],
          },
        }),
      );
      return issued.record.id;
    };
    runner.open = await connect("open", null, "acceptEdits");
    runner.mine = await connect("mine", mia.id, "acceptEdits");
    runner.low = await connect("low", null, "default");
    runner.models = await connect("models", admin.id, "acceptEdits", MODELS);
    runner.labeled = await connect("labeled", admin.id, "acceptEdits", LABELED);
    runner.wide = await connect("wide", null, "bypassPermissions");
    runner.wideMine = await connect("wide-mine", mia.id, "bypassPermissions");
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });
  afterAll(async () => {
    for (const r of fakeRunners.splice(0)) r.close();
    await app.close();
  });

  const call = (token: string, method: "GET" | "PATCH", url: string, payload?: object) =>
    app.fastify.inject({
      method,
      url,
      headers: { cookie: token },
      ...(payload === undefined ? {} : { payload }),
    });
  /** 러너 에이전트 하나가 든 새 채널과 그 대화 */
  const setup = async (runnerTokenId = runner.open) => {
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: `as${++n}`,
    });
    const { agent } = await createRunnerAgentForTest(app.db, {
      workspaceId: app.workspaceId,
      handle: `rn${n}`,
      runnerTokenId,
    });
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const conversationId = await seedConversation(app.db, channel.id);
    return { channel, agent, conversationId };
  };
  const patch = (token: string, conversationId: string, agentId: string, body: object) =>
    call(token, "PATCH", `/api/v1/conversations/${conversationId}/agent-settings/${agentId}`, body);
  const settingsOf = async (token: string, conversationId: string, query = "") => {
    const res = await call(token, "GET", `/api/v1/conversations/${conversationId}/agent-settings${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { settings: ConversationAgentSettings[] }).settings;
  };

  describe("PATCH 권한 [S2]", () => {
    it.each([
      [{ permissionMode: "plan" }],
      [{ permissionMode: "dontAsk" }],
      [{ permissionMode: "default" }],
      [{ permissionMode: null }],
      [{ model: "opus" }],
      [{ effort: "max" }],
      [{ effort: "ultra" }],
      [{ model: null, effort: null }],
    ])("member 가 %j 를 저장한다 — 200", async (body) => {
      const { conversationId, agent } = await setup();
      const res = await patch(mia.cookie, conversationId, agent.id, body);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ agentId: agent.id, ...body, contextPercent: null });
    });

    it("member 의 acceptEdits 는 403 — 러너 주인 member·admin·owner 는 200", async () => {
      const open = await setup();
      const refused = await patch(mia.cookie, open.conversationId, open.agent.id, {
        permissionMode: "acceptEdits",
      });
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ code: "FORBIDDEN" });
      expect((await settingsOf(mia.cookie, open.conversationId))[0]?.permissionMode).toBeNull();
      const mine = await setup(runner.mine);
      expect(
        (await patch(mia.cookie, mine.conversationId, mine.agent.id, { permissionMode: "acceptEdits" }))
          .statusCode,
      ).toBe(200);
      expect(
        (await patch(admin.cookie, open.conversationId, open.agent.id, { permissionMode: "acceptEdits" }))
          .statusCode,
      ).toBe(200);
      expect(
        (await patch(owner, open.conversationId, open.agent.id, { permissionMode: "acceptEdits" }))
          .statusCode,
      ).toBe(200);
    });

    it("지금 값이 acceptEdits 여도 member 는 default 이하로 내린다 — 비교 기준은 default", async () => {
      const { conversationId, agent } = await setup();
      expect(
        (await patch(admin.cookie, conversationId, agent.id, { permissionMode: "acceptEdits" })).statusCode,
      ).toBe(200);
      expect((await patch(mia.cookie, conversationId, agent.id, { permissionMode: "plan" })).statusCode).toBe(
        200,
      );
    });

    it("러너 상한(default) 위는 admin 도 400(VALIDATION permissionMode)", async () => {
      const { conversationId, agent } = await setup(runner.low);
      const res = await patch(admin.cookie, conversationId, agent.id, { permissionMode: "acceptEdits" });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "VALIDATION", details: { field: "permissionMode" } });
    });

    it("빈 본문·모르는 권한 모드는 400", async () => {
      const { conversationId, agent } = await setup();
      expect((await patch(owner, conversationId, agent.id, {})).statusCode).toBe(400);
      expect((await patch(owner, conversationId, agent.id, { permissionMode: "yolo" })).statusCode).toBe(400);
    });

    it.each(["auto", "bypassPermissions"] as const)(
      "%s — 상한 acceptEdits 러너면 owner 도 400(VALIDATION permissionMode)",
      async (permissionMode) => {
        const { conversationId, agent } = await setup();
        const res = await patch(owner, conversationId, agent.id, { permissionMode });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: "VALIDATION", details: { field: "permissionMode" } });
      },
    );

    it.each(["auto", "bypassPermissions"] as const)(
      "%s — 상한을 연 러너에서 member 는 403, 러너 주인 member·admin·owner 는 200",
      async (permissionMode) => {
        const wide = await setup(runner.wide);
        const refused = await patch(mia.cookie, wide.conversationId, wide.agent.id, { permissionMode });
        expect(refused.statusCode).toBe(403);
        expect(refused.json()).toMatchObject({ code: "FORBIDDEN" });
        const mine = await setup(runner.wideMine);
        expect(
          (await patch(mia.cookie, mine.conversationId, mine.agent.id, { permissionMode })).statusCode,
        ).toBe(200);
        expect(
          (await patch(admin.cookie, wide.conversationId, wide.agent.id, { permissionMode })).statusCode,
        ).toBe(200);
        const saved = await patch(owner, wide.conversationId, wide.agent.id, { permissionMode });
        expect(saved.statusCode).toBe(200);
        expect(saved.json()).toMatchObject({ permissionMode, ceiling: "bypassPermissions" });
      },
    );

    it("OpenClaw 에이전트·채널 밖 러너 에이전트는 404, GET 목록에도 없다", async () => {
      const { channel, conversationId } = await setup();
      const oc = await createAgent(app.db, {
        gatewayId: FAKE_GATEWAY_ID,
        workspaceId: app.workspaceId,
        providerAgentId: `oc${++n}`,
        handle: `oc${n}`,
        name: "oc",
      });
      await addMember(app.db, channel.id, { memberType: "agent", memberId: oc.id }, app.logger);
      const outside = (await setup()).agent;
      expect((await patch(owner, conversationId, oc.id, { model: "opus" })).statusCode).toBe(404);
      expect((await patch(owner, conversationId, outside.id, { model: "opus" })).statusCode).toBe(404);
      expect((await settingsOf(owner, conversationId)).map((s) => s.agentId)).not.toContain(oc.id);
    });

    it("남의 DM 의 대화는 GET·PATCH 모두 404 — 주인은 읽고 바꾼다", async () => {
      const { agent } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `dm${++n}`,
        runnerTokenId: runner.mine,
      });
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId: agent.id,
      });
      const conversationId = await seedConversation(app.db, dm.id, { createdBy: mia.id });
      for (const token of [noah.cookie, owner]) {
        expect(
          (await call(token, "GET", `/api/v1/conversations/${conversationId}/agent-settings`)).statusCode,
        ).toBe(404);
        expect((await patch(token, conversationId, agent.id, { model: "opus" })).statusCode).toBe(404);
      }
      expect((await settingsOf(mia.cookie, conversationId)).map((s) => s.agentId)).toEqual([agent.id]);
      expect((await patch(mia.cookie, conversationId, agent.id, { model: "opus" })).statusCode).toBe(200);
    });
  });

  describe("권한 상한(ceiling) — 읽는 누구에게나 [5.3 · 리뷰 건 1]", () => {
    const ceilingsOf = async (token: string, channelId: string) => {
      const res = await call(token, "GET", `/api/v1/channels/${channelId}/agent-ceilings`);
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { ceilings: Array<{ agentId: string; ceiling: string | null }> }).ceilings;
    };

    it("member 에게도 남의 러너가 hello 로 알린 상한 — 대화 줄과 채널의 agent-ceilings 가 같은 값, 끊긴 러너는 null", async () => {
      const { channel, agent, conversationId } = await setup(runner.low);
      const { agent: open } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `op${++n}`,
        runnerTokenId: runner.open,
      });
      const offline = (await issueRunnerToken(app.db, app.workspaceId, `off${n}`, null)).record.id;
      const { agent: off } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `off${n}`,
        runnerTokenId: offline,
      });
      for (const a of [open, off])
        await addMember(app.db, channel.id, { memberType: "agent", memberId: a.id }, app.logger);
      const want = [
        { agentId: agent.id, ceiling: "default" },
        { agentId: open.id, ceiling: "acceptEdits" },
        { agentId: off.id, ceiling: null },
      ];
      expect(
        (await settingsOf(noah.cookie, conversationId)).map((s) => ({
          agentId: s.agentId,
          ceiling: s.ceiling,
        })),
      ).toEqual(want);
      expect(await ceilingsOf(noah.cookie, channel.id)).toMatchObject(
        want.map((w) => ({ ...w, models: [] })),
      );
      const saved = await patch(noah.cookie, conversationId, agent.id, { model: "opus" });
      expect(saved.json()).toMatchObject({ agentId: agent.id, ceiling: "default" });
    });

    it("남의 DM 채널의 agent-ceilings 는 404 — 주인은 읽는다", async () => {
      const { agent } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `dc${++n}`,
        runnerTokenId: runner.mine,
      });
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId: agent.id,
      });
      for (const token of [noah.cookie, owner])
        expect((await call(token, "GET", `/api/v1/channels/${dm.id}/agent-ceilings`)).statusCode).toBe(404);
      expect(await ceilingsOf(mia.cookie, dm.id)).toMatchObject([
        { agentId: agent.id, ceiling: "acceptEdits", models: [] },
      ]);
    });
  });

  describe("세션에 초대한 러너 에이전트 [세션 에이전트 초대 스펙 5.2]", () => {
    /** 채널 밖 러너 에이전트를 세션 A 에만 초대한다. B 는 같은 채널의 다른 세션 */
    const invitedSetup = async () => {
      const base = await setup();
      const guest = (await setup()).agent;
      const sessionB = await seedConversation(app.db, base.channel.id);
      const invited = await app.fastify.inject({
        method: "POST",
        url: `/api/v1/conversations/${base.conversationId}/agents`,
        headers: { cookie: owner },
        payload: { agentId: guest.id },
      });
      expect(invited.statusCode, invited.body).toBe(200);
      return { ...base, guest, sessionB };
    };

    it("초대한 세션의 설정 목록에 오르고 PATCH 가 된다 — 다른 세션에는 없고 PATCH 는 404", async () => {
      const t = await invitedSetup();
      expect((await settingsOf(mia.cookie, t.conversationId)).map((s) => s.agentId)).toEqual([
        t.agent.id,
        t.guest.id,
      ]);
      expect((await settingsOf(mia.cookie, t.sessionB)).map((s) => s.agentId)).toEqual([t.agent.id]);
      const saved = await patch(mia.cookie, t.conversationId, t.guest.id, { model: "opus" });
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await patch(mia.cookie, t.sessionB, t.guest.id, { model: "opus" })).statusCode).toBe(404);
    });

    it("저장한 값이 그 세션 실행의 run.start.agent 에 실린다", async () => {
      const t = await invitedSetup();
      expect(
        (await patch(owner, t.conversationId, t.guest.id, { model: "haiku", effort: "low" })).statusCode,
      ).toBe(200);
      const message = await createUserMessage(app.db, app.bus, {
        conversationId: t.conversationId,
        authorId: app.ownerUserId,
        bodyMd: `@${t.guest.handle} 초대받은 세션`,
        clientMsgId: `inv-run-${++n}`,
      });
      await app.services.router.routeMessage(message);
      const runner0 = fakeRunners[0];
      if (!runner0) throw new Error("러너 없음");
      await vi.waitFor(() =>
        expect(runner0.runStarts.some((s) => s.deliver.conversationId === t.conversationId)).toBe(true),
      );
      const start = runner0.runStarts.find((s) => s.deliver.conversationId === t.conversationId);
      expect(start?.agent).toMatchObject({ model: "haiku", effort: "low" });
    });

    it("내보내면 목록에서 빠지고 설정 행은 남는다 — 다시 초대하면 그 값이 돌아온다", async () => {
      const t = await invitedSetup();
      expect((await patch(owner, t.conversationId, t.guest.id, { model: "opus" })).statusCode).toBe(200);
      const headers = { cookie: owner };
      const kicked = await app.fastify.inject({
        method: "DELETE",
        url: `/api/v1/conversations/${t.conversationId}/agents/${t.guest.id}`,
        headers,
      });
      expect(kicked.statusCode).toBe(200);
      expect((await settingsOf(owner, t.conversationId)).map((s) => s.agentId)).toEqual([t.agent.id]);
      expect((await patch(owner, t.conversationId, t.guest.id, { model: "haiku" })).statusCode).toBe(404);
      await app.fastify.inject({
        method: "POST",
        url: `/api/v1/conversations/${t.conversationId}/agents`,
        headers,
        payload: { agentId: t.guest.id },
      });
      expect((await settingsOf(owner, t.conversationId)).find((s) => s.agentId === t.guest.id)?.model).toBe(
        "opus",
      );
    });
  });

  it("저장하면 그 채널 룸에 conversation.agent_settings 하나", async () => {
    const { channel, conversationId, agent } = await setup();
    const socket = await connectWire(app, owner);
    sockets.push(socket);
    expect((await socket.emitWithAck("channel.subscribe", { channelId: channel.id })).ok).toBe(true);
    const seen: unknown[] = [];
    socket.on("conversation.agent_settings", (p) => seen.push(p));
    const got = waitFor(socket, "conversation.agent_settings");
    expect((await patch(mia.cookie, conversationId, agent.id, { model: "opus" })).statusCode).toBe(200);
    expect(await got).toMatchObject({
      channelId: channel.id,
      conversationId,
      settings: {
        agentId: agent.id,
        model: "opus",
        effort: null,
        permissionMode: null,
        contextPercent: null,
        ceiling: "acceptEdits",
        context: null,
        models: [],
      },
    });
    // 같은 틱의 덤 이벤트가 없는지 — 응답 뒤에 한 번 더 기다려 본다
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toHaveLength(1);
  });

  describe("컨텍스트 % [S7·S9]", () => {
    const run = async (
      fx: Awaited<ReturnType<typeof setup>>,
      usage: object | null,
      createdAt: Date,
      threadRootId?: string,
    ) => {
      const root = await createUserMessage(app.db, app.bus, {
        conversationId: fx.conversationId,
        authorId: app.ownerUserId,
        bodyMd: "질문",
        clientMsgId: `cx-${++n}`,
      });
      const row = await insertRun(app.db, {
        channelId: fx.channel.id,
        conversationId: fx.conversationId,
        agentId: fx.agent.id,
        triggerKind: "mention",
        triggerMessageId: root.id,
        rootMessageId: root.id,
        relayDepth: 0,
        sessionKey: `k-${n}`,
        connectionId: runner.open,
        createdAt,
        ...(threadRootId === undefined ? {} : { threadRootId }),
      });
      if (usage !== null) await app.db.update(runs).set({ usage }).where(eq(runs.id, row.id));
      return root;
    };

    it("실행이 없으면 null, 마지막 실행의 contextTokens/contextWindow 로 반올림 — 스레드 질의는 그 스레드 런만 [Review Focus 5]", async () => {
      const fx = await setup();
      expect((await settingsOf(owner, fx.conversationId))[0]?.contextPercent).toBeNull();
      const t = Date.parse("2026-11-11T00:00:00Z");
      const root = await run(fx, { contextTokens: 10_000, contextWindow: 100_000 }, new Date(t));
      await run(fx, { contextTokens: 42_000, contextWindow: 100_000 }, new Date(t + 1000));
      expect((await settingsOf(owner, fx.conversationId))[0]?.contextPercent).toBe(42);
      // 스레드에 실행이 없으면 「—」(null) — 대화 런의 값을 빌리지 않는다
      expect(
        (await settingsOf(owner, fx.conversationId, `?threadRootId=${root.id}`))[0]?.contextPercent,
      ).toBeNull();
      await run(fx, { contextTokens: 155_555, contextWindow: 200_000 }, new Date(t + 2000), root.id);
      expect(
        (await settingsOf(owner, fx.conversationId, `?threadRootId=${root.id}`))[0]?.contextPercent,
      ).toBe(78);
      // 스레드 런은 대화 세션 값에 섞이지 않는다
      expect((await settingsOf(owner, fx.conversationId))[0]?.contextPercent).toBe(42);
    });
  });

  describe("컨텍스트 세부·모델 목록 [작성기 칩 스펙 5.3]", () => {
    const BREAKDOWN: RunnerContextBreakdown = {
      model: "claude-opus-5-5",
      totalTokens: 250_000,
      maxTokens: 1_000_000,
      percentage: 25,
      categories: [
        { name: "Messages", tokens: 250_000, kind: "used" },
        { name: "Free space", tokens: 717_000, kind: "free" },
        { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
      ],
    };
    const ceilingsOf = async (token: string, channelId: string) => {
      const res = await call(token, "GET", `/api/v1/channels/${channelId}/agent-ceilings`);
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { ceilings: Array<{ agentId: string; models: RunnerModelOption[] }> }).ceilings;
    };

    it("GET agent-settings returns context and models", async () => {
      const fx = await setup(runner.models);
      const root = await createUserMessage(app.db, app.bus, {
        conversationId: fx.conversationId,
        authorId: app.ownerUserId,
        bodyMd: "질문",
        clientMsgId: `cb-${++n}`,
      });
      const row = await insertRun(app.db, {
        channelId: fx.channel.id,
        conversationId: fx.conversationId,
        agentId: fx.agent.id,
        triggerKind: "mention",
        triggerMessageId: root.id,
        rootMessageId: root.id,
        relayDepth: 0,
        sessionKey: `k-${n}`,
        connectionId: runner.models,
        createdAt: new Date(),
      });
      // 1M 창 — 옛 계산(contextTokens/contextWindow)이면 5, 세부의 percentage 는 25
      await app.db
        .update(runs)
        .set({ usage: { contextTokens: 50_000, contextWindow: 1_000_000, contextBreakdown: BREAKDOWN } })
        .where(eq(runs.id, row.id));
      const [got] = await settingsOf(owner, fx.conversationId);
      expect(got).toMatchObject({
        agentId: fx.agent.id,
        contextPercent: 25,
        context: BREAKDOWN,
        models: MODELS,
      });
    });

    it("member gets models of another owner's runner", async () => {
      const fx = await setup(runner.models);
      expect((await settingsOf(noah.cookie, fx.conversationId))[0]?.models).toEqual(MODELS);
      expect(await ceilingsOf(noah.cookie, fx.channel.id)).toMatchObject([
        { agentId: fx.agent.id, ceiling: "acceptEdits", models: MODELS },
      ]);
    });

    it("default 줄의 resolvedLabel 을 그대로 싣고, 그 필드가 없는 옛 러너의 목록도 그대로 [채널 UI·권한 모드 스펙 2장]", async () => {
      const fx = await setup(runner.labeled);
      expect((await settingsOf(noah.cookie, fx.conversationId))[0]?.models).toEqual(LABELED);
      expect(await ceilingsOf(noah.cookie, fx.channel.id)).toMatchObject([
        { agentId: fx.agent.id, ceiling: "acceptEdits", models: LABELED },
      ]);
      const old = await setup(runner.models);
      const [got] = await settingsOf(owner, old.conversationId);
      expect(got?.models).toEqual(MODELS);
      expect(got?.models[0]).not.toHaveProperty("resolvedLabel");
    });

    it("disconnected runner → models []", async () => {
      const issued = await issueRunnerToken(app.db, app.workspaceId, "never", null);
      const fx = await setup(issued.record.id);
      const [got] = await settingsOf(owner, fx.conversationId);
      expect(got).toMatchObject({ ceiling: null, models: [], context: null, contextPercent: null });
      // 옛 러너(목록을 알리지 않음)도 빈 목록
      const old = await setup(runner.open);
      expect((await settingsOf(owner, old.conversationId))[0]?.models).toEqual([]);
    });

    it("agent-ceilings returns models", async () => {
      const fx = await setup(runner.models);
      const other = (
        await createRunnerAgentForTest(app.db, {
          workspaceId: app.workspaceId,
          handle: `am${++n}`,
          runnerTokenId: runner.open,
        })
      ).agent;
      await addMember(app.db, fx.channel.id, { memberType: "agent", memberId: other.id }, app.logger);
      expect(await ceilingsOf(owner, fx.channel.id)).toMatchObject([
        { agentId: fx.agent.id, ceiling: "acceptEdits", models: MODELS },
        { agentId: other.id, ceiling: "acceptEdits", models: [] },
      ]);
    });
  });

  describe("새 세션 첫 글의 agentSettings [S11]", () => {
    const wire = async (token: string, channelId: string) => {
      const socket = await connectWire(app, token);
      sockets.push(socket);
      expect((await socket.emitWithAck("channel.subscribe", { channelId })).ok).toBe(true);
      return socket;
    };
    const first = (
      socket: WireClient,
      channelId: string,
      agentSettings: AgentSettingsEntry[],
      clientMsgId = `f-${++n}`,
    ) =>
      socket.emitWithAck("message.send", {
        channelId,
        clientMsgId,
        bodyMd: "새 세션",
        newConversation: {},
        agentSettings,
      });
    const rowsOf = async (agentId: string) =>
      app.db.select().from(conversationAgentSettings).where(eq(conversationAgentSettings.agentId, agentId));
    const conversationsOf = async (channelId: string) =>
      app.db.select().from(conversations).where(eq(conversations.channelId, channelId));

    it("대화와 설정 행이 같이 생긴다 — 응답 세션의 GET 이 그 값", async () => {
      const { channel, agent } = await setup();
      const socket = await wire(mia.cookie, channel.id);
      const res = await first(socket, channel.id, [
        { agentId: agent.id, model: "opus", permissionMode: "plan" },
      ]);
      if (!res.ok) throw new Error(res.error.code);
      const conversation = res.data.conversation as Conversation;
      expect(await rowsOf(agent.id)).toMatchObject([
        {
          conversationId: conversation.id,
          model: "opus",
          effort: null,
          permissionMode: "plan",
          updatedBy: mia.id,
        },
      ]);
      expect((await settingsOf(mia.cookie, conversation.id))[0]).toMatchObject({
        model: "opus",
        permissionMode: "plan",
      });
    });

    it("첫 글이 부른 실행의 run.start.agent 가 그 글의 agentSettings 값이다 [리뷰 건 3]", async () => {
      const { channel, agent } = await setup();
      const socket = await wire(mia.cookie, channel.id);
      const res = await socket.emitWithAck("message.send", {
        channelId: channel.id,
        clientMsgId: `run-${++n}`,
        bodyMd: `@${agent.handle} 새 세션`,
        newConversation: {},
        agentSettings: [{ agentId: agent.id, model: "opus", effort: "max", permissionMode: "plan" }],
      });
      if (!res.ok) throw new Error(res.error.code);
      const conversationId = (res.data.conversation as Conversation).id;
      const runner0 = fakeRunners[0];
      if (!runner0) throw new Error("러너 없음");
      await vi.waitFor(() =>
        expect(runner0.runStarts.some((s) => s.deliver.conversationId === conversationId)).toBe(true),
      );
      const start = runner0.runStarts.find((s) => s.deliver.conversationId === conversationId);
      expect(start?.agent).toMatchObject({ model: "opus", effort: "max", permissionMode: "plan" });
    });

    it("member 의 acceptEdits 는 글 전체를 거절한다 — 대화도 메시지도 설정 행도 없다 [Review Focus 1]", async () => {
      const { channel, agent } = await setup();
      const socket = await wire(mia.cookie, channel.id);
      const before = (await conversationsOf(channel.id)).length;
      const res = await first(socket, channel.id, [{ agentId: agent.id, permissionMode: "acceptEdits" }]);
      expect(res).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
      expect(await conversationsOf(channel.id)).toHaveLength(before);
      expect(await rowsOf(agent.id)).toEqual([]);
    });

    it("둘째 항목만 어겨도(상한 위) 첫째도 남지 않는다", async () => {
      const { channel, agent } = await setup();
      const { agent: low } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `low${++n}`,
        runnerTokenId: runner.low,
      });
      await addMember(app.db, channel.id, { memberType: "agent", memberId: low.id }, app.logger);
      const socket = await wire(admin.cookie, channel.id);
      const res = await first(socket, channel.id, [
        { agentId: agent.id, model: "opus" },
        { agentId: low.id, permissionMode: "acceptEdits" },
      ]);
      expect(res).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
      expect(await rowsOf(agent.id)).toEqual([]);
      expect(await rowsOf(low.id)).toEqual([]);
    });

    it("같은 clientMsgId 재전송에 다른 값을 실어도 첫 전송의 값이 남는다 [Review Focus 2]", async () => {
      const { channel, agent } = await setup();
      const socket = await wire(mia.cookie, channel.id);
      const a = await first(socket, channel.id, [{ agentId: agent.id, model: "opus" }], `re-${++n}`);
      const b = await first(
        socket,
        channel.id,
        [{ agentId: agent.id, model: "haiku", effort: "max" }],
        `re-${n}`,
      );
      if (!a.ok || !b.ok) throw new Error("ack 실패");
      expect(b.data.conversation?.id).toBe(a.data.conversation?.id);
      expect(await rowsOf(agent.id)).toMatchObject([{ model: "opus", effort: null }]);
    });

    it("채널 멤버가 아닌 에이전트 id 는 VALIDATION — 대화가 생기지 않는다", async () => {
      const { channel } = await setup();
      const outside = (await setup()).agent;
      const socket = await wire(mia.cookie, channel.id);
      const before = (await conversationsOf(channel.id)).length;
      const res = await first(socket, channel.id, [{ agentId: outside.id, model: "opus" }]);
      expect(res).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
      expect(await conversationsOf(channel.id)).toHaveLength(before);
      expect(
        await app.db
          .select()
          .from(conversationAgentSettings)
          .where(and(eq(conversationAgentSettings.agentId, outside.id))),
      ).toEqual([]);
    });

    it("conversationId 와 함께 오면 계약이 거절한다(VALIDATION)", async () => {
      const { channel, agent, conversationId } = await setup();
      const socket = await wire(mia.cookie, channel.id);
      const res = await socket.emitWithAck("message.send", {
        channelId: channel.id,
        clientMsgId: `c-${++n}`,
        bodyMd: "x",
        conversationId,
        agentSettings: [{ agentId: agent.id, model: "opus" }],
      });
      expect(res).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    });
  });
});
