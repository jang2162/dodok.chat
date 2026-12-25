import { mapAsync } from "../src/async";
import { FAKE_GATEWAY_ID, insertGateway } from "./helpers/gateways";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  type Agent,
  ComponentsV1,
  dodokSessionKey,
  type Message,
  messageLinkPath,
  type RelayPolicy,
  type Run,
} from "@dodok/shared";
import { asc, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { Logger } from "../src/logger";
import { createAgent, updateAgent } from "../src/modules/agents/service";
import { addMember, createChannel, updateAgentMember, updateChannel } from "../src/modules/channels/service";
import { createAgentMessage, createUserMessage, listMessages } from "../src/modules/messages/service";
import { createRunGate } from "../src/modules/ops/budget";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { computeRelayHash, type RunPlan } from "../src/modules/router/decide";
import { createRouter } from "../src/modules/router/service";
import type { EnqueueTrigger } from "../src/modules/runs/orchestrator";
import { getRun, insertRun, listOpenRuns } from "../src/modules/runs/store";
import { ServerBus } from "../src/realtime/bus";
import { createAdapterRegistry } from "../src/adapters/registry";
import { createServices } from "../src/wiring";
import { memberships, runs as runsTable } from "../src/db/schema.sqlite";
import { newTestDb } from "./helpers/db";
import {
  channelConversation,
  createRunnerAgentForTest,
  seedConversation,
  seedWorkspace,
} from "./helpers/seed";
import { insertInvite } from "../src/modules/conversations/invited-agents";
import { listOpenDelegations } from "../src/modules/delegations/store";
import { insertSubsession } from "../src/modules/subsessions/store";

const CONTINUE_COMPONENTS = {
  blocks: [
    {
      type: "actions",
      items: [{ type: "button", id: "continue_relay", label: "이어가기", style: "primary" }],
    },
  ],
};

async function setup(relayPolicy?: z.input<typeof RelayPolicy>) {
  const db = newTestDb();
  const bus = new ServerBus();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const { workspaceId, userId } = seedWorkspace(db, { userHandle: "jang" });
  insertGateway(db, workspaceId);
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "general", relayPolicy });
  const member = async (handle: string): Promise<Agent> => {
    const agent = await createAgent(db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId,
      providerAgentId: handle,
      handle,
      name: handle.toUpperCase(),
    });
    await addMember(db, channel.id, { memberType: "agent", memberId: agent.id }, logger);
    return agent;
  };
  const dev = await member("dev");
  const fin = await member("fin");
  const ops = await member("ops");
  const enqueue = vi.fn(
    async (plan: RunPlan & { channelId: string; conversationId: string }, _trigger: EnqueueTrigger) =>
      ({ id: uuid(), ...plan }) as Run,
  );
  const router = createRouter({ db, bus, logger, enqueue });
  const created: Message[] = [];
  bus.on("message.created", (p) => created.push(p.message));

  let n = 0;
  const human = async (bodyMd: string) =>
    createUserMessage(db, bus, {
      conversationId: await channelConversation(db, channel.id),
      authorId: userId,
      bodyMd,
      clientMsgId: `c${++n}`,
    });
  const runOf = async (
    agent: Agent,
    over: { relayDepth?: number; rootMessageId?: string; relayHash?: string } = {},
  ) =>
    insertRun(db, {
      channelId: channel.id,
      conversationId: await channelConversation(db, channel.id),
      agentId: agent.id,
      triggerKind: "mention",
      rootMessageId: over.rootMessageId ?? uuid(),
      relayDepth: over.relayDepth ?? 0,
      relayHash: over.relayHash,
      sessionKey: `agent:${agent.providerAgentId}:dodok:channel:${await channelConversation(db, channel.id)}`,
      createdAt: new Date(),
    });
  const said = async (agent: Agent, run: Run | undefined, bodyMd: string) =>
    createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channel.id),
      agentId: agent.id,
      runId: run?.id,
      externalId: `out-${++n}`,
      bodyMd,
    });
  const systemMessages = () => created.filter((m) => m.kind === "system");
  return {
    db,
    bus,
    logger,
    workspaceId,
    userId,
    channel,
    dev,
    fin,
    ops,
    enqueue,
    router,
    human,
    runOf,
    said,
    systemMessages,
  };
}

/** setup 의 enqueue 대역 앞에 실제 관문을 둔 라우터 */
function gatedRouter(t: Awaited<ReturnType<typeof setup>>) {
  const ops = { record: vi.fn(async () => null) };
  const gate = createRunGate({ db: t.db, bus: t.bus, ops, workspaceId: t.workspaceId, enqueue: t.enqueue });
  return createRouter({ db: t.db, bus: t.bus, logger: t.logger, enqueue: gate.enqueue });
}

describe("router service", () => {
  it("사람 메시지 @dev → enqueue 1(mention, depth 0, rootMessageId = 그 메시지)", async () => {
    const t = await setup();
    const message = await t.human("@dev 안녕");
    await t.router.routeMessage(message);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.enqueue).toHaveBeenCalledWith(
      {
        agentId: t.dev.id,
        channelId: t.channel.id,
        conversationId: await channelConversation(t.db, t.channel.id),
        triggerKind: "mention",
        rootMessageId: message.id,
        relayDepth: 0,
      },
      { message },
    );
    expect(t.systemMessages()).toEqual([]);
  });

  it("사람 메시지의 대상은 순서대로 enqueue 하고, enabled=false 에이전트는 빠진다(시스템 메시지 없음)", async () => {
    const t = await setup();
    await updateAgent(t.db, t.fin.id, { enabled: false });
    const message = await t.human("@fin @ops @dev 같이 봐줘");
    await t.router.routeMessage(message);
    expect(t.enqueue.mock.calls.map(([plan]) => plan.agentId)).toEqual([t.ops.id, t.dev.id]);
    expect(t.systemMessages()).toEqual([]);
  });

  it("에이전트(dev) 메시지 @fin → enqueue(relay, depth 1, rootMessageId 유지, relayHash)", async () => {
    const t = await setup();
    const root = uuid();
    const run = await t.runOf(t.dev, { relayDepth: 0, rootMessageId: root });
    const message = await t.said(t.dev, run, "@fin 이거 계산해줘");
    await t.router.routeMessage(message);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.enqueue).toHaveBeenCalledWith(
      {
        agentId: t.fin.id,
        channelId: t.channel.id,
        conversationId: await channelConversation(t.db, t.channel.id),
        triggerKind: "relay",
        rootMessageId: root,
        relayDepth: 1,
        relayHash: computeRelayHash(t.dev.id, t.fin.id, message.bodyMd),
      },
      { message },
    );
  });

  it("depth 초과 → relay_limit 시스템 메시지 + continue_relay 버튼 + systemMeta.relay", async () => {
    const t = await setup({ maxRelayTurns: 2 });
    const root = uuid();
    const run = await t.runOf(t.dev, { relayDepth: 2, rootMessageId: root });
    await t.router.routeMessage(await t.said(t.dev, run, "@fin 계속"));

    expect(t.enqueue).not.toHaveBeenCalled();
    const [system, ...rest] = t.systemMessages();
    expect(rest).toEqual([]);
    expect(system).toMatchObject({
      channelId: t.channel.id,
      kind: "system",
      authorType: "system",
      bodyMd: "릴레이 한도(2턴)에 도달했습니다. 계속하려면 사람이 멘션하거나 이어가기를 누르세요.",
      systemMeta: {
        kind: "relay_limit",
        relay: { fromAgentId: t.dev.id, toAgentId: t.fin.id, sourceRunId: run.id, rootMessageId: root },
      },
      componentState: { consumed: [] },
    });
    const parsed = ComponentsV1.parse(CONTINUE_COMPONENTS);
    expect(system?.components).toEqual({ ...parsed, id: expect.stringMatching(/^cmp_/) });
    expect(system?.components?.reusable).toBe(false);
  });

  it("같은 본문 반복(repeat) → relay_limit(계약 5.2 규칙 3) + 이어가기 버튼", async () => {
    const t = await setup();
    const root = uuid();
    const body = "@fin 다시 확인";
    const first = await t.runOf(t.dev, { rootMessageId: root });
    const probe = await t.said(t.dev, first, body);
    await t.runOf(t.fin, {
      rootMessageId: root,
      relayHash: computeRelayHash(t.dev.id, t.fin.id, probe.bodyMd),
    });

    const again = await t.runOf(t.dev, { rootMessageId: root, relayDepth: 1 });
    await t.router.routeMessage(await t.said(t.dev, again, body));

    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.systemMessages()).toEqual([
      expect.objectContaining({
        bodyMd:
          "같은 내용의 릴레이가 반복되어 중지했습니다. 계속하려면 사람이 멘션하거나 이어가기를 누르세요.",
        systemMeta: {
          kind: "relay_limit",
          relay: { fromAgentId: t.dev.id, toAgentId: t.fin.id, sourceRunId: again.id, rootMessageId: root },
        },
        components: expect.objectContaining({ blocks: ComponentsV1.parse(CONTINUE_COMPONENTS).blocks }),
      }),
    ]);
  });

  it("allowPairs 제한 → relay_denied(버튼 없음), 같은 사유의 여러 대상은 한 메시지에 핸들을 나열", async () => {
    const t = await setup({ allowPairs: [{ from: uuid(), to: uuid() }] });
    const root = uuid();
    const run = await t.runOf(t.dev, { rootMessageId: root });
    await t.router.routeMessage(await t.said(t.dev, run, "@fin @ops 둘 다 봐줘"));

    expect(t.enqueue).not.toHaveBeenCalled();
    const systems = t.systemMessages();
    expect(systems).toHaveLength(1);
    expect(systems[0]).toMatchObject({
      bodyMd: "@dev 는 @fin, @ops 를 부를 수 없습니다(허용 목록 밖)",
      systemMeta: {
        kind: "relay_denied",
        relay: { fromAgentId: t.dev.id, toAgentId: t.fin.id, sourceRunId: run.id, rootMessageId: root },
      },
    });
    expect(systems[0]?.components).toBeUndefined();
    expect(systems[0]?.componentState).toBeUndefined();
  });

  it("에이전트 메시지의 비활성 대상 → relay_denied(disabled), 사유가 다르면 메시지도 따로, 통과한 대상은 enqueue", async () => {
    const t = await setup();
    await updateAgent(t.db, t.fin.id, { enabled: false });
    const run = await t.runOf(t.dev);
    await t.router.routeMessage(await t.said(t.dev, run, "@fin @ops 부탁"));
    expect(t.enqueue.mock.calls.map(([plan]) => plan.agentId)).toEqual([t.ops.id]);
    expect(t.systemMessages()).toEqual([
      expect.objectContaining({
        bodyMd: "@fin 은 비활성 상태입니다",
        systemMeta: expect.objectContaining({
          kind: "relay_denied",
          relay: expect.objectContaining({ toAgentId: t.fin.id }),
        }),
      }),
    ]);
  });

  it("사유가 다른 차단은 사유마다 시스템 메시지 하나씩(차단 순서대로)", async () => {
    const t = await setup({ maxRelayTurns: 1 });
    await updateAgent(t.db, t.fin.id, { enabled: false });
    const run = await t.runOf(t.dev, { relayDepth: 1 });
    await t.router.routeMessage(await t.said(t.dev, run, "@fin @ops 부탁"));
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.systemMessages().map((m) => [m.systemMeta?.kind, m.systemMeta?.relay?.toAgentId])).toEqual([
      ["relay_denied", t.fin.id],
      ["relay_limit", t.ops.id],
    ]);
  });

  it("릴레이가 채널 한도에 막히면 관문의 run_limit 한 줄 — relay_denied 는 없다", async () => {
    const t = await setup({ dailyRunLimit: 1 });
    const router = gatedRouter(t);
    const run = await t.runOf(t.dev); // 오늘 런 1개
    await router.routeMessage(await t.said(t.dev, run, "@fin 하나 더"));
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.systemMessages().map((m) => [m.bodyMd, m.systemMeta])).toEqual([
      [
        "이 채널의 오늘 실행 한도(1)에 도달했습니다. 내일 0시부터 다시 실행할 수 있습니다",
        { kind: "run_limit", limit: { scope: "channel", limit: 1 } },
      ],
    ]);
  });

  it("사람 멘션·자동 응답이 워크스페이스 한도에 막히면 런 0 · 메시지는 저장 · 시스템 메시지 1", async () => {
    const t = await setup();
    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: 1 });
    await updateAgentMember(t.db, t.channel.id, t.fin.id, { autoRespond: true }, t.logger);
    const router = gatedRouter(t);
    await t.runOf(t.dev); // 오늘 런 1개

    const mention = await t.human("@dev 안녕");
    await router.routeMessage(mention);
    const plain = await t.human("아무나");
    await router.routeMessage(plain);

    expect(t.enqueue).not.toHaveBeenCalled();
    expect((await listMessages(t.db, t.channel.id, { limit: 50 })).messages.map((m) => m.id)).toEqual(
      expect.arrayContaining([mention.id, plain.id]),
    );
    expect(t.systemMessages().map((m) => m.bodyMd)).toEqual([
      "오늘 실행 한도(1)에 도달했습니다. 내일 0시부터 다시 실행할 수 있습니다",
    ]);
  });

  it("시스템 메시지는 무시, 런이 없는 에이전트 메시지는 릴레이하지 않고 warn", async () => {
    const t = await setup();
    await t.router.routeMessage({ ...(await t.human("@dev 무시")), kind: "system", authorType: "system" });
    expect(t.enqueue).not.toHaveBeenCalled();

    const runless = await t.said(t.dev, undefined, "@fin 런 없음");
    await t.router.routeMessage(runless);
    const missing = { ...(await t.said(t.dev, undefined, "@fin 없는 런")), runId: uuid() };
    await t.router.routeMessage(missing);

    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.systemMessages()).toEqual([]);
    expect(t.logger.warn).toHaveBeenCalledTimes(2);
    expect(t.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: runless.id }),
      expect.any(String),
    );
    expect(t.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: missing.id, runId: missing.runId }),
      expect.any(String),
    );
  });

  it("한 대상의 enqueue 가 실패해도 다음 대상은 enqueue 하고 오류는 로그", async () => {
    const t = await setup();
    t.enqueue.mockRejectedValueOnce(new Error("boom"));
    const message = await t.human("@dev @fin 둘 다");
    await t.router.routeMessage(message);
    expect(t.enqueue.mock.calls.map(([plan]) => plan.agentId)).toEqual([t.dev.id, t.fin.id]);
    expect(t.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: message.id, agentId: t.dev.id }),
      expect.any(String),
    );
  });
});

describe("router service — 스레드", () => {
  async function threadSetup(relayPolicy?: z.input<typeof RelayPolicy>) {
    const t = await setup(relayPolicy);
    let n = 0;
    const reply = async (rootId: string, bodyMd: string) =>
      createUserMessage(t.db, t.bus, {
        conversationId: await channelConversation(t.db, t.channel.id),
        authorId: t.userId,
        bodyMd,
        clientMsgId: `t${++n}`,
        threadRootId: rootId,
      });
    const agentReply = async (agent: Agent, run: Run, rootId: string, bodyMd: string) =>
      createAgentMessage(t.db, t.bus, {
        conversationId: await channelConversation(t.db, t.channel.id),
        agentId: agent.id,
        runId: run.id,
        externalId: `tr-${++n}`,
        bodyMd,
        threadRootId: rootId,
      });
    return { ...t, reply, agentReply };
  }

  it("스레드 답글 @dev → 그 스레드의 mention 런(임시 건너뛰기 없음)", async () => {
    const t = await threadSetup();
    const root = await t.human("루트");
    const message = await t.reply(root.id, "@dev 봐줘");
    await t.router.routeMessage(message);
    expect(t.enqueue).toHaveBeenCalledWith(
      {
        agentId: t.dev.id,
        channelId: t.channel.id,
        conversationId: await channelConversation(t.db, t.channel.id),
        triggerKind: "mention",
        rootMessageId: message.id,
        relayDepth: 0,
        threadRootId: root.id,
      },
      { message },
    );
    expect(t.logger.warn).not.toHaveBeenCalled();
  });

  it("멘션 없는 스레드 답글 — 루트가 에이전트 메시지면 그 에이전트", async () => {
    const t = await threadSetup();
    await updateAgentMember(t.db, t.channel.id, t.dev.id, { autoRespond: true }, t.logger);
    const root = await t.said(t.fin, await t.runOf(t.fin), "에이전트 루트");
    await t.router.routeMessage(await t.reply(root.id, "이어서 질문"));
    expect(t.enqueue.mock.calls.map(([plan]) => [plan.agentId, plan.triggerKind, plan.threadRootId])).toEqual(
      [[t.fin.id, "auto_respond", root.id]],
    );
  });

  it("스레드 안 릴레이 차단(한도) 알림은 그 스레드에 남는다", async () => {
    const t = await threadSetup({ maxRelayTurns: 1 });
    const root = await t.human("루트");
    const run = { ...(await t.runOf(t.dev, { relayDepth: 1 })), threadRootId: root.id };
    await t.router.routeMessage(await t.agentReply(t.dev, run, root.id, "@fin 부탁"));
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.systemMessages().map((m) => [m.systemMeta?.kind, m.threadRootId])).toEqual([
      ["relay_limit", root.id],
    ]);
  });

  it("스레드 런이 한도에 막히면 run_limit 알림도 그 스레드에", async () => {
    const t = await threadSetup({ dailyRunLimit: 1 });
    const router = gatedRouter(t);
    await t.runOf(t.dev);
    const root = await t.human("루트");
    await router.routeMessage(await t.reply(root.id, "@dev 하나 더"));
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.systemMessages().map((m) => [m.systemMeta?.kind, m.threadRootId])).toEqual([
      ["run_limit", root.id],
    ]);
  });
});

describe("router service — 세션에 초대한 에이전트 [세션 에이전트 초대 스펙 5.2]", () => {
  /** 세션 A 에만 guest(채널 밖 에이전트)를 초대한다. B 는 같은 채널의 다른 세션 */
  async function inviteSetup(relayPolicy?: z.input<typeof RelayPolicy>) {
    const t = await setup(relayPolicy);
    const guest = await createAgent(t.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: t.workspaceId,
      providerAgentId: "guest",
      handle: "guest",
      name: "GUEST",
    });
    const sessionA = await channelConversation(t.db, t.channel.id);
    const sessionB = await seedConversation(t.db, t.channel.id);
    await insertInvite(t.db, { conversationId: sessionA, agentId: guest.id, invitedBy: t.userId });
    let n = 0;
    const humanIn = async (conversationId: string, bodyMd: string) =>
      createUserMessage(t.db, t.bus, { conversationId, authorId: t.userId, bodyMd, clientMsgId: `i${++n}` });
    const runIn = async (conversationId: string, agent: Agent) =>
      insertRun(t.db, {
        channelId: t.channel.id,
        conversationId,
        agentId: agent.id,
        triggerKind: "mention",
        rootMessageId: uuid(),
        relayDepth: 0,
        sessionKey: `agent:${agent.providerAgentId}:dodok:channel:${conversationId}`,
        createdAt: new Date(),
      });
    const saidIn = async (conversationId: string, agent: Agent, run: Run, bodyMd: string) =>
      createAgentMessage(t.db, t.bus, {
        conversationId,
        agentId: agent.id,
        runId: run.id,
        externalId: `io-${++n}`,
        bodyMd,
      });
    return { ...t, guest, sessionA, sessionB, humanIn, runIn, saidIn };
  }

  it("세션 A 에서 @guest → 멘션 토큰이 되고 guest 의 mention 런", async () => {
    const t = await inviteSetup();
    const message = await t.humanIn(t.sessionA, "@guest 봐 줘");
    expect(message.mentions.agents).toEqual([t.guest.id]);
    await t.router.routeMessage(message);
    expect(
      t.enqueue.mock.calls.map(([plan]) => [plan.agentId, plan.conversationId, plan.triggerKind]),
    ).toEqual([[t.guest.id, t.sessionA, "mention"]]);
  });

  it("같은 채널의 세션 B 에서 @guest 는 토큰이 되지 않고 런도 없다 [Review Focus 1]", async () => {
    const t = await inviteSetup();
    const message = await t.humanIn(t.sessionB, "@guest 봐 줘");
    expect(message.mentions.agents).toEqual([]);
    await t.router.routeMessage(message);
    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it("세션 A 의 dev 글 @guest → 릴레이, guest 글 @dev → 릴레이 — 허용 목록이 그 쌍을 몰라도 [Review Focus 5]", async () => {
    const t = await inviteSetup();
    await updateChannel(t.db, t.channel.id, {
      relayPolicy: { maxRelayTurns: 4, allowPairs: [{ from: t.fin.id, to: t.ops.id }] },
    });
    const devRun = await t.runIn(t.sessionA, t.dev);
    await t.router.routeMessage(await t.saidIn(t.sessionA, t.dev, devRun, "@guest 이어서"));
    const guestRun = await t.runIn(t.sessionA, t.guest);
    await t.router.routeMessage(await t.saidIn(t.sessionA, t.guest, guestRun, "@dev 돌려줄게"));
    const opsRun = await t.runIn(t.sessionA, t.ops);
    await t.router.routeMessage(await t.saidIn(t.sessionA, t.ops, opsRun, "@dev 이건 안 된다"));
    expect(t.enqueue.mock.calls.map(([plan]) => [plan.agentId, plan.triggerKind])).toEqual([
      [t.guest.id, "relay"],
      [t.dev.id, "relay"],
    ]);
    expect(t.systemMessages().map((m) => m.bodyMd)).toEqual([expect.stringContaining("허용 목록 밖")]);
  });

  it("세션 B 의 dev 글 @guest 는 토큰이 되지 않아 릴레이가 없다 [Review Focus 1]", async () => {
    const t = await inviteSetup();
    const devRun = await t.runIn(t.sessionB, t.dev);
    const message = await t.saidIn(t.sessionB, t.dev, devRun, "@guest 이어서");
    expect(message.mentions.agents).toEqual([]);
    await t.router.routeMessage(message);
    expect(t.enqueue).not.toHaveBeenCalled();
  });
});

describe("createServices — 라우터·오케스트레이터 상호 참조", () => {
  async function boot(opts: { appOrigin?: string } = {}) {
    const t = await setup();
    const adapter = new FakeAdapter();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() };
    const services = await createServices({
      db: t.db,
      bus: t.bus,
      logger: logger as unknown as Logger,
      registry: createAdapterRegistry([adapter]),
      workspaceId: t.workspaceId,
      ...opts,
    });
    return { ...t, adapter, services };
  }

  it("사람 메시지 → 라우터 → 오케스트레이터 → adapter.send, 정본의 @멘션 → 릴레이 런 send", async () => {
    const t = await boot();
    try {
      const message = await t.human("@dev 시작");
      await t.services.router.routeMessage(message);
      expect(t.adapter.calls.send).toHaveLength(1);
      const first = t.adapter.calls.send[0];
      expect(first).toMatchObject({ kind: "message", agentId: "dev", channelId: t.channel.id });
      const devRun = await getRun(t.db, first?.runId ?? "");
      expect(devRun).toMatchObject({ triggerKind: "mention", relayDepth: 0, rootMessageId: message.id });

      await t.services.orchestrator.onCanonical(
        {
          outboundId: "out-dev-1",
          conversationId: await channelConversation(t.db, t.channel.id),
          agentId: "dev",
          sessionKey: devRun?.sessionKey ?? "",
          runId: devRun?.id,
          text: "@fin 이어서 부탁",
          attachmentIds: [],
          ts: new Date().toISOString(),
        },
        "openclaw",
        FAKE_GATEWAY_ID,
      );
      await vi.waitFor(() => expect(t.adapter.calls.send).toHaveLength(2));
      const relay = t.adapter.calls.send[1];
      expect(relay).toMatchObject({ kind: "message", agentId: "fin" });
      expect(await getRun(t.db, relay?.runId ?? "")).toMatchObject({
        agentId: t.fin.id,
        triggerKind: "relay",
        relayDepth: 1,
        rootMessageId: message.id,
      });
      expect((await t.services.runs.activeRuns(t.channel.id)).map((r) => r.id)).toEqual(
        (await listOpenRuns(t.db, { workspaceId: t.workspaceId })).map((r) => r.id),
      );
    } finally {
      await t.services.orchestrator.stop();
    }
  });
  it("appOrigin 을 주면 트리거 글의 메시지 링크가 send 의 context.linkedMessages 로 실리고, 없으면 키가 없다(메시지 링크 스펙)", async () => {
    const origin = "https://app.test";
    for (const appOrigin of [origin, undefined]) {
      const t = await boot(appOrigin === undefined ? {} : { appOrigin });
      try {
        const target = await t.human("링크할 글");
        const link = `${origin}${messageLinkPath({ channelId: target.channelId, conversationId: target.conversationId, messageId: target.id })}`;
        await t.services.router.routeMessage(await t.human(`@dev ${link} 봐 줘`));
        expect(t.adapter.calls.send).toHaveLength(1);
        const context = t.adapter.calls.send[0]?.context;
        if (appOrigin === undefined) expect(context).not.toHaveProperty("linkedMessages");
        else expect(context?.linkedMessages).toMatchObject([{ messageId: target.id, text: "링크할 글" }]);
      } finally {
        await t.services.orchestrator.stop();
      }
    }
  });
});

describe("createServices — 위임 모아 받기", () => {
  async function boot(relayPolicy?: z.input<typeof RelayPolicy>) {
    const t = await setup(relayPolicy);
    const adapter = new FakeAdapter();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() };
    const services = await createServices({
      db: t.db,
      bus: t.bus,
      logger: logger as unknown as Logger,
      registry: createAdapterRegistry([adapter]),
      workspaceId: t.workspaceId,
    });
    let n = 0;
    const runsOf = async (agent: Agent): Promise<Run[]> =>
      mapAsync(
        await t.db
          .select({ id: runsTable.id })
          .from(runsTable)
          .where(eq(runsTable.agentId, agent.id))
          .orderBy(asc(runsTable.createdAt), asc(runsTable.id))
          .all(),
        async (r) => (await getRun(t.db, r.id)) as Run,
      );
    const latest = async (agent: Agent) => (await runsOf(agent)).at(-1) as Run;
    /** 그 런이 정본 하나를 내고(final 은 고를 수 있다) 끝난다 — 라우팅·위임 재평가가 비동기로 이어진다 */
    const reply = async (run: Run, text: string, opts: { final?: boolean } = {}) => {
      const agent = [t.dev, t.fin, t.ops].find((a) => a.id === run.agentId) as Agent;
      await services.orchestrator.signal(run.id, { kind: "gateway_started" });
      await services.orchestrator.onCanonical(
        {
          outboundId: `out-g-${++n}`,
          conversationId: await channelConversation(t.db, t.channel.id),
          agentId: agent.providerAgentId,
          sessionKey: run.sessionKey,
          runId: run.id,
          text,
          attachmentIds: [],
          ts: new Date().toISOString(),
        },
        "openclaw",
        FAKE_GATEWAY_ID,
      );
      if (opts.final !== false) await services.orchestrator.signal(run.id, { kind: "gateway_final" });
      await settle();
    };
    const settle = async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };
    const sentRunIds = () => adapter.calls.send.map((d) => d.runId);
    return { ...t, adapter, services, runsOf, latest, reply, settle, sentRunIds };
  }

  async function delegateToFinAndOps(t: Awaited<ReturnType<typeof boot>>) {
    await t.services.router.routeMessage(await t.human("@dev 시작"));
    const ra = await t.latest(t.dev);
    await t.reply(ra, "@fin @ops 나눠서 해 줘");
    return { ra, rf: await t.latest(t.fin), ro: await t.latest(t.ops) };
  }

  it("agent reply mentioning its delegator does not start a relay run while gathering", async () => {
    const t = await boot();
    try {
      const { rf } = await delegateToFinAndOps(t);
      await t.reply(rf, "@dev 끝났어요");
      // ops 가 아직 돌고 있다 — 멘션으로도 dev 런이 생기지 않는다
      expect(await t.runsOf(t.dev)).toHaveLength(1);
      expect(t.systemMessages()).toEqual([]);
    } finally {
      t.services.delegations.stop();
      await t.services.orchestrator.stop();
    }
  });

  it("delegator is woken once after both members reply", async () => {
    const t = await boot();
    try {
      const { ra, rf, ro } = await delegateToFinAndOps(t);
      await t.reply(rf, "@dev fin 끝");
      await t.reply(ro, "@dev ops 끝");
      const devRuns = await t.runsOf(t.dev);
      expect(devRuns).toHaveLength(2);
      expect(devRuns[1]).toMatchObject({
        triggerKind: "gather",
        relayDepth: ra.relayDepth + 1,
        rootMessageId: ra.rootMessageId,
      });
      const wake = t.adapter.calls.send.find((d) => d.runId === devRuns[1]?.id);
      expect(wake).toMatchObject({ kind: "interaction", message: { author: { type: "system" } } });
      expect(wake?.message.text).toContain("- @fin · 끝남");
      expect(wake?.message.text).toContain("- @ops · 끝남");
    } finally {
      t.services.delegations.stop();
      await t.services.orchestrator.stop();
    }
  });

  it("ping-pong stops at maxRelayTurns", async () => {
    const t = await boot({ maxRelayTurns: 4 });
    try {
      await t.services.router.routeMessage(await t.human("@dev 시작"));
      let i = 0;
      // dev 는 깨어날 때마다 fin 을 다시 부르고 fin 은 멘션 없이 답한다
      for (; i < 20; i++) {
        const before = (await t.runsOf(t.dev)).length;
        await t.reply(await t.latest(t.dev), `@fin 다시 ${i}`);
        const fin = await t.latest(t.fin);
        if (fin && fin.status === "queued") await t.reply(fin, `완료 ${i}`);
        if ((await t.runsOf(t.dev)).length === before) break;
      }
      expect(i).toBeLessThan(20);
      const finRuns = await t.runsOf(t.fin);
      expect(finRuns.map((r) => r.relayDepth)).toEqual([1, 2, 3, 4]);
      expect(t.systemMessages().some((m) => m.systemMeta?.kind === "relay_limit")).toBe(true);
      // 한도에 막힌 위임이 한 번 깨우고, 그 정리 런이 다시 막히면 더는 깨우지 않는다
      expect((await t.runsOf(t.dev)).filter((r) => r.triggerKind === "gather")).toHaveLength(5);
    } finally {
      t.services.delegations.stop();
      await t.services.orchestrator.stop();
    }
  });

  it("wake queues behind a still-running delegator run", async () => {
    const t = await boot();
    try {
      await t.services.router.routeMessage(await t.human("@dev 시작"));
      const ra = await t.latest(t.dev);
      await t.reply(ra, "@fin 해 줘", { final: false });
      await t.reply(await t.latest(t.fin), "끝");
      const devRuns = await t.runsOf(t.dev);
      expect(devRuns).toHaveLength(2);
      const wake = devRuns[1] as Run;
      expect(wake).toMatchObject({ triggerKind: "gather", status: "queued" });
      expect(t.sentRunIds()).not.toContain(wake.id);
      await t.services.orchestrator.signal(ra.id, { kind: "gateway_final" });
      await t.settle();
      expect(t.sentRunIds()).toContain(wake.id);
      expect((await t.runsOf(t.dev)).filter((r) => r.triggerKind === "gather")).toHaveLength(1);
    } finally {
      t.services.delegations.stop();
      await t.services.orchestrator.stop();
    }
  });
});

describe("router service — 에이전트 명령", () => {
  const created = async (t: Awaited<ReturnType<typeof setup>>) =>
    (await listMessages(t.db, t.channel.id, { limit: 50 })).messages;
  it("@dev /status → command 런 하나에 명령을 싣는다", async () => {
    const t = await setup();
    await t.router.routeMessage(await t.human("@dev /status"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({
      agentId: t.dev.id,
      triggerKind: "command",
      command: { name: "status", args: "" },
    });
    expect(t.systemMessages()).toEqual([]);
  });

  it("막는 명령은 런 없이 그 자리에 시스템 줄 하나 — 사람 글은 남는다", async () => {
    const t = await setup();
    const message = await t.human("@dev /restart");
    await t.router.routeMessage(message);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.systemMessages().map((m) => m.bodyMd)).toEqual(["dodok에서 사용할 수 없는 명령입니다"]);
    expect((await created(t)).some((m) => m.id === message.id)).toBe(true);
  });

  it("러너 명령 — 이름이 사람 명령·허용 내장이 아닐 때만 스킬 별칭을 묻고, 별칭이 아니면 막는다", async () => {
    const t = await setup();
    const { agent: coder } = await createRunnerAgentForTest(t.db, {
      workspaceId: t.workspaceId,
      handle: "coder",
    });
    await addMember(t.db, t.channel.id, { memberType: "agent", memberId: coder.id }, t.logger);
    const skillAliases = vi.fn(async (_agent: Agent) => new Set(["my-skill"]) as ReadonlySet<string>);
    const router = createRouter({ db: t.db, bus: t.bus, logger: t.logger, enqueue: t.enqueue, skillAliases });
    await router.routeMessage(await t.human("@coder /my-skill src"));
    await router.routeMessage(await t.human("@coder /nope"));
    await router.routeMessage(await t.human("@coder /compact"));
    await router.routeMessage(await t.human("@coder /user:x"));
    await router.routeMessage(await t.human("@dev /status"));
    expect(t.enqueue.mock.calls.map((c) => [c[0].agentId, c[0].command?.name])).toEqual([
      [coder.id, "my-skill"],
      [coder.id, "compact"],
      [coder.id, "user:x"],
      [t.dev.id, "status"],
    ]);
    expect(t.systemMessages().map((m) => m.bodyMd)).toEqual(["dodok에서 사용할 수 없는 명령입니다"]);
    // 묻는 것은 별칭 후보 둘뿐 — 사람 명령·허용 내장·OpenClaw 는 묻지 않는다
    expect(skillAliases.mock.calls.map((c) => c[0].id)).toEqual([coder.id, coder.id]);
  });

  it("러너 명령 — 별칭 목록을 모르면(undefined·던짐) 넘기고 러너가 다시 본다", async () => {
    const t = await setup();
    const { agent: coder } = await createRunnerAgentForTest(t.db, {
      workspaceId: t.workspaceId,
      handle: "coder",
    });
    await addMember(t.db, t.channel.id, { memberType: "agent", memberId: coder.id }, t.logger);
    const unknown = createRouter({
      db: t.db,
      bus: t.bus,
      logger: t.logger,
      enqueue: t.enqueue,
      skillAliases: async () => undefined,
    });
    await unknown.routeMessage(await t.human("@coder /my-skill"));
    const failing = createRouter({
      db: t.db,
      bus: t.bus,
      logger: t.logger,
      enqueue: t.enqueue,
      skillAliases: async () => {
        throw new Error("boom");
      },
    });
    await failing.routeMessage(await t.human("@coder /my-skill"));
    await failing.routeMessage(await t.human("@coder /insights"));
    expect(t.enqueue).toHaveBeenCalledTimes(2);
    expect(t.systemMessages().map((m) => m.bodyMd)).toEqual(["dodok에서 사용할 수 없는 명령입니다"]);
  });

  it("옛 플러그인(supportsCommands false)이면 C7 줄", async () => {
    const t = await setup();
    const router = createRouter({
      db: t.db,
      bus: t.bus,
      logger: t.logger,
      enqueue: t.enqueue,
      supportsCommands: async () => false,
    });
    await router.routeMessage(await t.human("@dev /status"));
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.systemMessages().map((m) => m.bodyMd)).toEqual([
      "명령을 지원하지 않는 에이전트입니다. 러너나 플러그인을 업데이트하세요.",
    ]);
  });
});

describe("subsession", () => {
  /** 본 세션 아래 서브세션 하나 — 참여자 fin(맡은 쪽)·ops(맡긴 쪽) */
  async function withSubsession(t: Awaited<ReturnType<typeof setup>>) {
    const sub = uuid();
    await insertSubsession(t.db, {
      id: sub,
      channelId: t.channel.id,
      parentConversationId: await channelConversation(t.db, t.channel.id),
      originMessageId: uuid(),
      depth: 1,
      brief: "봐 줘",
      title: "검토",
      createdBy: { type: "agent", id: t.ops.id },
      agents: [
        { agentId: t.fin.id, role: "delegatee" },
        { agentId: t.ops.id, role: "delegator" },
      ],
      createdAt: new Date(),
    });
    let n = 0;
    const human = async (bodyMd: string) =>
      createUserMessage(t.db, t.bus, {
        conversationId: sub,
        authorId: t.userId,
        bodyMd,
        clientMsgId: `s${++n}`,
      });
    return { sub, human };
  }

  it("auto-respond inside a subsession only picks its participants", async () => {
    const t = await setup();
    // dev 가 먼저 들어온 채널 자동 응답자 — 본 세션이면 dev 가 답한다
    await updateAgentMember(t.db, t.channel.id, t.dev.id, { autoRespond: true }, t.logger);
    const { sub, human } = await withSubsession(t);
    await t.router.routeMessage(await human("어떻게 돼 가요?"));
    expect(t.enqueue).not.toHaveBeenCalled();

    await updateAgentMember(t.db, t.channel.id, t.fin.id, { autoRespond: true }, t.logger);
    await t.router.routeMessage(await human("어떻게 돼 가요?"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({
      agentId: t.fin.id,
      triggerKind: "auto_respond",
      conversationId: sub,
    });

    // 본 세션은 그대로 채널 자동 응답자(dev)
    await t.router.routeMessage(await t.human("본 세션 질문"));
    expect(t.enqueue.mock.calls[1]?.[0]).toMatchObject({ agentId: t.dev.id, triggerKind: "auto_respond" });
  });

  it("a non-participant mentioned inside a subsession still runs there", async () => {
    const t = await setup();
    const { sub, human } = await withSubsession(t);
    await t.router.routeMessage(await human("@dev 잠깐 봐 줄래요"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({
      agentId: t.dev.id,
      triggerKind: "mention",
      conversationId: sub,
    });
  });

  async function bootServices() {
    const t = await setup();
    // 서브세션을 여는 런을 시킨 사람은 세션을 만들 수 있어야 한다
    await t.db
      .insert(memberships)
      .values({ id: uuid(), workspaceId: t.workspaceId, userId: t.userId, role: "owner" })
      .run();
    const adapter = new FakeAdapter();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() };
    const services = await createServices({
      db: t.db,
      bus: t.bus,
      logger: logger as unknown as Logger,
      registry: createAdapterRegistry([adapter]),
      workspaceId: t.workspaceId,
    });
    let n = 0;
    const runsOf = async (agent: Agent): Promise<Run[]> =>
      mapAsync(
        await t.db
          .select({ id: runsTable.id })
          .from(runsTable)
          .where(eq(runsTable.agentId, agent.id))
          .orderBy(asc(runsTable.createdAt), asc(runsTable.id))
          .all(),
        async (r) => (await getRun(t.db, r.id)) as Run,
      );
    const latest = async (agent: Agent) => (await runsOf(agent)).at(-1) as Run;
    const settle = async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };
    /** 그 런이 자기 대화에 정본 하나를 내고 끝난다 */
    const reply = async (run: Run, text: string) => {
      const agent = [t.dev, t.fin, t.ops].find((a) => a.id === run.agentId) as Agent;
      await services.orchestrator.signal(run.id, { kind: "gateway_started" });
      await services.orchestrator.onCanonical(
        {
          outboundId: `out-ss-${++n}`,
          conversationId: run.conversationId,
          agentId: agent.providerAgentId,
          sessionKey: run.sessionKey,
          runId: run.id,
          text,
          attachmentIds: [],
          ts: new Date().toISOString(),
        },
        "openclaw",
        FAKE_GATEWAY_ID,
      );
      await services.orchestrator.signal(run.id, { kind: "gateway_final" });
      await settle();
    };
    return { ...t, services, runsOf, latest, settle, reply };
  }

  /** ops 가 본 세션에서 fin 에게 서브세션을 연다 — ops 의 RA 는 끝난다 */
  async function opsOpensForFin(t: Awaited<ReturnType<typeof bootServices>>) {
    await t.services.router.routeMessage(await t.human("@ops fin 에게 맡겨 줘"));
    const ra = await t.latest(t.ops);
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "검토해 줘" }],
    });
    await t.reply(ra, "맡겼어요");
    const sub = opened.subsessions[0]?.conversationId as string;
    return { ra, sub, anchor: opened.anchorMessageId };
  }

  it("mention of delegator inside subsession wakes delegator there", async () => {
    const t = await bootServices();
    try {
      const { ra, sub } = await opsOpensForFin(t);
      const brief = await t.latest(t.fin);
      expect(brief.conversationId).toBe(sub);
      await t.reply(brief, "@ops 범위가 어디까지예요?");
      const opsRuns = await t.runsOf(t.ops);
      expect(opsRuns).toHaveLength(2);
      const asked = opsRuns[1] as Run;
      expect(asked).toMatchObject({ conversationId: sub, triggerKind: "relay" });
      expect(asked.sessionKey).toBe(dodokSessionKey(t.ops.providerAgentId, sub));
      // 본 세션 쪽 ops 런은 처음 런 하나뿐
      expect(opsRuns.filter((r) => r.conversationId === ra.conversationId)).toHaveLength(1);
    } finally {
      t.services.delegations.stop();
      await t.services.orchestrator.stop();
    }
  });

  it("a mention between agents inside a subsession is an ordinary delegation there", async () => {
    const t = await bootServices();
    try {
      const { sub } = await opsOpensForFin(t);
      await t.reply(await t.latest(t.fin), "@dev 이 부분 봐 줘");
      const devRun = await t.latest(t.dev);
      expect(devRun).toMatchObject({ conversationId: sub, triggerKind: "relay" });
      const inside = await listOpenDelegations(t.db, { conversationId: sub });
      expect(inside).toHaveLength(1);
      expect(inside[0]).toMatchObject({ delegatorAgentId: t.fin.id, status: "gathering" });
    } finally {
      t.services.delegations.stop();
      await t.services.orchestrator.stop();
    }
  });
});
