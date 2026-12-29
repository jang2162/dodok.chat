import type { Agent, Message, RelayPolicy, Run } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { componentInteractions, conversations, messages } from "../src/db/schema";
import { createAgent, updateAgent } from "../src/modules/agents/service";
import { addMember, createChannel, removeMember, updateChannel } from "../src/modules/channels/service";
import { insertDelegation, updateDelegation } from "../src/modules/delegations/store";
import { type InteractInput, interact } from "../src/modules/components/service";
import { deleteInvite, insertInvite } from "../src/modules/conversations/invited-agents";
import {
  createAgentMessage,
  createSystemMessage,
  createUserMessage,
  getMessage,
  listMessages,
  withInteractions,
} from "../src/modules/messages/service";
import type { RunPlan } from "../src/modules/router/decide";
import { createRunGate } from "../src/modules/ops/budget";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { createRouter } from "../src/modules/router/service";
import type { EnqueueTrigger } from "../src/modules/runs/orchestrator";
import { insertRun, updateRun } from "../src/modules/runs/store";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb, watchQueries, inOrg } from "./helpers/db";
import { channelConversation, seedWorkspace } from "./helpers/seed";

type CardComponents = Parameters<typeof createAgentMessage>[2]["components"];

const PICKER: CardComponents = {
  blocks: [
    {
      type: "actions",
      id: "row1",
      items: [
        { type: "button", id: "go", label: "진행", style: "primary" },
        { type: "button", id: "boss_only", label: "승인", allowedUsers: [uuid()] },
      ],
    },
    {
      type: "actions",
      items: [
        {
          type: "select",
          id: "target",
          placeholder: "대상 선택",
          options: [
            { value: "web", label: "웹" },
            { value: "api", label: "API" },
          ],
        },
      ],
    },
  ],
};

/** component_interactions 를 읽는 질의 수를 센다 — 쓰기(insert into)는 세지 않는다 */
function countInteractionReads(): { count(): number; restore(): void } {
  const seen = watchQueries();
  return {
    count: () => seen.texts.filter((sql) => /from "component_interactions"/.test(sql)).length,
    restore: seen.restore,
  };
}

async function setup(relayPolicy?: z.input<typeof RelayPolicy>) {
  const db = await newTestDb();
  const bus = new ServerBus();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const { workspaceId, userId } = await seedWorkspace(db, { userHandle: "jang" });
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "general", relayPolicy });
  const member = async (handle: string): Promise<Agent> => {
    const agent = await createAgent(db, { workspaceId, providerAgentId: handle, handle, name: handle });
    await addMember(db, channel.id, { memberType: "agent", memberId: agent.id }, logger);
    return agent;
  };
  const dev = await member("dev");
  const fin = await member("fin");
  const enqueue = vi.fn(
    async (plan: RunPlan & { channelId: string }, _trigger: EnqueueTrigger) =>
      ({ id: uuid(), ...plan }) as Run,
  );
  let clock = new Date();
  const ops = { record: vi.fn(async () => null) };
  // 실제 관문 — 한도 판정·run_limit 알림은 관문 몫이고, 그 뒤 런은 enqueue 대역으로 간다
  const gate = createRunGate({ db, bus, ops, workspaceId, enqueue, now: () => clock });
  const deps = { db, bus, workspaceId, gate, now: () => clock };
  const setNow = (d: Date) => {
    clock = d;
  };
  const updated: Message[] = [];
  bus.on("message.updated", (p) => updated.push(p.message));

  let n = 0;
  const runOf = async (agent: Agent, relayDepth = 0) =>
    insertRun(db, {
      channelId: channel.id,
      conversationId: await channelConversation(db, channel.id),
      agentId: agent.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth,
      sessionKey: `agent:${agent.providerAgentId}:dodok:channel:${await channelConversation(db, channel.id)}`,
      createdAt: new Date(),
    });
  const card = async (agent: Agent, components: CardComponents = PICKER, given?: Run | null) => {
    const run = given === undefined ? await runOf(agent) : given;
    return createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channel.id),
      agentId: agent.id,
      runId: run?.id,
      externalId: `out-${++n}`,
      bodyMd: "골라 주세요",
      components,
    });
  };
  const click = (message: Message, itemId: string, values: Record<string, unknown> = {}): InteractInput => ({
    userId,
    messageId: message.id,
    componentId: message.components?.id ?? "",
    itemId,
    values,
  });
  const interactionRows = async () => db.select().from(componentInteractions);
  return {
    db,
    bus,
    logger,
    workspaceId,
    userId,
    channel,
    dev,
    fin,
    enqueue,
    ops,
    deps,
    setNow,
    updated,
    runOf,
    card,
    click,
    interactionRows,
  };
}

/** 오케스트레이터가 남기는 run_error 카드와 같은 모양 */
async function retryNotice(t: Awaited<ReturnType<typeof setup>>, runId: string): Promise<Message> {
  return createSystemMessage(t.db, t.bus, {
    conversationId: await channelConversation(t.db, t.channel.id),
    kind: "run_error",
    bodyMd: "@dev 실행이 실패했습니다: TIMEOUT",
    systemMeta: { kind: "run_error", runId },
    components: {
      blocks: [{ type: "actions", items: [{ type: "button", id: "retry_run", label: "다시 실행" }] }],
    },
  });
}

/** error 로 끝난 런과 그 run_error 카드 — relay 면 트리거는 fromAgent 의 메시지다 */
async function failedRun(
  t: Awaited<ReturnType<typeof setup>>,
  opts: {
    agent: Agent;
    triggerKind: "mention" | "relay" | "command";
    relayDepth?: number;
    fromAgent?: Agent;
    body?: string;
  },
): Promise<{ run: Run; notice: Message }> {
  const trigger = opts.fromAgent
    ? await createAgentMessage(t.db, t.bus, {
        conversationId: await channelConversation(t.db, t.channel.id),
        agentId: opts.fromAgent.id,
        externalId: `out-trigger-${uuid()}`,
        bodyMd: `@${opts.agent.handle} 넘길게`,
      })
    : await createUserMessage(t.db, t.bus, {
        conversationId: await channelConversation(t.db, t.channel.id),
        authorId: t.userId,
        bodyMd: opts.body ?? `@${opts.agent.handle} 해줘`,
        clientMsgId: `c-${uuid()}`,
      });
  const run = await insertRun(t.db, {
    channelId: t.channel.id,
    conversationId: await channelConversation(t.db, t.channel.id),
    agentId: opts.agent.id,
    triggerKind: opts.triggerKind,
    triggerMessageId: trigger.id,
    rootMessageId: uuid(),
    relayDepth: opts.relayDepth ?? 0,
    sessionKey: "k",
    createdAt: new Date(),
  });
  await updateRun(t.db, run.id, { status: "error", error: { code: "TIMEOUT", message: "t" } });
  return { run, notice: await retryNotice(t, run.id) };
}

describe("components service — interact", () => {
  it("이어가기 대상이 비활성이면 VALIDATION — 저장·소비·런 없음(대상을 되살리면 다시 누를 수 있다)", async () => {
    const t = await setup({ maxRelayTurns: 1 });
    const created: Message[] = [];
    t.bus.on("message.created", (p) => created.push(p.message));
    const router = createRouter({ db: t.db, bus: t.bus, logger: t.logger, enqueue: t.enqueue });
    const source = await t.runOf(t.dev, 1);
    await router.routeMessage(
      await createAgentMessage(t.db, t.bus, {
        conversationId: await channelConversation(t.db, t.channel.id),
        agentId: t.dev.id,
        runId: source.id,
        externalId: "out-relay",
        bodyMd: "@fin 계속",
      }),
    );
    const system = created.find((m) => m.systemMeta?.kind === "relay_limit");
    if (!system?.components?.id) throw new Error("relay_limit 시스템 메시지가 없다");

    await updateAgent(t.db, t.fin.id, { enabled: false });
    await expect(interact(t.deps, t.click(system, "continue_relay"))).rejects.toMatchObject({
      body: { code: "VALIDATION" },
    });
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(await t.interactionRows()).toHaveLength(0);
    expect(t.updated).toHaveLength(0);
    expect((await getMessage(t.db, system.id))?.componentState?.consumed ?? []).toEqual([]);

    await updateAgent(t.db, t.fin.id, { enabled: true });
    await interact(t.deps, t.click(system, "continue_relay"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("카드 대상 에이전트가 채널에서 빠지면 VALIDATION — 저장·소비 없음", async () => {
    const t = await setup();
    const message = await t.card(t.dev);
    await removeMember(t.db, t.channel.id, t.dev.id);
    await expect(interact(t.deps, t.click(message, "go"))).rejects.toMatchObject({
      body: { code: "VALIDATION" },
    });
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(await t.interactionRows()).toHaveLength(0);
    expect(t.updated).toHaveLength(0);
  });
  it("그 세션에 초대한 에이전트의 카드는 그 에이전트에게 간다 — 내보내면 VALIDATION [세션 에이전트 초대 스펙 5.2]", async () => {
    const t = await setup();
    const guest = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "guest",
      handle: "guest",
      name: "guest",
    });
    const conversationId = await channelConversation(t.db, t.channel.id);
    await insertInvite(t.db, { conversationId, agentId: guest.id, invitedBy: t.userId });
    await interact(t.deps, t.click(await t.card(guest), "go"));
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({ agentId: guest.id, triggerKind: "interaction" });
    const later = await t.card(guest);
    await deleteInvite(t.db, { conversationId, agentId: guest.id });
    await expect(interact(t.deps, t.click(later, "go"))).rejects.toMatchObject({
      body: { code: "VALIDATION" },
    });
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("허용 목록 채널에서 초대한 에이전트의 relay 런 retry 는 쌍 허용을 통과한다(I11)", async () => {
    const t = await setup({ allowPairs: [{ from: uuid(), to: uuid() }] });
    const guest = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "guest",
      handle: "guest",
      name: "guest",
    });
    const conversationId = await channelConversation(t.db, t.channel.id);
    await insertInvite(t.db, { conversationId, agentId: guest.id, invitedBy: t.userId });
    const { run, notice } = await failedRun(t, { agent: guest, triggerKind: "relay", fromAgent: t.dev });
    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({ agentId: guest.id, parentRunId: run.id });
  });

  it("continue_relay 클릭 → continue 런(relay.toAgentId, rootMessageId = 시스템 메시지, depth 0) + 소비 + message.updated", async () => {
    const t = await setup({ maxRelayTurns: 1 });
    const created: Message[] = [];
    t.bus.on("message.created", (p) => created.push(p.message));
    const router = createRouter({ db: t.db, bus: t.bus, logger: t.logger, enqueue: t.enqueue });
    const source = await t.runOf(t.dev, 1);
    await router.routeMessage(
      await createAgentMessage(t.db, t.bus, {
        conversationId: await channelConversation(t.db, t.channel.id),
        agentId: t.dev.id,
        runId: source.id,
        externalId: "out-relay",
        bodyMd: "@fin 계속",
      }),
    );
    const system = created.find((m) => m.systemMeta?.kind === "relay_limit");
    if (!system?.components?.id) throw new Error("relay_limit 시스템 메시지가 없다");
    expect(t.enqueue).not.toHaveBeenCalled();

    const { interactionId } = await interact(t.deps, t.click(system, "continue_relay"));

    const interactionText = `[dodok interaction] user=@jang kind=button component=${system.components.id} item=continue_relay\n@jang 님이 "이어가기" 버튼을 눌렀습니다.`;
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.enqueue).toHaveBeenCalledWith(
      {
        agentId: t.fin.id,
        channelId: t.channel.id,
        conversationId: await channelConversation(t.db, t.channel.id),
        triggerKind: "continue",
        rootMessageId: system.id,
        relayDepth: 0,
      },
      { interactionId, interactionText, interactionMessageId: system.id },
    );
    expect(await t.interactionRows()).toEqual([
      expect.objectContaining({
        id: interactionId,
        messageId: system.id,
        componentId: system.components.id,
        userId: t.userId,
        itemId: "continue_relay",
        blockId: null,
        values: {},
      }),
    ]);
    expect(t.updated).toHaveLength(1);
    expect(t.updated[0]).toMatchObject({ id: system.id, componentState: { consumed: ["continue_relay"] } });
    expect((await getMessage(t.db, system.id))?.componentState?.consumed).toEqual(["continue_relay"]);

    // 1회용 — 두 번째 클릭은 CONSUMED, 저장·런·이벤트 없음
    await expect(interact(t.deps, t.click(system, "continue_relay"))).rejects.toMatchObject({
      body: { code: "CONSUMED" },
    });
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(await t.interactionRows()).toHaveLength(1);
    expect(t.updated).toHaveLength(1);
  });

  it("에이전트 카드의 셀렉트 → interaction 런(대상 = 그 메시지 runId 의 에이전트), 값·blockId 저장", async () => {
    const t = await setup();
    const message = await t.card(t.fin);
    const { interactionId } = await interact(t.deps, t.click(message, "target", { values: ["api"] }));

    expect(t.enqueue).toHaveBeenCalledWith(
      {
        agentId: t.fin.id,
        channelId: t.channel.id,
        conversationId: await channelConversation(t.db, t.channel.id),
        triggerKind: "interaction",
        rootMessageId: message.id,
        relayDepth: 0,
      },
      {
        interactionId,
        interactionText: `[dodok interaction] user=@jang kind=select component=${message.components?.id} item=target values=["api"]\n@jang 님이 "대상 선택"에서 API을 골랐습니다.`,
        interactionMessageId: message.id,
      },
    );
    expect(await t.interactionRows()).toEqual([
      expect.objectContaining({
        id: interactionId,
        itemId: "target",
        values: { values: ["api"] },
        blockId: null,
      }),
    ]);

    const button = await interact(t.deps, t.click(await t.card(t.dev), "go"));
    expect((await t.interactionRows()).find((r) => r.id === button.interactionId)?.blockId).toBe("row1");
    expect(t.enqueue.mock.calls[1]?.[0]).toMatchObject({ agentId: t.dev.id, triggerKind: "interaction" });
  });

  it("런 없이 저장된 에이전트 카드는 작성한 에이전트에게 간다", async () => {
    const t = await setup();
    const message = await t.card(t.dev, PICKER, null);
    await interact(t.deps, t.click(message, "go"));
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({ agentId: t.dev.id, triggerKind: "interaction" });
  });

  it("만료된 컴포넌트 → EXPIRED(저장·소비·런 없음)", async () => {
    const t = await setup();
    const message = await t.card(t.dev);
    const expiresAt = new Date(message.componentState?.expiresAt ?? "");
    t.setNow(new Date(expiresAt.getTime() + 1));
    await expect(interact(t.deps, t.click(message, "go"))).rejects.toMatchObject({
      body: { code: "EXPIRED" },
    });
    expect(await t.interactionRows()).toEqual([]);
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.updated).toEqual([]);
  });

  it("reusable 카드도 상호작용마다 message.updated 를 쏜다 — 결과 줄이 실시간으로 는다", async () => {
    const t = await setup();
    const message = await t.card(t.dev, { ...PICKER, reusable: true });
    await interact(t.deps, t.click(message, "go"));
    await interact(t.deps, t.click(message, "go"));
    expect(t.enqueue).toHaveBeenCalledTimes(2);
    expect(await t.interactionRows()).toHaveLength(2);
    expect(t.updated.map((m) => m.id)).toEqual([message.id, message.id]);
    // 소비 규칙은 그대로 — reusable 은 consumed 가 비어 있다
    expect(t.updated[1]?.componentState?.consumed).toEqual([]);
    expect((await getMessage(t.db, message.id))?.componentState?.consumed).toEqual([]);
    // 결과 줄은 wire 경계(팬아웃)가 붙인다 — 그 메시지를 하이드레이션하면 2건(팬아웃 쪽은 wire.runs.test)
    const [hydrated] = await withInteractions(t.db, t.updated.slice(1));
    expect(hydrated?.interactions.map((i) => i.itemId)).toEqual(["go", "go"]);
  });

  it("interact() 안에서 읽은 메시지·버스 페이로드에는 interactions 가 없다 — 내부 경로는 하이드레이션하지 않는다", async () => {
    const t = await setup();
    const message = await t.card(t.dev, { ...PICKER, reusable: true });
    await interact(t.deps, t.click(message, "go"));
    const reads = countInteractionReads();
    try {
      await interact(t.deps, t.click(message, "go"));
      expect(reads.count()).toBe(0);
      // 대조 — 하이드레이션을 부르면 세어진다(세는 방법이 헛돌지 않는다)
      await withInteractions(t.db, [message]);
      expect(reads.count()).toBe(1);
    } finally {
      reads.restore();
    }
    // DB 에는 2건이 있어도 버스로 나간 Message 는 비어 있다 — 붙이는 것은 팬아웃(클라이언트 경계)의 몫
    expect(await t.interactionRows()).toHaveLength(2);
    expect(t.updated[1]?.interactions).toEqual([]);
  });

  it("components 없는 메시지는 질의 0회, interactions 는 []", async () => {
    const t = await setup();
    await createUserMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      authorId: t.userId,
      bodyMd: "안녕",
      clientMsgId: "c1",
    });
    await createAgentMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: t.dev.id,
      externalId: "p",
      bodyMd: "네",
    });
    const reads = countInteractionReads();
    try {
      const page = await listMessages(t.db, t.channel.id, { limit: 50 });
      expect(page.messages).toHaveLength(2);
      expect(page.messages.map((m) => m.interactions)).toEqual([[], []]);
      expect(reads.count()).toBe(0);
    } finally {
      reads.restore();
    }
  });

  describe("하나를 보내면 같은 카드의 나머지도 잠긴다", () => {
    const MIXED: CardComponents = {
      blocks: [
        {
          type: "actions",
          items: [
            { type: "button", id: "go", label: "진행" },
            { type: "button", id: "stop", label: "그만" },
            { type: "button", id: "doc", label: "문서", url: "https://example.com" },
          ],
        },
        {
          type: "actions",
          items: [{ type: "select", id: "target", options: [{ value: "web", label: "웹" }] }],
        },
      ],
      modal: {
        id: "form",
        title: "양식",
        triggerLabel: "적기",
        fields: [{ type: "text", id: "why", label: "까닭" }],
      },
    };
    const PRESSES: [string, Record<string, unknown>][] = [
      ["go", {}],
      ["stop", {}],
      ["target", { values: ["web"] }],
      ["form", { fields: {} }],
    ];

    it.each(PRESSES)(
      "%s 를 보내면 버튼·셀렉트·모달이 모두 잠긴다. 링크는 넣지 않는다",
      async (id, values) => {
        const t = await setup();
        const message = await t.card(t.dev, MIXED);
        await interact(t.deps, t.click(message, id, values));
        expect((await getMessage(t.db, message.id))?.componentState?.consumed).toEqual([
          "go",
          "stop",
          "target",
          "form",
        ]);
        for (const [other, v] of PRESSES)
          await expect(interact(t.deps, t.click(message, other, v)), other).rejects.toMatchObject({
            body: { code: "CONSUMED" },
          });
        expect(t.enqueue).toHaveBeenCalledTimes(1);
      },
    );

    it("둘이 서로 다른 아이템을 함께 눌러도 하나만 통과한다", async () => {
      const t = await setup();
      const message = await t.card(t.dev, MIXED);
      const both = await Promise.allSettled([
        interact(t.deps, t.click(message, "go")),
        interact(t.deps, t.click(message, "stop")),
      ]);
      expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect(await t.interactionRows()).toHaveLength(1);
    });

    it("값이 틀려 거절된 것은 누른 것으로 세지 않는다", async () => {
      const t = await setup();
      const message = await t.card(t.dev, MIXED);
      await expect(interact(t.deps, t.click(message, "target", { values: ["x"] }))).rejects.toMatchObject({
        body: { code: "VALIDATION" },
      });
      await interact(t.deps, t.click(message, "go"));
    });

    it("아이템마다 잠그던 때 눌린 카드는 남은 것이 한 번 더 눌리고, 그때 모두 잠긴다", async () => {
      const t = await setup();
      const message = await t.card(t.dev, MIXED);
      const state = message.componentState;
      if (!state) throw new Error("no state");
      await t.db
        .update(messages)
        .set({ componentState: { ...state, consumed: ["go"] } })
        .where(eq(messages.id, message.id));
      await interact(t.deps, t.click(message, "stop"));
      await expect(interact(t.deps, t.click(message, "form", { fields: {} }))).rejects.toMatchObject({
        body: { code: "CONSUMED" },
      });
    });
  });

  it("한도에 걸리면 RUN_LIMIT — 저장·소비·런 없음, 누를 수 없는 아이템은 그 사유가 먼저", async () => {
    const t = await setup();
    const message = await t.card(t.dev); // 오늘 런 1개(카드를 낸 런)
    const consumed = await t.card(t.dev);
    await interact(t.deps, t.click(consumed, "go"));
    t.enqueue.mockClear();
    t.updated.length = 0;
    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: 2 }); // 오늘 런 2개 — 찼다

    await expect(interact(t.deps, t.click(message, "go"))).rejects.toMatchObject({
      body: { code: "RUN_LIMIT" },
    });
    await expect(interact(t.deps, t.click(consumed, "go"))).rejects.toMatchObject({
      body: { code: "CONSUMED" },
    });
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(await t.interactionRows()).toHaveLength(1); // 앞서 소비한 것뿐
    expect(t.updated).toEqual([]);
    expect((await getMessage(t.db, message.id))?.componentState?.consumed).toEqual([]);
    expect(t.ops.record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "run_limit", key: "workspace" }),
    );

    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: 3 });
    await interact(t.deps, t.click(message, "go"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("retry_run → 원래 런의 트리거로 새 런(parentRunId), 1회용 소비", async () => {
    const t = await setup();
    const { run: failed, notice } = await failedRun(t, {
      agent: t.dev,
      triggerKind: "relay",
      relayDepth: 2,
      fromAgent: t.fin,
    });

    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.enqueue).toHaveBeenCalledWith(
      {
        agentId: t.dev.id,
        channelId: t.channel.id,
        conversationId: await channelConversation(t.db, t.channel.id),
        triggerKind: "relay",
        rootMessageId: failed.rootMessageId,
        relayDepth: 2,
        parentRunId: failed.id,
      },
      // 시킨 사람은 원래 런의 값 — 이 런은 requested_by 없이 넣었다
      { message: expect.objectContaining({ id: failed.triggerMessageId }), requestedBy: null },
    );
    expect((await getMessage(t.db, notice.id))?.componentState?.consumed).toEqual(["retry_run"]);
    await expect(interact(t.deps, t.click(notice, "retry_run"))).rejects.toMatchObject({
      body: { code: "CONSUMED" },
    });
  });

  it("retry of a gather run resends the stored delegation result", async () => {
    const t = await setup();
    const conversationId = await channelConversation(t.db, t.channel.id);
    const delegator = await t.runOf(t.dev);
    const m = await createAgentMessage(t.db, t.bus, {
      conversationId,
      agentId: t.dev.id,
      runId: delegator.id,
      externalId: "out-m",
      bodyMd: "@fin 맡김",
    });
    await insertDelegation(
      t.db,
      {
        id: m.id,
        channelId: t.channel.id,
        conversationId,
        threadRootId: null,
        delegatorAgentId: t.dev.id,
        delegatorRunId: delegator.id,
        deadlineAt: new Date(Date.now() + 3_600_000),
        createdAt: new Date(),
      },
      [{ position: 0, agentId: t.fin.id, runId: null, blockedReason: "run_limit" }],
    );
    await updateDelegation(t.db, m.id, { status: "failed", resultText: "[위임 결과] 맡긴 글: @fin 맡김" });
    const wake = await insertRun(t.db, {
      channelId: t.channel.id,
      conversationId,
      agentId: t.dev.id,
      triggerKind: "gather",
      triggerMessageId: m.id,
      rootMessageId: delegator.rootMessageId,
      relayDepth: 1,
      sessionKey: "k",
      createdAt: new Date(),
    });
    await updateRun(t.db, wake.id, { status: "error", error: { code: "TIMEOUT", message: "t" } });
    const notice = await retryNotice(t, wake.id);

    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue).toHaveBeenCalledWith(
      {
        agentId: t.dev.id,
        channelId: t.channel.id,
        conversationId,
        triggerKind: "gather",
        rootMessageId: delegator.rootMessageId,
        relayDepth: 1,
        parentRunId: wake.id,
      },
      {
        gather: { delegationId: m.id, messageId: m.id, text: "[위임 결과] 맡긴 글: @fin 맡김" },
        requestedBy: null,
      },
    );
  });

  it("retry of command run re-parses trigger — 같은 명령을 다시 싣는다", async () => {
    const t = await setup();
    const { run: failed, notice } = await failedRun(t, {
      agent: t.dev,
      triggerKind: "command",
      body: `@${t.dev.handle} /think high`,
    });
    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({
      triggerKind: "command",
      parentRunId: failed.id,
      command: { name: "think", args: "high" },
    });
  });

  it("다시 푼 명령이 막히는 것이면 VALIDATION — checkCommand 를 한 번 더 부른다(재리뷰 N7)", async () => {
    const t = await setup();
    const { notice } = await failedRun(t, {
      agent: t.dev,
      triggerKind: "command",
      body: `@${t.dev.handle} /think high /elevated full`,
    });
    await expect(interact(t.deps, t.click(notice, "retry_run"))).rejects.toMatchObject({
      body: { code: "VALIDATION", message: "명령 인수에 다른 `/` 명령을 넣을 수 없습니다" },
    });
    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it("명령 런의 트리거 글이 명령으로 풀리지 않으면 VALIDATION — 런 없음", async () => {
    const t = await setup();
    const { notice } = await failedRun(t, {
      agent: t.dev,
      triggerKind: "command",
      body: `@${t.dev.handle} 해줘`,
    });
    await expect(interact(t.deps, t.click(notice, "retry_run"))).rejects.toMatchObject({
      body: { code: "VALIDATION" },
    });
    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it("retry_run 대상이 error 가 아니거나 트리거 메시지가 없거나 런이 없으면 VALIDATION — 버튼은 남는다", async () => {
    const t = await setup();
    const base = {
      channelId: t.channel.id,
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: t.dev.id,
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: "k",
      createdAt: new Date(),
    };
    const done = await insertRun(t.db, { ...base, triggerKind: "mention", triggerMessageId: uuid() });
    const noTrigger = await insertRun(t.db, { ...base, triggerKind: "interaction" });
    await updateRun(t.db, noTrigger.id, { status: "error", error: { code: "TIMEOUT", message: "t" } });
    for (const runId of [done.id, noTrigger.id, uuid()]) {
      const notice = await retryNotice(t, runId);
      await expect(interact(t.deps, t.click(notice, "retry_run"))).rejects.toMatchObject({
        body: { code: "VALIDATION" },
      });
      expect((await getMessage(t.db, notice.id))?.componentState?.consumed).toEqual([]);
    }
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(await t.interactionRows()).toEqual([]);
  });

  it("retry_run 대상 에이전트가 비활성이면 VALIDATION — 저장·소비·런 없음(되살리면 다시 누를 수 있다)", async () => {
    const t = await setup();
    const { notice } = await failedRun(t, { agent: t.dev, triggerKind: "mention" });
    await updateAgent(t.db, t.dev.id, { enabled: false });
    await expect(interact(t.deps, t.click(notice, "retry_run"))).rejects.toMatchObject({
      body: { code: "VALIDATION" },
    });
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(await t.interactionRows()).toEqual([]);
    expect((await getMessage(t.db, notice.id))?.componentState?.consumed).toEqual([]);

    await updateAgent(t.db, t.dev.id, { enabled: true });
    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("retry_run 대상 에이전트가 채널에서 빠졌으면 VALIDATION — 저장·소비·런 없음", async () => {
    const t = await setup();
    const { notice } = await failedRun(t, { agent: t.dev, triggerKind: "mention" });
    await removeMember(t.db, t.channel.id, t.dev.id);
    await expect(interact(t.deps, t.click(notice, "retry_run"))).rejects.toMatchObject({
      body: { code: "VALIDATION" },
    });
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(await t.interactionRows()).toEqual([]);
    expect((await getMessage(t.db, notice.id))?.componentState?.consumed).toEqual([]);
  });

  it("relay 런 retry 는 턴 상한을 다시 보지 않는다 — 이어가기처럼 사람이 누른 것(판정 R2)", async () => {
    const t = await setup({ maxRelayTurns: 1 });
    const { run, notice } = await failedRun(t, {
      agent: t.fin,
      triggerKind: "relay",
      relayDepth: 3,
      fromAgent: t.dev,
    });
    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: t.fin.id,
        triggerKind: "relay",
        relayDepth: 3,
        parentRunId: run.id,
      }),
      expect.anything(),
    );
  });

  it("relay 런 retry 는 지금 allowPairs 에서 빠진 쌍이면 VALIDATION — 버튼은 남고, 쌍을 되돌리면 통과(판정 R2)", async () => {
    const t = await setup();
    const { notice } = await failedRun(t, {
      agent: t.fin,
      triggerKind: "relay",
      relayDepth: 1,
      fromAgent: t.dev,
    });
    // 반대 방향(fin → dev)만 남긴다 — 원래 런의 쌍은 dev → fin
    await updateChannel(t.db, t.channel.id, {
      relayPolicy: { maxRelayTurns: 4, allowPairs: [{ from: t.fin.id, to: t.dev.id }] },
    });
    await expect(interact(t.deps, t.click(notice, "retry_run"))).rejects.toMatchObject({
      body: { code: "VALIDATION" },
    });
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(await t.interactionRows()).toEqual([]);
    expect((await getMessage(t.db, notice.id))?.componentState?.consumed).toEqual([]);

    await updateChannel(t.db, t.channel.id, {
      relayPolicy: { maxRelayTurns: 4, allowPairs: [{ from: t.dev.id, to: t.fin.id }] },
    });
    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("mention 런 retry 는 allowPairs 와 무관하다", async () => {
    const t = await setup({ maxRelayTurns: 4, allowPairs: [] });
    const { notice } = await failedRun(t, { agent: t.dev, triggerKind: "mention" });
    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("같은 아이템을 동시에 눌러도 한 번만 통과한다", async () => {
    const t = await setup();
    const message = await t.card(t.dev);
    const results = await Promise.allSettled([
      interact(t.deps, t.click(message, "go")),
      interact(t.deps, t.click(message, "go")),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected?.reason).toMatchObject({ body: { code: "CONSUMED" } });
    expect(await t.interactionRows()).toHaveLength(1);
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.updated).toHaveLength(1);
    expect((await getMessage(t.db, message.id))?.componentState?.consumed).toEqual([
      "go",
      "boss_only",
      "target",
    ]);
  });

  it("오류 코드와 순서는 계약 9.3 — NOT_FOUND → EXPIRED → FORBIDDEN → CONSUMED → VALIDATION", async () => {
    const t = await setup();
    const code = (input: InteractInput) =>
      interact(t.deps, input).then(
        () => "ok",
        (err: { body?: { code?: string } }) => err.body?.code,
      );
    const message = await t.card(t.dev);

    expect(await code({ ...t.click(message, "go"), messageId: uuid() })).toBe("NOT_FOUND");
    expect(await code({ ...t.click(message, "go"), componentId: "cmp_other" })).toBe("NOT_FOUND");
    expect(await code(t.click(message, "nope"))).toBe("NOT_FOUND");
    expect(await code(t.click(message, "boss_only"))).toBe("FORBIDDEN");
    expect(await code(t.click(message, "target", { values: ["mobile"] }))).toBe("VALIDATION");
    expect(await code(t.click(message, "go", { extra: 1 }))).toBe("VALIDATION");

    // 소비된 아이템에 잘못된 값 → CONSUMED 가 먼저
    expect(await code(t.click(message, "go"))).toBe("ok");
    expect(await code(t.click(message, "go", { extra: 1 }))).toBe("CONSUMED");
    // 만료 + 허용 밖 → EXPIRED 가 먼저
    t.setNow(new Date(Date.now() + 86_400_000 * 2));
    expect(await code(t.click(message, "boss_only"))).toBe("EXPIRED");

    // 컴포넌트가 없는 메시지
    const plain = await createAgentMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: t.dev.id,
      externalId: "plain",
      bodyMd: "그냥 글",
    });
    t.setNow(new Date());
    expect(await code({ ...t.click(plain, "go"), componentId: "cmp_x" })).toBe("NOT_FOUND");
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("다른 워크스페이스 채널의 메시지는 NOT_FOUND", async () => {
    const t = await setup();
    const other = await seedWorkspace(t.db, { userHandle: "stranger" });
    const channel = await createChannel(inOrg(t.db, other.workspaceId), {
      workspaceId: other.workspaceId,
      createdBy: other.userId,
      name: "x",
    });
    const agent = await createAgent(inOrg(t.db, other.workspaceId), {
      workspaceId: other.workspaceId,
      providerAgentId: "ext",
      handle: "ext",
      name: "ext",
    });
    const message = await createAgentMessage(inOrg(t.db, other.workspaceId), t.bus, {
      conversationId: await channelConversation(inOrg(t.db, other.workspaceId), channel.id),
      agentId: agent.id,
      externalId: "other-ws",
      bodyMd: "남의 카드",
      components: PICKER,
    });
    await expect(interact(t.deps, t.click(message, "go"))).rejects.toMatchObject({
      body: { code: "NOT_FOUND" },
    });
    expect(await t.interactionRows()).toEqual([]);
  });
});

describe("components service — 스레드 안의 카드(스펙 2.2)", () => {
  async function threadSetup() {
    const t = await setup();
    const root = await createUserMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      authorId: t.userId,
      bodyMd: "루트",
      clientMsgId: "root",
    });
    return { ...t, root };
  }

  it("스레드 안 에이전트 카드 → 그 스레드의 interaction 런", async () => {
    const t = await threadSetup();
    const card = await createAgentMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: t.dev.id,
      runId: (await t.runOf(t.dev)).id,
      externalId: "thread-card",
      bodyMd: "골라 주세요",
      components: PICKER,
      threadRootId: t.root.id,
    });
    await interact(t.deps, t.click(card, "go"));
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({
      agentId: t.dev.id,
      triggerKind: "interaction",
      threadRootId: t.root.id,
    });
  });

  it("스레드 안 relay_limit 의 이어가기 → 그 스레드의 continue 런", async () => {
    const t = await threadSetup();
    const limit = await createSystemMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      threadRootId: t.root.id,
      kind: "relay_limit",
      bodyMd: "한도",
      systemMeta: {
        kind: "relay_limit",
        relay: { fromAgentId: t.dev.id, toAgentId: t.fin.id, sourceRunId: uuid(), rootMessageId: uuid() },
      },
      components: {
        blocks: [{ type: "actions", items: [{ type: "button", id: "continue_relay", label: "이어가기" }] }],
      },
    });
    await interact(t.deps, t.click(limit, "continue_relay"));
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({
      agentId: t.fin.id,
      triggerKind: "continue",
      threadRootId: t.root.id,
    });
  });

  it("스레드 런의 다시 실행 → 원래 런의 스레드", async () => {
    const t = await threadSetup();
    const trigger = await createUserMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      authorId: t.userId,
      bodyMd: "@dev 해줘",
      clientMsgId: "t1",
      threadRootId: t.root.id,
    });
    const run = await insertRun(t.db, {
      channelId: t.channel.id,
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: t.dev.id,
      triggerKind: "mention",
      triggerMessageId: trigger.id,
      rootMessageId: trigger.id,
      relayDepth: 0,
      sessionKey: "k",
      threadRootId: t.root.id,
      createdAt: new Date(),
    });
    await updateRun(t.db, run.id, { status: "error", error: { code: "PLUGIN_OUTDATED", message: "p" } });
    const notice = await createSystemMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      threadRootId: t.root.id,
      kind: "run_error",
      bodyMd: "실패",
      systemMeta: { kind: "run_error", runId: run.id },
      components: {
        blocks: [{ type: "actions", items: [{ type: "button", id: "retry_run", label: "다시 실행" }] }],
      },
    });
    await interact(t.deps, t.click(notice, "retry_run"));
    expect(t.enqueue.mock.calls[0]?.[0]).toMatchObject({
      agentId: t.dev.id,
      parentRunId: run.id,
      threadRootId: t.root.id,
    });
  });

  it("스레드 안 카드가 한도에 막히면 run_limit 알림도 그 스레드에", async () => {
    const t = await threadSetup();
    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: 1 });
    const card = await createAgentMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: t.dev.id,
      runId: (await t.runOf(t.dev)).id, // 오늘 런 1개
      externalId: "thread-card-2",
      bodyMd: "골라 주세요",
      components: PICKER,
      threadRootId: t.root.id,
    });
    await expect(interact(t.deps, t.click(card, "go"))).rejects.toMatchObject({
      body: { code: "RUN_LIMIT" },
    });
    const notices = (
      await listMessages(t.db, t.channel.id, {
        limit: 50,
        scope: { threadRootId: t.root.id },
      })
    ).messages.filter((m) => m.systemMeta?.kind === "run_limit");
    expect(notices).toHaveLength(1);
  });
});

describe("components service — 채널의 둘째 대화에 있는 카드", () => {
  /** 채널에 둘째 대화 B 와 B 의 카드 — 카드를 낸 런이 오늘 런 1개다. legacy 가 false 면 「이전 대화」가 없는 채널 */
  async function conversationSetup(opts: { legacy: boolean }) {
    const t = await setup();
    if (!opts.legacy) await t.db.delete(conversations).where(eq(conversations.id, t.channel.id));
    const conversationId = uuid();
    await t.db.insert(conversations).values({
      id: conversationId,
      channelId: t.channel.id,
      title: "세션 B",
      titleSource: "user",
      createdByType: "user",
      createdById: t.userId,
      createdAt: new Date(),
    });
    const run = await insertRun(t.db, {
      channelId: t.channel.id,
      conversationId,
      agentId: t.dev.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `agent:dev:dodok:channel:${conversationId}`,
      createdAt: new Date(),
    });
    const card = await createAgentMessage(t.db, t.bus, {
      conversationId,
      agentId: t.dev.id,
      runId: run.id,
      externalId: "conversation-b-card",
      bodyMd: "골라 주세요",
      components: PICKER,
    });
    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: 1 });
    return { ...t, conversationId, card };
  }

  it("한도면 RUN_LIMIT — 상호작용을 저장·소비하지 않는다(「이전 대화」가 없는 채널)", async () => {
    const t = await conversationSetup({ legacy: false });
    await expect(interact(t.deps, t.click(t.card, "go"))).rejects.toMatchObject({
      body: { code: "RUN_LIMIT" },
    });
    expect(await t.interactionRows()).toEqual([]);
    expect((await getMessage(t.db, t.card.id))?.componentState?.consumed).toEqual([]);
    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it("run_limit 알림은 「이전 대화」가 아니라 카드가 있는 대화 B 에 남는다", async () => {
    const t = await conversationSetup({ legacy: true });
    await expect(interact(t.deps, t.click(t.card, "go"))).rejects.toMatchObject({
      body: { code: "RUN_LIMIT" },
    });
    const notices = (await listMessages(t.db, t.channel.id, { limit: 50 })).messages.filter(
      (m) => m.systemMeta?.kind === "run_limit",
    );
    expect(notices.map((m) => m.conversationId)).toEqual([t.conversationId]);
  });
});
