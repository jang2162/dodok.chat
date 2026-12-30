import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  type Attachment,
  InboundDeliver,
  type Message,
  messageLinkPath,
  type Run,
  type RunTriggerKind,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid, version } from "uuid";
import { describe, expect, it, vi } from "vitest";
import { type DbOrTx, one, sole } from "../src/db/client";
import {
  agents,
  attachments,
  channelMembers,
  channels,
  componentInteractions,
  gateways,
  memberships,
  users,
} from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { toAttachment } from "../src/modules/attachments/service";
import { addMember, updateAgentMember, updateChannel } from "../src/modules/channels/service";
import {
  createAgentMessage,
  createAutomationMessage,
  createSystemMessage,
  createUserMessage,
} from "../src/modules/messages/service";
import { deleteAutomation, insertAutomation } from "../src/modules/automations/store";
import {
  type InboundTrigger,
  attachmentPlaceholder,
  buildInboundDeliver,
  DM_RELAY_RULES,
  deliveredCursorOf,
  linkedMessagesFor,
  withDeliveredUpTo,
} from "../src/modules/runs/context";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { insertRun } from "../src/modules/runs/store";
import { deleteInvite, insertInvite } from "../src/modules/conversations/invited-agents";
import { ensureSession } from "../src/modules/sessions/service";
import { insertSubsession } from "../src/modules/subsessions/store";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb, inOrg, tid } from "./helpers/db";
import {
  channelConversation,
  createDirectChannelForTest,
  createDmChannelForTest,
  seedChannelWithAgent,
  seedConversation,
} from "./helpers/seed";

/** 서술 속 @핸들도 릴레이가 된다(docs/guides/agent-guide.md 「릴레이 — 에이전트가 에이전트를 부를 때」) — 부를 때만 @ 를 쓰게 한다 */
const rule = (turns: number) =>
  `다른 에이전트에게 일을 넘길 때만 @핸들을 쓰세요 — @멘션하면 그 에이전트가 이어받습니다(최대 ${turns}턴). 언급만 할 때는 @ 없이 이름만 쓰세요.`;

/** 브리지 첨부를 올린 러너 토큰 — 에이전트 정본은 uploadedBy 로 이 토큰을 대야 묶는다 */
const RUNNER = tid("runner-token-1");

/** 첨부 행을 바로 넣는다 — 블롭 없이 묶기·문맥만 볼 때 */
async function insertAttachment(
  db: DbOrTx,
  opts: {
    channelId: string;
    uploaderType?: "user" | "bridge";
    uploaderId?: string;
    kind?: "image" | "file";
    name?: string;
  },
): Promise<Attachment> {
  const file = opts.kind === "file";
  const row = await sole(
    db
      .insert(attachments)
      .values({
        id: uuid(),
        channelId: opts.channelId,
        uploaderType: opts.uploaderType ?? "user",
        uploaderId: opts.uploaderType === "bridge" ? RUNNER : (opts.uploaderId ?? null),
        kind: opts.kind ?? "image",
        name: opts.name ?? "a.png",
        mime: file ? "application/pdf" : "image/png",
        size: 10,
        width: file ? null : 4,
        height: file ? null : 3,
        sha256: "0".repeat(64),
        messageId: null,
        createdAt: new Date(),
      })
      .returning(),
  );
  return toAttachment(row);
}

async function setup() {
  const db = await newTestDb();
  const bus = new ServerBus();
  const adapter = new FakeAdapter();
  const logger = { warn: vi.fn() };
  const { workspaceId, userId, agentId: devId, channelId } = await seedChannelWithAgent(db);
  // providerAgentId·name 을 handle 과 다르게 두어 각 필드의 출처를 가른다
  await db.update(agents).set({ providerAgentId: "dev-main", name: "Dev" }).where(eq(agents.id, devId));
  const fin = await createAgent(db, { workspaceId, providerAgentId: "fin", handle: "fin", name: "Fin" });
  await addMember(db, channelId, { memberType: "agent", memberId: fin.id }, logger);

  let n = 0;
  const say = async (bodyMd: string, threadRootId?: string) =>
    createUserMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      authorId: userId,
      bodyMd,
      clientMsgId: `c${++n}`,
      threadRootId,
    });
  const agentSays = async (agentId: string, bodyMd: string, threadRootId?: string) =>
    createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId,
      externalId: `o${++n}`,
      bodyMd,
      threadRootId,
    });

  const deliver = async (
    trigger: InboundTrigger,
    opts: { run?: Partial<Run>; needsPromptContext?: boolean; now?: Date } = {},
  ) => {
    const agentId = opts.run?.agentId ?? devId;
    const { session } = await ensureSession(db, adapter, {
      conversationId: await channelConversation(db, channelId),
      agentId,
      threadRootId: opts.run?.threadRootId,
    });
    const run: Run = {
      id: uuid(),
      channelId,
      conversationId: await channelConversation(db, channelId),
      agentId,
      triggerKind: "mention",
      triggerMessageId: trigger.message?.id,
      rootMessageId: trigger.message?.id ?? uuid(),
      relayDepth: 0,
      sessionKey: session.sessionKey,
      status: "queued",
      hasCanonical: false,
      createdAt: new Date().toISOString(),
      ...opts.run,
    };
    const inbound = await buildInboundDeliver(db, {
      run,
      trigger,
      session,
      needsPromptContext: opts.needsPromptContext ?? false,
      now: opts.now,
    });
    return { inbound, run, session };
  };

  const interactionOn = async (messageId: string, componentId: string) => {
    const id = uuid();
    await db
      .insert(componentInteractions)
      .values({ id, messageId, componentId, userId, itemId: "ok", values: {}, createdAt: new Date() });
    return id;
  };

  return {
    db,
    bus,
    logger,
    workspaceId,
    userId,
    devId,
    finId: fin.id,
    channelId,
    conversationId: await channelConversation(db, channelId),
    say,
    agentSays,
    deliver,
    interactionOn,
  };
}

describe("buildInboundDeliver", () => {
  it("메시지 트리거: 봉투 필드와 message 를 채우고 InboundDeliver 계약을 통과한다", async () => {
    const { channelId, devId, finId, say, agentSays, deliver } = await setup();
    const trigger = await say("@dev @fin 안녕 @nobody");
    const { inbound, run } = await deliver({ message: trigger });

    expect(InboundDeliver.safeParse(inbound).success).toBe(true);
    expect(version(inbound.deliveryId)).toBe(7);
    expect(inbound).toEqual({
      deliveryId: inbound.deliveryId,
      kind: "message",
      channelId,
      conversationId: trigger.conversationId,
      conversationTitle: "테스트 세션",
      // 일반 채널 런만 채널 이름 — 플러그인이 OpenClaw 대화 라벨에 쓴다
      channelName: "general",
      agentId: "dev-main",
      sessionKey: `agent:dev-main:dodok:channel:${trigger.conversationId}`,
      runId: run.id,
      message: {
        id: trigger.id,
        author: { type: "user", handle: "owner", displayName: "owner" },
        text: "@dev @fin 안녕 @nobody",
        attachments: [],
        ts: trigger.createdAt,
      },
      context: {
        recentMessages: [],
        participants: expect.any(Array),
        relayRules: rule(4),
        timeZone: "Asia/Seoul",
      },
      options: {},
    });
    expect((await deliver({ message: trigger })).inbound.deliveryId).not.toBe(inbound.deliveryId);

    // 에이전트가 쓴 메시지로 다른 에이전트 런(릴레이)
    const relay = await agentSays(devId, "@fin 넘겨요");
    const { inbound: toFin } = await deliver(
      { message: relay },
      { run: { agentId: finId, triggerKind: "relay" } },
    );
    expect(InboundDeliver.safeParse(toFin).success).toBe(true);
    expect(toFin).toMatchObject({
      kind: "message",
      agentId: "fin",
      sessionKey: `agent:fin:dodok:channel:${relay.conversationId}`,
      message: {
        id: relay.id,
        author: { type: "agent", handle: "dev", displayName: "Dev" },
        text: "@fin 넘겨요",
      },
    });
  });

  it("recentMessages 는 트리거 이전 normal 메시지 최근 20개 — 시스템·트리거·이후 메시지 제외, 오름차순, renderForAgent", async () => {
    const { db, bus, channelId, devId, say, agentSays, deliver } = await setup();
    for (let i = 1; i <= 20; i++) await say(`m${i}`);
    await createSystemMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      kind: "info",
      bodyMd: "시스템 안내",
    });
    const fromDev = await agentSays(devId, "@fin @owner 확인해 줘");
    const last = await say("@dev 한 줄 더");
    const trigger = await say("@dev 요약해");
    await say("트리거 뒤");

    const { inbound } = await deliver({ message: trigger });
    const recent = inbound.context.recentMessages;
    expect(InboundDeliver.safeParse(inbound).success).toBe(true);
    expect(recent).toHaveLength(20);
    expect(recent.map((m) => m.text)).toEqual([
      ...Array.from({ length: 18 }, (_, i) => `m${i + 3}`),
      "@fin @owner 확인해 줘",
      "@dev 한 줄 더",
    ]);
    expect(recent[0]?.author).toEqual({ type: "user", handle: "owner", displayName: "owner" });
    expect(recent[18]).toEqual({
      author: { type: "agent", handle: "dev", displayName: "Dev" },
      text: "@fin @owner 확인해 줘",
      ts: fromDev.createdAt,
    });
    expect(recent[19]?.ts).toBe(last.createdAt);
  });

  describe("첨부(스펙 4.5)", () => {
    it("트리거 메시지의 첨부는 message.attachments 에 그대로 — 사람 이미지도, 릴레이된 에이전트 이미지도", async () => {
      const { db, bus, channelId, userId, devId, finId, deliver } = await setup();
      const img = await insertAttachment(db, { channelId, uploaderId: userId });
      const mine = await createUserMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        authorId: userId,
        bodyMd: "",
        clientMsgId: "img",
        attachments: [img.id],
      });
      const { inbound } = await deliver({ message: mine });
      expect(InboundDeliver.safeParse(inbound).success).toBe(true);
      // [Review Focus 3] 본문이 비어도 이미지는 실린다 — 트리거 텍스트에 자리표시를 붙이지 않는다(플러그인 몫, 스펙 5.1-4)
      expect(inbound.message).toMatchObject({ text: "", attachments: [img] });

      const chart = await insertAttachment(db, { channelId, uploaderType: "bridge", name: "chart.png" });
      const relay = await createAgentMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        agentId: devId,
        externalId: "o-chart",
        bodyMd: "@fin 이 차트 봐",
        attachmentIds: [chart.id],
        uploadedBy: { runnerTokenId: RUNNER },
      });
      const { inbound: toFin } = await deliver(
        { message: relay },
        { run: { agentId: finId, triggerKind: "relay" } },
      );
      expect(toFin.message).toMatchObject({ text: "@fin 이 차트 봐", attachments: [chart] });
    });

    it("이전 메시지 줄은 자리표시로만 — 「본문\n[이미지 2장] [파일: a.pdf]」, 본문이 비면 자리표시만, 경로·URL 은 어디에도 없다", async () => {
      const { db, bus, channelId, userId, devId, say, deliver } = await setup();
      const withBody = await createAgentMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        agentId: devId,
        externalId: "o1",
        bodyMd: "본문",
        attachmentIds: [
          (await insertAttachment(db, { channelId, uploaderType: "bridge", name: "x.png" })).id,
          (await insertAttachment(db, { channelId, uploaderType: "bridge", kind: "file", name: "a.pdf" })).id,
          (await insertAttachment(db, { channelId, uploaderType: "bridge", name: "y.png" })).id,
        ],
        uploadedBy: { runnerTokenId: RUNNER },
      });
      expect(withBody.attachments).toHaveLength(3);
      await createAgentMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        agentId: devId,
        externalId: "o2",
        bodyMd: "",
        attachmentIds: [
          (await insertAttachment(db, { channelId, uploaderType: "bridge", name: "x.png" })).id,
          (await insertAttachment(db, { channelId, uploaderType: "bridge", name: "y.png" })).id,
          (await insertAttachment(db, { channelId, uploaderType: "bridge", kind: "file", name: "a.pdf" })).id,
        ],
        uploadedBy: { runnerTokenId: RUNNER },
      });
      await say("글만");
      const img = await insertAttachment(db, { channelId, uploaderId: userId });
      const trigger = await createUserMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        authorId: userId,
        bodyMd: "@dev 봐 줘",
        clientMsgId: "t",
        attachments: [img.id],
      });

      const { inbound } = await deliver({ message: trigger });
      expect(inbound.context.recentMessages.map((m) => m.text)).toEqual([
        "본문\n[이미지 2장] [파일: a.pdf]",
        "[이미지 2장] [파일: a.pdf]",
        "글만",
      ]);
      const texts = [inbound.message.text, ...inbound.context.recentMessages.map((m) => m.text)].join("\n");
      expect(texts).not.toContain("artifact://");
      expect(texts).not.toMatch(/(^|\s)\//m);
    });

    it("attachmentPlaceholder — 이미지는 장 수 하나로, 파일은 이름마다, 없으면 빈 문자열", async () => {
      const { db, channelId } = await setup();
      const image = await insertAttachment(db, { channelId, uploaderType: "bridge" });
      const file = async (name: string) =>
        insertAttachment(db, { channelId, uploaderType: "bridge", kind: "file", name });
      expect(attachmentPlaceholder([])).toBe("");
      expect(attachmentPlaceholder([image])).toBe("[이미지 1장]");
      expect(attachmentPlaceholder([await file("보고서 최종.pdf"), await file("b.csv")])).toBe(
        "[파일: 보고서 최종.pdf] [파일: b.csv]",
      );
    });
  });

  it("participants 는 채널 멤버 전부이고 isSelf 는 이 런의 에이전트 하나", async () => {
    const { finId, say, deliver } = await setup();
    const trigger = await say("@fin 안녕");

    const { inbound } = await deliver({ message: trigger }, { run: { agentId: finId } });
    expect(inbound.context.participants).toEqual([
      { type: "user", handle: "owner", displayName: "owner", isSelf: false },
      { type: "agent", handle: "dev", displayName: "Dev", isSelf: false },
      { type: "agent", handle: "fin", displayName: "Fin", isSelf: true },
    ]);
    expect(inbound.context.participants.filter((p) => p.isSelf)).toHaveLength(1);
  });

  it("context.timeZone 은 워크스페이스 시간대 — 운영 설정을 바꾸면 따라온다(헤더 시각 기준)", async () => {
    const { db, workspaceId, say, deliver } = await setup();
    expect((await deliver({ message: await say("@dev 하나") })).inbound.context.timeZone).toBe("Asia/Seoul");
    await patchOpsSettings(db, workspaceId, { timeZone: "America/New_York" });
    expect((await deliver({ message: await say("@dev 둘") })).inbound.context.timeZone).toBe(
      "America/New_York",
    );
  });

  it("relayRules — allowPairs 가 all 이면 최대 턴만", async () => {
    const { db, channelId, say, deliver } = await setup();
    expect((await deliver({ message: await say("@dev") })).inbound.context.relayRules).toBe(
      "다른 에이전트에게 일을 넘길 때만 @핸들을 쓰세요 — @멘션하면 그 에이전트가 이어받습니다(최대 4턴). 언급만 할 때는 @ 없이 이름만 쓰세요.",
    );
    await updateChannel(db, channelId, { relayPolicy: { maxRelayTurns: 7 } });
    expect((await deliver({ message: await say("@dev 다시") })).inbound.context.relayRules).toBe(rule(7));
  });

  it("relayRules — allowPairs 제한이면 이 에이전트가 부를 수 있는 채널 에이전트 핸들을 나열한다", async () => {
    const { db, workspaceId, userId, logger, channelId, devId, finId, say, deliver } = await setup();
    const ops = await createAgent(db, { workspaceId, providerAgentId: "ops", handle: "ops", name: "Ops" });
    await addMember(db, channelId, { memberType: "agent", memberId: ops.id }, logger);
    const ghost = await createAgent(db, {
      workspaceId,
      providerAgentId: "ghost",
      handle: "ghost",
      name: "Ghost",
    }); // 채널 밖
    await updateChannel(db, channelId, {
      relayPolicy: {
        maxRelayTurns: 2,
        allowPairs: [
          { from: devId, to: finId },
          { from: devId, to: devId },
          { from: devId, to: userId }, // 사람 id — 에이전트가 아니므로 나열하지 않는다
          { from: devId, to: ghost.id },
          { from: finId, to: devId },
          { from: devId, to: ops.id },
          { from: devId, to: finId },
        ],
      },
    });
    const trigger = await say("@dev @fin @ops");

    expect((await deliver({ message: trigger })).inbound.context.relayRules).toBe(
      `${rule(2)} 당신이 부를 수 있는 에이전트: @fin, @ops.`,
    );
    expect(
      (await deliver({ message: trigger }, { run: { agentId: finId } })).inbound.context.relayRules,
    ).toBe(`${rule(2)} 당신이 부를 수 있는 에이전트: @dev.`);
    expect(
      (await deliver({ message: trigger }, { run: { agentId: ops.id } })).inbound.context.relayRules,
    ).toBe(`${rule(2)} 당신은 다른 에이전트를 부를 수 없습니다.`);
  });

  it("channelPrompt 는 needsPromptContext 이고 채널 prompt 가 있을 때만", async () => {
    const { db, channelId, say, deliver } = await setup();
    const trigger = await say("@dev");
    expect(
      (await deliver({ message: trigger }, { needsPromptContext: true })).inbound.context,
    ).not.toHaveProperty("channelPrompt");

    await updateChannel(db, channelId, { prompt: "한국어로 짧게" });
    const without = (await deliver({ message: trigger }, { needsPromptContext: false })).inbound;
    expect(without.context).not.toHaveProperty("channelPrompt");
    expect(without.context).not.toHaveProperty("promptOverride");

    const withPrompt = (await deliver({ message: trigger }, { needsPromptContext: true })).inbound;
    expect(InboundDeliver.safeParse(withPrompt).success).toBe(true);
    expect(withPrompt.context.channelPrompt).toBe("한국어로 짧게");
  });

  it("promptOverride 는 이 에이전트 멤버에 있으면 needsPromptContext 와 무관하게 항상", async () => {
    const { db, logger, channelId, devId, finId, say, deliver } = await setup();
    await updateAgentMember(db, channelId, devId, { promptOverride: "리뷰어처럼 답해" }, logger);
    const trigger = await say("@dev @fin");

    const dev = (await deliver({ message: trigger }, { needsPromptContext: false })).inbound;
    expect(InboundDeliver.safeParse(dev).success).toBe(true);
    expect(dev.context.promptOverride).toBe("리뷰어처럼 답해");
    expect(dev.context).not.toHaveProperty("channelPrompt");
    expect(
      (await deliver({ message: trigger }, { needsPromptContext: true })).inbound.context.promptOverride,
    ).toBe("리뷰어처럼 답해");
    expect(
      (await deliver({ message: trigger }, { run: { agentId: finId } })).inbound.context,
    ).not.toHaveProperty("promptOverride");
  });

  it("gather trigger: system author, interaction kind, recent messages include member replies after M", async () => {
    const { channelId, devId, finId, say, agentSays, deliver } = await setup();
    await say("m1");
    const m = await agentSays(devId, "@fin 맡김");
    await agentSays(finId, "fin 의 보고");
    const now = new Date("2026-12-02T03:00:00.000Z");
    const { inbound } = await deliver(
      { gather: { messageId: m.id, text: "[위임 결과] 맡긴 글: @fin 맡김" } },
      { run: { triggerKind: "gather", triggerMessageId: m.id, rootMessageId: m.id }, now },
    );
    expect(InboundDeliver.safeParse(inbound).success).toBe(true);
    expect(inbound).toMatchObject({
      kind: "interaction",
      channelId,
      message: {
        id: m.id,
        author: { type: "system", handle: "dodok", displayName: "위임 결과" },
        text: "[위임 결과] 맡긴 글: @fin 맡김",
        attachments: [],
        ts: now.toISOString(),
      },
    });
    expect(inbound.context.recentMessages.map((r) => r.text)).toEqual(["m1", "@fin 맡김", "fin 의 보고"]);
  });

  it("상호작용·이어가기 트리거: 누른 사람이 author, text 는 interactionText, ts 는 now, recentMessages 는 그 메시지까지", async () => {
    const { db, bus, channelId, devId, finId, say, deliver, interactionOn } = await setup();
    await say("m1");
    const card = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId: devId,
      externalId: "o-card",
      bodyMd: "@owner 골라 주세요",
      components: { blocks: [{ type: "actions", items: [{ type: "button", id: "ok", label: "확인" }] }] },
    });
    await say("카드 뒤");
    const now = new Date("2026-09-15T03:00:00.000Z");
    const text =
      '[dodok interaction] user=@owner kind=button component=c item=ok\n@owner 님이 "확인" 버튼을 눌렀습니다.';

    const { inbound } = await deliver(
      { interactionText: text, interactionMessageId: card.id },
      {
        run: {
          triggerKind: "interaction",
          triggerInteractionId: await interactionOn(card.id, card.components?.id ?? ""),
        },
        now,
      },
    );
    expect(InboundDeliver.safeParse(inbound).success).toBe(true);
    expect(inbound).toMatchObject({
      kind: "interaction",
      agentId: "dev-main",
      message: {
        id: card.id,
        author: { type: "user", handle: "owner", displayName: "owner" },
        text,
        attachments: [],
        ts: now.toISOString(),
      },
    });
    expect(inbound.context.recentMessages.map((m) => m.text)).toEqual(["m1", "@owner 골라 주세요"]);

    // relay_limit 카드의 이어가기 — 카드 자체는 시스템 메시지라 recentMessages 에 없다
    const limit = await createSystemMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      kind: "relay_limit",
      bodyMd: "릴레이 한도(4턴)에 도달했습니다.",
      components: {
        blocks: [{ type: "actions", items: [{ type: "button", id: "continue_relay", label: "이어가기" }] }],
      },
    });
    await say("한도 뒤");
    const { inbound: cont } = await deliver(
      { interactionText: "이어가기", interactionMessageId: limit.id },
      {
        run: {
          agentId: finId,
          triggerKind: "continue",
          rootMessageId: limit.id,
          triggerInteractionId: await interactionOn(limit.id, limit.components?.id ?? ""),
        },
        now,
      },
    );
    expect(InboundDeliver.safeParse(cont).success).toBe(true);
    expect(cont).toMatchObject({
      kind: "continue",
      agentId: "fin",
      message: {
        id: limit.id,
        author: { type: "user", handle: "owner" },
        text: "이어가기",
        ts: now.toISOString(),
      },
    });
    expect(cont.context.recentMessages.map((m) => m.text)).toEqual(["m1", "@owner 골라 주세요", "카드 뒤"]);
  });

  describe("스레드 런(스펙 2.3)", () => {
    it("threadId·스레드 세션 키, context.thread 는 루트와 트리거 앞 스레드 답글, 채널 대화(recentMessages)는 빈 배열", async () => {
      const { db, bus, channelId, devId, finId, say, agentSays, deliver } = await setup();
      await say("채널 앞");
      const root = await agentSays(finId, "루트 본문 @dev");
      const other = await say("다른 루트");
      await say("다른 스레드 답", other.id);
      await say("답 1", root.id);
      await agentSays(devId, "답 2", root.id);
      await createSystemMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        kind: "info",
        bodyMd: "시스템",
        threadRootId: root.id,
      });
      await say("채널 사이");
      const trigger = await say("@dev 답 3", root.id);
      await say("답 4(뒤)", root.id);

      const { inbound } = await deliver({ message: trigger }, { run: { threadRootId: root.id } });
      expect(InboundDeliver.safeParse(inbound).success).toBe(true);
      expect(inbound.threadId).toBe(root.id);
      expect(inbound.sessionKey).toBe(
        `agent:dev-main:dodok:channel:${await channelConversation(db, channelId)}:thread:${root.id}`,
      );
      expect(inbound.context.recentMessages).toEqual([]);
      expect(inbound.context.thread).toEqual({
        root: {
          author: { type: "agent", handle: "fin", displayName: "Fin" },
          text: "루트 본문 @dev",
          ts: root.createdAt,
        },
        recentMessages: [
          expect.objectContaining({ text: "답 1", author: expect.objectContaining({ type: "user" }) }),
          expect.objectContaining({ text: "답 2", author: expect.objectContaining({ handle: "dev" }) }),
        ],
      });
    });

    it("스레드 최근 메시지는 트리거 앞 최대 20개, 루트 본문은 4,000자에서 자른다", async () => {
      const { say, deliver } = await setup();
      const root = await say("가".repeat(4100));
      for (let i = 1; i <= 22; i++) await say(`r${i}`, root.id);
      const trigger = await say("@dev 마지막", root.id);
      const { inbound } = await deliver({ message: trigger }, { run: { threadRootId: root.id } });
      expect(InboundDeliver.safeParse(inbound).success).toBe(true);
      expect(inbound.context.thread?.root.text).toBe("가".repeat(4000));
      expect(inbound.context.thread?.recentMessages.map((m) => m.text)).toEqual(
        Array.from({ length: 20 }, (_, i) => `r${i + 3}`),
      );
    });

    it("상호작용 트리거가 스레드 안 카드면 그 카드까지의 스레드 답글", async () => {
      const { db, bus, channelId, devId, say, deliver, interactionOn } = await setup();
      const root = await say("루트");
      await say("앞 답", root.id);
      const card = await createAgentMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        agentId: devId,
        externalId: "o-thread-card",
        bodyMd: "골라 주세요",
        threadRootId: root.id,
        components: { blocks: [{ type: "actions", items: [{ type: "button", id: "ok", label: "확인" }] }] },
      });
      await say("뒤 답", root.id);
      const { inbound } = await deliver(
        { interactionText: "확인", interactionMessageId: card.id },
        {
          run: {
            triggerKind: "interaction",
            threadRootId: root.id,
            triggerInteractionId: await interactionOn(card.id, card.components?.id ?? ""),
          },
        },
      );
      expect(inbound.threadId).toBe(root.id);
      expect(inbound.context.recentMessages).toEqual([]);
      expect(inbound.context.thread?.recentMessages.map((m) => m.text)).toEqual(["앞 답", "골라 주세요"]);
    });

    it("채널 런의 recentMessages 에는 스레드 답글이 없다 — threadId·thread 도 없다", async () => {
      const { say, deliver } = await setup();
      const root = await say("루트");
      await say("스레드 답", root.id);
      const trigger = await say("@dev 채널");
      const { inbound } = await deliver({ message: trigger });
      expect(inbound.context.recentMessages.map((m) => m.text)).toEqual(["루트"]);
      expect(inbound).not.toHaveProperty("threadId");
      expect(inbound.context).not.toHaveProperty("thread");
    });
  });

  describe("자동화 작성자(자동화 스펙 「인바운드 작성자」 절)", () => {
    const automationIn = async (t: Awaited<ReturnType<typeof setup>>, name: string) => {
      const now = new Date();
      return insertAutomation(t.db, {
        id: uuid(),
        workspaceId: t.workspaceId,
        name,
        channelId: t.channelId,
        kind: "webhook",
        bodyMd: "@dev 봐 줘",
        enabled: true,
        createdBy: t.userId,
        createdAt: now,
        updatedAt: now,
      });
    };

    it("트리거·최근 대화의 자동화 글은 system:automation 꼴 — displayName 은 「자동화 <이름>」", async () => {
      const t = await setup();
      const morning = await automationIn(t, "아침 점검");
      const deploy = await automationIn(t, "배포 알림");
      const earlier = await createAutomationMessage(t.db, t.bus, {
        conversationId: t.conversationId,
        automationId: deploy.id,
        bodyMd: "배포 끝",
      });
      const trigger = await createAutomationMessage(t.db, t.bus, {
        conversationId: t.conversationId,
        automationId: morning.id,
        bodyMd: "@dev 점검해 줘",
      });
      const { inbound } = await t.deliver({ message: trigger });
      expect(InboundDeliver.safeParse(inbound).success).toBe(true);
      expect(inbound.message).toMatchObject({
        id: trigger.id,
        author: { type: "system", handle: "automation", displayName: "자동화 아침 점검" },
        text: "@dev 점검해 줘",
      });
      expect(inbound.context.recentMessages).toEqual([
        {
          author: { type: "system", handle: "automation", displayName: "자동화 배포 알림" },
          text: "배포 끝",
          ts: earlier.createdAt,
        },
      ]);
    });

    it("[Review Focus 5] 자동화를 지운 뒤 그 글이 문맥에 실려도 던지지 않는다 — displayName 「자동화」", async () => {
      const t = await setup();
      const gone = await automationIn(t, "지울 것");
      const old = await createAutomationMessage(t.db, t.bus, {
        conversationId: t.conversationId,
        automationId: gone.id,
        bodyMd: "옛 알림",
      });
      await deleteAutomation(t.db, t.workspaceId, gone.id);
      const trigger = await t.say("@dev 위 알림 봐 줘");
      const { inbound } = await t.deliver({ message: trigger });
      expect(InboundDeliver.safeParse(inbound).success).toBe(true);
      expect(inbound.context.recentMessages).toEqual([
        {
          author: { type: "system", handle: "automation", displayName: "자동화" },
          text: "옛 알림",
          ts: old.createdAt,
        },
      ]);
      // 지운 자동화의 글이 트리거여도 같다
      expect((await t.deliver({ message: old })).inbound.message.author).toEqual({
        type: "system",
        handle: "automation",
        displayName: "자동화",
      });
    });
  });
});

describe("buildInboundDeliver — 세션에 초대한 에이전트 [세션 에이전트 초대 스펙 5.2]", () => {
  /** guest 는 채널 밖 에이전트 — 세션 A(channelConversation)에만 초대한다. B 는 같은 채널의 다른 세션 */
  async function inviteSetup() {
    const t = await setup();
    const guest = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "guest",
      handle: "guest",
      name: "Guest",
    });
    const sessionB = await seedConversation(t.db, t.channelId);
    await insertInvite(t.db, { conversationId: t.conversationId, agentId: guest.id, invitedBy: t.userId });
    const adapter = new FakeAdapter();
    let n = 0;
    const deliverIn = async (conversationId: string, agentId: string, bodyMd: string) => {
      const message = await createUserMessage(t.db, t.bus, {
        conversationId,
        authorId: t.userId,
        bodyMd,
        clientMsgId: `inv${++n}`,
      });
      const { session } = await ensureSession(t.db, adapter, { conversationId, agentId });
      const run: Run = {
        id: uuid(),
        channelId: t.channelId,
        conversationId,
        agentId,
        triggerKind: "mention",
        triggerMessageId: message.id,
        rootMessageId: message.id,
        relayDepth: 0,
        sessionKey: session.sessionKey,
        status: "queued",
        hasCanonical: false,
        createdAt: new Date().toISOString(),
      };
      return buildInboundDeliver(t.db, { run, trigger: { message }, session, needsPromptContext: false });
    };
    return { ...t, guest, sessionB, deliverIn };
  }

  it("그 세션의 실행 참여자에 초대한 에이전트가 invited 로 실린다 — 자기 자신이어도", async () => {
    const t = await inviteSetup();
    const fromDev = await t.deliverIn(t.conversationId, t.devId, "@dev @guest 봐 줘");
    expect(fromDev.context.participants).toEqual([
      { type: "user", handle: "owner", displayName: "owner", isSelf: false },
      { type: "agent", handle: "dev", displayName: "Dev", isSelf: true },
      { type: "agent", handle: "fin", displayName: "Fin", isSelf: false },
      { type: "agent", handle: "guest", displayName: "Guest", isSelf: false, invited: true },
    ]);
    // 본문의 @guest 는 토큰이 됐다가 에이전트에게 다시 @guest 로 풀린다(@unknown 이 아니다)
    expect(fromDev.message.text).toBe("@dev @guest 봐 줘");
    const fromGuest = await t.deliverIn(t.conversationId, t.guest.id, "@guest 안녕");
    expect(fromGuest.context.participants.find((p) => p.isSelf)).toEqual({
      type: "agent",
      handle: "guest",
      displayName: "Guest",
      isSelf: true,
      invited: true,
    });
  });

  it("같은 채널의 다른 세션 실행에는 초대한 에이전트가 참여자에 없다 [Review Focus 1]", async () => {
    const t = await inviteSetup();
    const inbound = await t.deliverIn(t.sessionB, t.devId, "@dev 다른 세션");
    expect(inbound.context.participants.map((p) => p.handle)).toEqual(["owner", "dev", "fin"]);
    expect(inbound.context.participants.some((p) => "invited" in p)).toBe(false);
  });

  it("허용 목록 채널의 릴레이 규칙 — 채널 에이전트는 초대한 에이전트를, 초대한 에이전트는 그 세션의 다른 에이전트 모두를 부를 수 있다(I11)", async () => {
    const t = await inviteSetup();
    await updateChannel(t.db, t.channelId, {
      relayPolicy: { maxRelayTurns: 3, allowPairs: [{ from: t.devId, to: t.finId }] },
    });
    expect((await t.deliverIn(t.conversationId, t.devId, "@dev")).context.relayRules).toBe(
      `${rule(3)} 당신이 부를 수 있는 에이전트: @fin, @guest.`,
    );
    expect((await t.deliverIn(t.conversationId, t.finId, "@fin")).context.relayRules).toBe(
      `${rule(3)} 당신이 부를 수 있는 에이전트: @guest.`,
    );
    expect((await t.deliverIn(t.conversationId, t.guest.id, "@guest")).context.relayRules).toBe(
      `${rule(3)} 당신이 부를 수 있는 에이전트: @dev, @fin.`,
    );
    // 다른 세션의 dev 는 초대와 무관하다
    expect((await t.deliverIn(t.sessionB, t.devId, "@dev")).context.relayRules).toBe(
      `${rule(3)} 당신이 부를 수 있는 에이전트: @fin.`,
    );
  });
});

describe("buildInboundDeliver — DM(에이전트 DM 계획 PD8)", () => {
  async function dmSetup() {
    const db = await newTestDb();
    const bus = new ServerBus();
    const adapter = new FakeAdapter();
    const { workspaceId, userId, agentId, channelId: generalId } = await seedChannelWithAgent(db);
    await db.update(users).set({ handle: "mia" }).where(eq(users.id, userId));
    const dm = await createDmChannelForTest(db, { workspaceId, ownerId: userId, agentId });
    const conversationId = await seedConversation(db, dm.id, { title: "DM 세션" });
    const deliver = async (
      channelId: string,
      convId: string,
      bodyMd: string,
      needsPromptContext = false,
      runAgentId = agentId,
    ) => {
      const trigger = await createUserMessage(db, bus, {
        conversationId: convId,
        authorId: userId,
        bodyMd,
        clientMsgId: uuid(),
      });
      const { session } = await ensureSession(db, adapter, { conversationId: convId, agentId: runAgentId });
      const run: Run = {
        id: uuid(),
        channelId,
        conversationId: convId,
        agentId: runAgentId,
        triggerKind: "mention",
        triggerMessageId: trigger.id,
        rootMessageId: trigger.id,
        relayDepth: 0,
        sessionKey: session.sessionKey,
        status: "queued",
        hasCanonical: false,
        createdAt: new Date().toISOString(),
      };
      return buildInboundDeliver(db, { run, trigger: { message: trigger }, session, needsPromptContext });
    };
    return { db, workspaceId, userId, agentId, dm, conversationId, generalId, deliver };
  }

  it("DM 런은 dm.ownerHandle 을 싣고, 참여자는 주인과 나 — 일반 채널 런에는 dm 이 없다", async () => {
    const { db, dm, conversationId, generalId, deliver } = await dmSetup();
    const inbound = await deliver(dm.id, conversationId, "안녕 @dev");
    expect(InboundDeliver.safeParse(inbound).success).toBe(true);
    expect(inbound.dm).toEqual({ ownerHandle: "mia" });
    // DM 의 채널 이름은 사람이 지은 것이 아니다 — 라벨은 dm 이 만든다
    expect(inbound).not.toHaveProperty("channelName");
    expect(inbound.context.participants).toEqual([
      { type: "user", handle: "mia", displayName: "owner", isSelf: false },
      { type: "agent", handle: "dev", displayName: "dev", isSelf: true },
    ]);

    const general = await deliver(generalId, await channelConversation(db, generalId), "@dev 안녕");
    expect(general).not.toHaveProperty("dm");
    expect(general.channelName).toEqual(expect.any(String));
  });

  it("비공개 채널 런은 privateChannel 을 싣는다 — 공개 채널과 DM 에는 없다", async () => {
    const { db, dm, conversationId, generalId, deliver } = await dmSetup();
    const send = async () => deliver(generalId, await channelConversation(db, generalId), "@dev 안녕");
    expect(await send()).not.toHaveProperty("privateChannel");
    expect(await deliver(dm.id, conversationId, "안녕")).not.toHaveProperty("privateChannel");
    await db.update(channels).set({ kind: "private" }).where(eq(channels.id, generalId));
    expect(await send()).toMatchObject({ privateChannel: true, channelName: expect.any(String) });
  });

  it("그룹 DM 런에는 channelName 이 없다 — 라벨은 groupDm 이 만든다", async () => {
    const { db, workspaceId, userId, agentId, deliver } = await dmSetup();
    const otherId = uuid();
    await db.insert(users).values({
      id: otherId,
      workspaceId,
      handle: "kai",
      displayName: "kai",
      authProvider: "local",
      createdAt: new Date(),
    });
    await db.insert(memberships).values({ id: uuid(), workspaceId, userId: otherId, role: "member" });
    const direct = await createDirectChannelForTest(db, {
      workspaceId,
      createdBy: userId,
      userIds: [otherId],
      agentIds: [agentId],
    });
    const inbound = await deliver(direct.id, await channelConversation(db, direct.id), "@dev 안녕");
    expect(inbound.groupDm).toBe(true);
    expect(inbound).not.toHaveProperty("channelName");
  });

  it("DM 주인이 그 에이전트 Gateway 의 주인일 때만 dm.direct — 주인이 없거나(옛 Gateway) 다른 사람이면 싣지 않는다", async () => {
    const { db, workspaceId, userId, agentId, dm, conversationId, generalId, deliver } = await dmSetup();
    const gatewayId = (
      await one(db.select({ gatewayId: agents.gatewayId }).from(agents).where(eq(agents.id, agentId)))
    )?.gatewayId as string;
    const setOwner = async (ownerUserId: string | null) =>
      db.update(gateways).set({ ownerUserId }).where(eq(gateways.id, gatewayId));

    expect((await deliver(dm.id, conversationId, "주인 없음")).dm).toEqual({ ownerHandle: "mia" });

    await setOwner(userId);
    expect((await deliver(dm.id, conversationId, "주인 같음")).dm).toEqual({
      ownerHandle: "mia",
      direct: true,
    });
    // 일반 채널은 Gateway 주인이 같아도 dm 자체가 없다
    expect(
      await deliver(generalId, await channelConversation(db, generalId), "@dev 안녕"),
    ).not.toHaveProperty("dm");

    const other = uuid();
    await db.insert(users).values({
      id: other,
      workspaceId,
      handle: "kai",
      displayName: "Kai",
      authProvider: "local",
      createdAt: new Date(),
    });
    await setOwner(other);
    expect((await deliver(dm.id, conversationId, "다른 주인")).dm).toEqual({ ownerHandle: "mia" });

    // Gateway 가 없는 에이전트(러너 — gatewayId null)는 direct 가 없다
    await setOwner(userId);
    await db.update(agents).set({ gatewayId: null }).where(eq(agents.id, agentId));
    expect((await deliver(dm.id, conversationId, "러너")).dm).toEqual({ ownerHandle: "mia" });
  });

  it("초대가 있는 DM 세션은 1:1 이 아니다 — dm.direct 없음·참여자에 초대됨·릴레이 규칙은 relayRulesFor, 내보내면 다시 direct [I17]", async () => {
    const { db, workspaceId, userId, agentId, dm, conversationId, deliver } = await dmSetup();
    const gatewayId = (
      await one(db.select({ gatewayId: agents.gatewayId }).from(agents).where(eq(agents.id, agentId)))
    )?.gatewayId as string;
    await db.update(gateways).set({ ownerUserId: userId }).where(eq(gateways.id, gatewayId));
    const guest = await createAgent(db, {
      gatewayId,
      workspaceId,
      providerAgentId: "guest",
      handle: "guest",
      name: "guest",
    });
    const other = await seedConversation(db, dm.id, { title: "다른 DM 세션" });
    await insertInvite(db, { conversationId, agentId: guest.id, invitedBy: userId });

    const invitedRun = await deliver(dm.id, conversationId, "@guest 봐 줘");
    expect(invitedRun.dm).toEqual({ ownerHandle: "mia" });
    expect(invitedRun.context.participants).toEqual([
      { type: "user", handle: "mia", displayName: "owner", isSelf: false },
      { type: "agent", handle: "dev", displayName: "dev", isSelf: true },
      { type: "agent", handle: "guest", displayName: "guest", isSelf: false, invited: true },
    ]);
    expect(invitedRun.context.relayRules).not.toBe(DM_RELAY_RULES);
    expect(invitedRun.context.relayRules).toContain("@멘션하면 그 에이전트가 이어받습니다(최대 4턴)");

    // 같은 DM 의 다른 세션에는 초대가 없다 — 1:1 그대로
    const plain = await deliver(dm.id, other, "안녕");
    expect(plain.dm).toEqual({ ownerHandle: "mia", direct: true });
    expect(plain.context.relayRules).toBe(DM_RELAY_RULES);
    expect(plain.context.participants.map((p) => p.handle)).toEqual(["mia", "dev"]);

    await deleteInvite(db, { conversationId, agentId: guest.id });
    expect((await deliver(dm.id, conversationId, "내보냈어")).dm).toEqual({
      ownerHandle: "mia",
      direct: true,
    });
  });

  it("DM 의 지시(채널 프롬프트)는 원래 에이전트에게만 — 그 세션에 초대한 에이전트의 런에는 싣지 않는다 [I17]", async () => {
    const { db, workspaceId, userId, agentId, dm, conversationId, deliver } = await dmSetup();
    await db.update(channels).set({ prompt: "주인의 지시" }).where(eq(channels.id, dm.id));
    const gatewayId = (
      await one(db.select({ gatewayId: agents.gatewayId }).from(agents).where(eq(agents.id, agentId)))
    )?.gatewayId as string;
    const guest = await createAgent(db, {
      gatewayId,
      workspaceId,
      providerAgentId: "guest",
      handle: "guest",
      name: "guest",
    });
    await insertInvite(db, { conversationId, agentId: guest.id, invitedBy: userId });
    expect((await deliver(dm.id, conversationId, "@guest 봐 줘", true)).context.channelPrompt).toBe(
      "주인의 지시",
    );
    const asGuest = await deliver(dm.id, conversationId, "@guest 봐 줘", true, guest.id);
    expect(asGuest.context.participants.find((p) => p.isSelf)).toMatchObject({
      handle: "guest",
      invited: true,
    });
    expect(asGuest.context).not.toHaveProperty("channelPrompt");
  });

  it("DM 멤버 행에 다른 사람·에이전트가 섞여 있어도 헤더 참여자에는 싣지 않는다", async () => {
    const { db, workspaceId, dm, conversationId, deliver } = await dmSetup();
    const other = uuid();
    await db.insert(users).values({
      id: other,
      workspaceId,
      handle: "kim",
      displayName: "Kim",
      authProvider: "local",
      createdAt: new Date(),
    });
    const fin = await createAgent(db, { workspaceId, providerAgentId: "fin", handle: "fin", name: "Fin" });
    for (const [memberType, memberId] of [
      ["user", other],
      ["agent", fin.id],
    ] as const) {
      await db
        .insert(channelMembers)
        .values({ id: uuid(), channelId: dm.id, memberType, memberId, joinedAt: new Date() });
    }
    expect((await deliver(dm.id, conversationId, "안녕")).context.participants.map((p) => p.handle)).toEqual([
      "mia",
      "dev",
    ]);
  });

  it("DM 런의 릴레이 규칙은 「릴레이 없음」 고정 문구 — 일반 채널 런은 릴레이 정책 문구 그대로", async () => {
    const { db, dm, conversationId, generalId, deliver } = await dmSetup();
    expect((await deliver(dm.id, conversationId, "안녕")).context.relayRules).toBe(
      "DM 에는 릴레이가 없습니다 — @핸들은 글로만 남습니다.",
    );
    expect(
      (await deliver(generalId, await channelConversation(db, generalId), "@dev 안녕")).context.relayRules,
    ).toBe(rule(4));
  });

  it("「이 DM 의 지시」(DM 채널의 prompt)는 channelPrompt 로 — needsPromptContext 일 때만", async () => {
    const { db, dm, conversationId, deliver } = await dmSetup();
    await updateChannel(db, dm.id, { prompt: "짧게 답하세요" });
    expect((await deliver(dm.id, conversationId, "a", true)).context.channelPrompt).toBe("짧게 답하세요");
    expect((await deliver(dm.id, conversationId, "b", false)).context).not.toHaveProperty("channelPrompt");
  });
});

describe("buildInboundDeliver — 링크한 메시지(메시지 링크 스펙 「에이전트 문맥」)", () => {
  const ORIGIN = "https://app.test";

  async function linkSetup() {
    const db = await newTestDb();
    const bus = new ServerBus();
    const adapter = new FakeAdapter();
    const { workspaceId, userId, agentId, channelId } = await seedChannelWithAgent(db, {
      channelName: "dodok-dev",
    });
    // DM 링크 판정은 시킨 사람이 활성 멤버인지 본다(linkedConversationIds 의 roleOf) — 시드에는 membership 이 없다
    await db.insert(memberships).values({ id: uuid(), workspaceId, userId, role: "owner" });
    const general = await channelConversation(db, channelId);
    const dm = await createDmChannelForTest(db, { workspaceId, ownerId: userId, agentId });
    const dmConv = await seedConversation(db, dm.id, { title: "DM 세션" });
    const post = async (conversationId: string, bodyMd: string, threadRootId?: string) =>
      createUserMessage(db, bus, {
        conversationId,
        authorId: userId,
        bodyMd,
        clientMsgId: uuid(),
        ...(threadRootId ? { threadRootId } : {}),
      });
    const url = (m: Message) =>
      `${ORIGIN}${messageLinkPath({
        channelId: m.channelId,
        conversationId: m.conversationId,
        messageId: m.id,
        ...(m.threadRootId ? { threadRootId: m.threadRootId } : {}),
      })}`;
    /** 런 행을 넣는다 — DM 판정이 runs 를 읽는다(readableChannelSqlFor) */
    const runFor = async (
      trigger: Message,
      opts: { triggerKind?: RunTriggerKind; requestedBy?: string | null } = {},
    ) => {
      const { session } = await ensureSession(db, adapter, {
        conversationId: trigger.conversationId,
        agentId,
      });
      const run = await insertRun(db, {
        channelId: trigger.channelId,
        conversationId: trigger.conversationId,
        agentId,
        triggerKind: opts.triggerKind ?? "mention",
        triggerMessageId: trigger.id,
        rootMessageId: trigger.id,
        relayDepth: 0,
        sessionKey: session.sessionKey,
        requestedBy: opts.requestedBy === undefined ? userId : opts.requestedBy,
        createdAt: new Date(),
      });
      return { run, session };
    };
    const expand = async (
      trigger: Message,
      opts: { triggerKind?: RunTriggerKind; requestedBy?: string | null; origin?: string } = {},
    ) => {
      const { run, session } = await runFor(trigger, opts);
      const inbound = await buildInboundDeliver(db, {
        run,
        trigger: { message: trigger },
        session,
        needsPromptContext: false,
        origin: opts.origin ?? ORIGIN,
      });
      expect(InboundDeliver.safeParse(inbound).success).toBe(true);
      return inbound.context;
    };
    return {
      db,
      bus,
      workspaceId,
      userId,
      agentId,
      channelId,
      general,
      dm,
      dmConv,
      post,
      url,
      runFor,
      expand,
    };
  }

  it("일반 채널 메시지 링크 — 작성자 핸들·채널 이름·세션 제목·renderForAgent 본문이 실린다(릴레이도)", async () => {
    const { general, post, url, expand } = await linkSetup();
    const target = await post(general, "스키마 변경안 @dev 봐 주세요");
    const trigger = await post(general, `@dev [이 글](${url(target)}) 보고 해 줘.`);
    const expected = [
      {
        messageId: target.id,
        channelName: "dodok-dev",
        conversationTitle: "테스트 세션",
        author: { type: "user", handle: "owner" },
        text: "스키마 변경안 @dev 봐 주세요",
        ts: target.createdAt,
        attachments: [],
      },
    ];
    expect((await expand(trigger)).linkedMessages).toEqual(expected);
    expect((await expand(trigger, { triggerKind: "relay" })).linkedMessages).toEqual(expected);
    expect((await expand(trigger, { triggerKind: "auto_respond" })).linkedMessages).toEqual(expected);
  });

  it("다른 오리진·origin 없음이면 펼치지 않는다", async () => {
    const { db, general, post, url, expand, runFor } = await linkSetup();
    const target = await post(general, "본문");
    const trigger = await post(general, url(target));
    expect(await expand(trigger, { origin: "https://other.test" })).not.toHaveProperty("linkedMessages");
    const { run, session } = await runFor(trigger);
    expect(
      (
        await buildInboundDeliver(db, {
          run,
          trigger: { message: trigger },
          session,
          needsPromptContext: false,
        })
      ).context,
    ).not.toHaveProperty("linkedMessages");
  });

  it("시킨 사람이 쓴 글의 자기 에이전트 DM 링크는 일반 채널 런에도 실린다 — 그 런의 트리거 글이 링크한 대화만(⑦)", async () => {
    const { db, dm, general, dmConv, post, url, expand } = await linkSetup();
    const secret = await post(dmConv, "DM 의 비밀");
    expect((await expand(await post(general, `@dev ${url(secret)}`))).linkedMessages).toMatchObject([
      { messageId: secret.id, channelName: "DM", text: "DM 의 비밀" },
    ]);
    const inDm = (await expand(await post(dmConv, `이거 ${url(secret)}`))).linkedMessages;
    expect(inDm).toMatchObject([{ messageId: secret.id, channelName: "DM", text: "DM 의 비밀" }]);
    // 주소의 대화와 메시지의 대화가 다르면(손으로 고친 주소) 그 메시지는 빠진다 — 넓힌 것은 주소의 대화 하나다
    const otherConv = await seedConversation(db, dm.id, { title: "다른 세션" });
    const elsewhere = await post(otherConv, "다른 세션의 글");
    const forged = `${ORIGIN}${messageLinkPath({ channelId: dm.id, conversationId: dmConv, messageId: elsewhere.id })}`;
    expect(await expand(await post(general, `@dev ${forged}`))).not.toHaveProperty("linkedMessages");
  });

  it("시킨 사람이 참여한 그룹 DM 링크도 실리고, 시킨 사람이 아닌 사람이 쓴 글이면 빠진다", async () => {
    const { db, workspaceId, userId, general, post, url, expand } = await linkSetup();
    const otherId = uuid();
    await db.insert(users).values({
      id: otherId,
      workspaceId,
      handle: "mia",
      displayName: "mia",
      authProvider: "local",
      createdAt: new Date(),
    });
    await db.insert(memberships).values({ id: uuid(), workspaceId, userId: otherId, role: "member" });
    const direct = await createDirectChannelForTest(db, {
      workspaceId,
      createdBy: userId,
      userIds: [otherId],
    });
    const secret = await post(await channelConversation(db, direct.id), "그룹 DM 글");
    const trigger = await post(general, `@dev ${url(secret)}`);
    expect((await expand(trigger)).linkedMessages?.map((m) => m.messageId)).toEqual([secret.id]);
    // 트리거 글은 owner 가 썼는데 시킨 사람이 mia — 사슬을 시작한 사람이 붙인 링크가 아니라 넓히지 않는다
    expect(await expand(trigger, { requestedBy: otherId })).not.toHaveProperty("linkedMessages");
  });

  it("없는 id·다른 워크스페이스 메시지는 오류 없이 빠지고 읽을 수 있는 것만 남는다", async () => {
    const { db, bus, general, post, url, expand } = await linkSetup();
    const ok = await post(general, "남는 글");
    const foreign = await seedChannelWithAgent(db, { agentHandle: "dev2" });
    const theirs = await createUserMessage(inOrg(db, foreign.workspaceId), bus, {
      conversationId: foreign.conversationId,
      authorId: foreign.userId,
      bodyMd: "남의 워크스페이스",
      clientMsgId: uuid(),
    });
    const missing = `${ORIGIN}${messageLinkPath({ channelId: ok.channelId, conversationId: ok.conversationId, messageId: uuid() })}`;
    const trigger = await post(general, `${missing} ${url(theirs)} ${url(ok)}`);
    expect((await expand(trigger)).linkedMessages?.map((m) => m.messageId)).toEqual([ok.id]);
  });

  it("스레드 답글 링크는 threadRootId 와 루트를 싣는다", async () => {
    const { general, post, url, expand } = await linkSetup();
    const root = await post(general, "루트 본문");
    const reply = await post(general, "답글 본문", root.id);
    const [linked] = (await expand(await post(general, url(reply)))).linkedMessages ?? [];
    expect(linked).toMatchObject({
      messageId: reply.id,
      threadRootId: root.id,
      text: "답글 본문",
      root: { author: { type: "user", handle: "owner" }, text: "루트 본문" },
    });
  });

  it("command·interaction·continue·background 런은 펼치지 않는다", async () => {
    const { db, general, post, url, runFor } = await linkSetup();
    const target = await post(general, "본문");
    const trigger = await post(general, url(target));
    for (const triggerKind of ["command", "interaction", "continue", "background"] as const) {
      const { run } = await runFor(trigger, { triggerKind });
      expect(await linkedMessagesFor(db, { run, text: trigger.bodyMd, origin: ORIGIN })).toEqual([]);
    }
  });

  it("사람 없는 자동화 글 트리거(시킨 사람 null)는 일반 채널 링크만", async () => {
    const { db, bus, workspaceId, userId, channelId, general, dmConv, post, url, runFor } = await linkSetup();
    const open = await post(general, "공개 글");
    const secret = await post(dmConv, "DM 글");
    const now = new Date();
    const automation = await insertAutomation(db, {
      id: uuid(),
      workspaceId,
      name: "아침",
      channelId,
      kind: "webhook",
      bodyMd: "x",
      enabled: true,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    const trigger = await createAutomationMessage(db, bus, {
      conversationId: general,
      automationId: automation.id,
      bodyMd: `@dev ${url(secret)} ${url(open)}`,
    });
    const { run } = await runFor(trigger, { requestedBy: null });
    expect(
      (await linkedMessagesFor(db, { run, text: trigger.bodyMd, origin: ORIGIN })).map((m) => m.messageId),
    ).toEqual([open.id]);
    // 시킨 사람이 있어도 트리거가 자동화 글이면 DM 링크를 넓히지 않는다 — 사람이 그 글에 붙인 링크가 아니다
    const { run: owned } = await runFor(trigger, { requestedBy: userId });
    expect(
      (await linkedMessagesFor(db, { run: owned, text: trigger.bodyMd, origin: ORIGIN })).map(
        (m) => m.messageId,
      ),
    ).toEqual([open.id]);
  });
});

describe("전달 커서 — deliveredCursorOf·withDeliveredUpTo", () => {
  const author = { type: "user" as const, handle: "owner", displayName: "owner" };
  const ctxMsg = (ts: string) => ({ author, text: "글", ts });
  const inbound = (over: Partial<InboundDeliver> = {}): InboundDeliver =>
    InboundDeliver.parse({
      deliveryId: uuid(),
      kind: "message",
      channelId: uuid(),
      conversationId: uuid(),
      conversationTitle: "세션",
      agentId: "dev",
      sessionKey: "agent:dev:dodok:channel:x",
      runId: uuid(),
      message: { id: uuid(), author, text: "@dev 안녕", attachments: [], ts: "2026-11-27T00:05:00.000Z" },
      context: {
        recentMessages: [ctxMsg("2026-11-27T00:01:00.000Z"), ctxMsg("2026-11-27T00:02:00.000Z")],
        participants: [],
        relayRules: "규칙",
      },
      ...over,
    });
  const run = (triggerKind: RunTriggerKind) => ({ triggerKind }) as Run;

  it("메시지 트리거는 그 글의 시각 — 최근 대화는 모두 그 앞이다", () => {
    expect(deliveredCursorOf(run("mention"), inbound())?.toISOString()).toBe("2026-11-27T00:05:00.000Z");
  });

  it("상호작용·이어가기는 대화 블록의 마지막 글(카드가 달린 글) — 누른 시각이 아니다", () => {
    const d = inbound({ kind: "interaction" });
    expect(deliveredCursorOf(run("interaction"), d)?.toISOString()).toBe("2026-11-27T00:02:00.000Z");
    expect(deliveredCursorOf(run("continue"), { ...d, kind: "continue" })?.toISOString()).toBe(
      "2026-11-27T00:02:00.000Z",
    );
  });

  it("명령 런·추가 응답 런은 대화 블록을 싣지 않으니 undefined", () => {
    expect(deliveredCursorOf(run("command"), inbound())).toBeUndefined();
    expect(deliveredCursorOf(run("background"), inbound())).toBeUndefined();
  });

  it("withDeliveredUpTo — null 이면 그대로(필드 없음), 값이면 ISO 로", () => {
    const d = inbound();
    expect(withDeliveredUpTo(d, null).context.deliveredUpTo).toBeUndefined();
    expect(withDeliveredUpTo(d, new Date("2026-11-27T00:00:00.000Z")).context.deliveredUpTo).toBe(
      "2026-11-27T00:00:00.000Z",
    );
  });
});

describe("buildInboundDeliver — 서브세션 [서브세션 계획 Task 7]", () => {
  async function subsessionOf(t: Awaited<ReturnType<typeof setup>>, opts: { delegator: boolean }) {
    const { db, channelId, devId } = t;
    const fin = (await one(db.select({ id: agents.id }).from(agents).where(eq(agents.handle, "fin"))))
      ?.id as string;
    const sub = uuid();
    await insertSubsession(db, {
      id: sub,
      channelId,
      parentConversationId: await channelConversation(db, channelId),
      originMessageId: uuid(),
      depth: 1,
      brief: "봐 줘",
      title: "검토",
      createdBy: opts.delegator ? { type: "agent", id: devId } : { type: "user", id: t.userId },
      agents: [
        { agentId: fin, role: "delegatee" },
        ...(opts.delegator ? [{ agentId: devId, role: "delegator" as const }] : []),
      ],
      createdAt: new Date(),
    });
    const brief = await createAgentMessage(db, t.bus, {
      conversationId: sub,
      agentId: devId,
      externalId: `brief-${sub}`,
      bodyMd: "@fin 봐 줘",
    });
    const adapter = new FakeAdapter();
    const { session } = await ensureSession(db, adapter, { conversationId: sub, agentId: fin });
    const run: Run = {
      id: uuid(),
      channelId,
      conversationId: sub,
      agentId: fin,
      triggerKind: "mention",
      triggerMessageId: brief.id,
      rootMessageId: brief.id,
      relayDepth: 0,
      sessionKey: session.sessionKey,
      status: "queued",
      hasCanonical: false,
      createdAt: new Date().toISOString(),
    };
    return buildInboundDeliver(db, { run, trigger: { message: brief }, session, needsPromptContext: false });
  }

  it("a run in a subsession carries the parent title, the delegator and the depth — and only the brief, not the parent's messages", async () => {
    const t = await setup();
    await t.say("본 세션의 긴 보고 — 서브세션에 새면 안 된다");
    const inbound = await subsessionOf(t, { delegator: true });
    expect(InboundDeliver.safeParse(inbound).success).toBe(true);
    expect(inbound.subsession).toEqual({ parentTitle: "테스트 세션", delegatorHandle: "dev", depth: 1 });
    expect(inbound.context.recentMessages).toEqual([]);
    expect(inbound.message.text).toBe("@fin 봐 줘");
  });

  it("a person-opened subsession has no delegator, and a main-session run has no subsession field", async () => {
    const t = await setup();
    expect((await subsessionOf(t, { delegator: false })).subsession).toEqual({
      parentTitle: "테스트 세션",
      depth: 1,
    });
    const { inbound } = await t.deliver({ message: await t.say("@dev 본 세션") });
    expect(inbound).not.toHaveProperty("subsession");
  });
});
