import { mapAsync } from "../src/async";
import { type Attachment, INTERACTIONS_MAX, Message, ROOT_RUNS_MAX } from "@dodok/shared";
import { eq, inArray } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Db, sole } from "../src/db/client";
import {
  agents,
  attachments,
  automations,
  channelMembers,
  channels,
  componentInteractions,
  memberships,
  users,
} from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { toAttachment } from "../src/modules/attachments/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import {
  createAgentMessage,
  createAutomationMessage,
  createSystemMessage,
  createUserMessage,
  getMessage,
  hydrateForClient,
  listMessages,
  withDelegations,
  withInteractions,
  withRunRoots,
} from "../src/modules/messages/service";
import { insertDelegation, updateDelegation } from "../src/modules/delegations/store";
import { insertRun, updateRun } from "../src/modules/runs/store";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb, tid, MANY_ROUND_TRIPS_MS } from "./helpers/db";
import {
  channelConversation,
  createDirectChannelForTest,
  seedConversation,
  seedWorkspace,
} from "./helpers/seed";

async function setup() {
  const db = await newTestDb();
  const bus = new ServerBus();
  const created: Message[] = [];
  bus.on("message.created", ({ message }) => created.push(message));
  const { workspaceId, userId } = await seedWorkspace(db, { userHandle: "jang" });
  const logger = { warn: vi.fn() };
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "general" });
  const dev = await createAgent(db, { workspaceId, providerAgentId: "dev", handle: "dev", name: "Dev" });
  await addMember(db, channel.id, { memberType: "agent", memberId: dev.id, aliases: ["reviewer"] }, logger);
  return { db, bus, created, userId, workspaceId, channelId: channel.id, devId: dev.id };
}

/** 브리지 첨부를 올린 러너 토큰 — 에이전트 정본은 uploadedBy 로 이 토큰을 대야 묶는다 */
const RUNNER = tid("runner-token-1");

/** 첨부 행을 바로 넣는다 — 블롭 없이 묶기만 볼 때(올리기는 attachments.service 테스트가 잰다) */
async function insertAttachment(
  db: Db,
  opts: {
    channelId: string;
    uploaderType?: "user" | "bridge";
    uploaderId?: string;
    kind?: "image" | "file";
    name?: string;
  },
): Promise<Attachment> {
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
        mime: opts.kind === "file" ? "application/pdf" : "image/png",
        size: 10,
        width: opts.kind === "file" ? null : 4,
        height: opts.kind === "file" ? null : 3,
        sha256: "0".repeat(64),
        messageId: null,
        createdAt: new Date(),
      })
      .returning(),
  );
  return toAttachment(row);
}

/** ids 순서대로 첨부 행의 message_id */
async function boundTo(db: Db, ids: string[]): Promise<Array<string | null>> {
  const rows = await db.select().from(attachments).where(inArray(attachments.id, ids));
  return ids.map((id) => rows.find((r) => r.id === id)?.messageId ?? null);
}

afterEach(() => {
  vi.useRealTimers();
});

const CARD = {
  blocks: [{ type: "actions" as const, items: [{ type: "button" as const, id: "ok", label: "OK" }] }],
};

/** component_interactions 에 한 줄을 바로 넣는다 — interact() 의 검사·런 전달 없이 하이드레이션만 볼 때 */
async function insertInteraction(
  db: Db,
  message: Message,
  userId: string,
  itemId: string,
  createdAt: Date,
  values: Record<string, unknown> = {},
  id: string = uuid(),
): Promise<void> {
  await db.insert(componentInteractions).values({
    id,
    messageId: message.id,
    componentId: message.components?.id ?? "",
    userId,
    itemId,
    values,
    createdAt,
  });
}

describe("messages service", () => {
  it("createUserMessage 는 seq 를 1·2 로 발급하고 @handle 을 토큰으로 바꿔 mentions 를 채운다", async () => {
    const { db, bus, created, userId, channelId, devId } = await setup();
    const first = await createUserMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      authorId: userId,
      bodyMd: "@dev 안녕",
      clientMsgId: "c1",
    });
    const second = await createUserMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      authorId: userId,
      bodyMd: "@reviewer 와 @jang, `@dev` 는 코드",
      clientMsgId: "c2",
    });

    expect(Message.parse(first)).toEqual(first);
    expect(first).toMatchObject({
      seq: 1,
      kind: "normal",
      authorType: "user",
      authorId: userId,
      bodyMd: `<@a:${devId}> 안녕`,
      mentions: { agents: [devId], users: [] },
      attachments: [],
      clientMsgId: "c1",
    });
    expect(second.seq).toBe(2);
    expect(second.bodyMd).toBe(`<@a:${devId}> 와 <@u:${userId}>, \`@dev\` 는 코드`);
    expect(second.mentions).toEqual({ agents: [devId], users: [userId] });
    expect(created.map((m) => m.id)).toEqual([first.id, second.id]);
    expect(await getMessage(db, first.id)).toEqual(first);
    expect(await getMessage(db, uuid())).toBeUndefined();
  });

  it("같은 clientMsgId 재호출은 같은 행을 돌려주고 seq·이벤트를 더 쓰지 않는다", async () => {
    const { db, bus, created, userId, channelId } = await setup();
    const input = {
      conversationId: await channelConversation(db, channelId),
      authorId: userId,
      bodyMd: "hi",
      clientMsgId: "same",
    };
    const a = await createUserMessage(db, bus, input);
    const b = await createUserMessage(db, bus, { ...input, bodyMd: "다른 본문" });
    expect(b).toEqual(a);
    expect(created).toHaveLength(1);
    expect((await createUserMessage(db, bus, { ...input, clientMsgId: "next" })).seq).toBe(2);
  });

  it("없는 채널이면 NOT_FOUND, 없는 첨부 id 면 VALIDATION — 둘 다 저장·이벤트가 없다", async () => {
    const { db, bus, created, userId, channelId } = await setup();
    await expect(async () =>
      createUserMessage(db, bus, { conversationId: uuid(), authorId: userId, bodyMd: "x", clientMsgId: "c" }),
    ).rejects.toThrow(expect.objectContaining({ status: 404 }));
    await expect(async () =>
      createUserMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        authorId: userId,
        bodyMd: "x",
        clientMsgId: "c",
        attachments: [uuid()],
      }),
    ).rejects.toThrow(expect.objectContaining({ status: 400 }));
    expect(created).toHaveLength(0);
    expect((await listMessages(db, channelId, { limit: 10 })).messages).toEqual([]);
  });

  it("평문 멘션은 워크스페이스의 가장 긴 핸들로 가른다 — 그것이 채널 밖·보관·다른 채널 별칭이면 채널의 짧은 핸들로 내려가지 않고 글자로 남는다(사람·에이전트·자동화 글)", async () => {
    const { db, bus, userId, workspaceId, channelId } = await setup();
    const short = await createAgent(db, {
      workspaceId,
      providerAgentId: "kdev",
      handle: "개발",
      name: "개발",
    });
    await addMember(db, channelId, { memberType: "agent", memberId: short.id }, { warn: vi.fn() });
    await createAgent(db, { workspaceId, providerAgentId: "kbot", handle: "개발봇", name: "개발봇" });
    const archived = await createAgent(db, {
      workspaceId,
      providerAgentId: "kold",
      handle: "개발팀",
      name: "개발팀",
    });
    await addMember(db, channelId, { memberType: "agent", memberId: archived.id }, { warn: vi.fn() });
    await db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, archived.id));
    const other = await createChannel(db, { workspaceId, createdBy: userId, name: "other" });
    const elsewhere = await createAgent(db, {
      workspaceId,
      providerAgentId: "kx",
      handle: "elsewhere",
      name: "x",
    });
    await addMember(
      db,
      other.id,
      { memberType: "agent", memberId: elsewhere.id, aliases: ["개발반"] },
      { warn: vi.fn() },
    );

    const text = "@개발봇에게 @개발팀이 @개발반이 그리고 @개발에게";
    const expected = `@개발봇에게 @개발팀이 @개발반이 그리고 <@a:${short.id}>에게`;
    const human = await createUserMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      authorId: userId,
      bodyMd: text,
      clientMsgId: "ko1",
    });
    expect(human.bodyMd).toBe(expected);
    expect(human.mentions).toEqual({ agents: [short.id], users: [] });
    const bot = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId: short.id,
      externalId: "ko-agent",
      bodyMd: text,
    });
    expect(bot.bodyMd).toBe(expected);
    const auto = await createAutomationMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      automationId: uuid(),
      bodyMd: text,
    });
    expect(auto.bodyMd).toBe(expected);
  });

  it("에이전트 글의 리터럴 사람 토큰은 채널 참여자만 멘션이 된다 — 채널 밖 사람은 본문에만 남고 mentions·푸시 대상이 아니다", async () => {
    const { db, bus, created, userId, workspaceId, channelId, devId } = await setup();
    const outsider = uuid();
    await db.insert(users).values({
      id: outsider,
      workspaceId,
      handle: "kai",
      displayName: "kai",
      authProvider: "local",
      createdAt: new Date(),
    });
    const bodyMd = `<@u:${userId}> <@u:${outsider}> @dev 확인`;
    const m = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId: devId,
      externalId: "literal-1",
      bodyMd,
    });
    expect(m.bodyMd).toBe(`<@u:${userId}> <@u:${outsider}> <@a:${devId}> 확인`);
    expect(m.mentions).toEqual({ users: [userId], agents: [devId] });
    expect(created.at(-1)?.mentions.users).toEqual([userId]);
    expect((await getMessage(db, m.id))?.mentions.users).toEqual([userId]);
  });

  describe("첨부 묶기(스펙 4.4)", () => {
    it("사람: 첨부 둘을 보낸 순서대로 싣고 행의 message_id 를 채운다", async () => {
      const { db, bus, created, userId, channelId } = await setup();
      const b = await insertAttachment(db, { channelId, uploaderId: userId, name: "b.png" });
      const a = await insertAttachment(db, { channelId, uploaderId: userId, name: "a.png" });
      const m = await createUserMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        authorId: userId,
        bodyMd: "보세요",
        clientMsgId: "c1",
        attachments: [b.id, a.id],
      });
      expect(m.attachments).toEqual([b, a]);
      expect(created[0]?.attachments).toEqual([b, a]);
      expect((await getMessage(db, m.id))?.attachments).toEqual([b, a]);
      expect(await boundTo(db, [a.id, b.id])).toEqual([m.id, m.id]);
    });

    it("사람: 본문 없이 첨부만 있어도 저장한다", async () => {
      const { db, bus, userId, channelId } = await setup();
      const a = await insertAttachment(db, { channelId, uploaderId: userId });
      const m = await createUserMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        authorId: userId,
        bodyMd: "",
        clientMsgId: "c1",
        attachments: [a.id],
      });
      expect(m).toMatchObject({ bodyMd: "", attachments: [a] });
    });

    it("사람: 남의 첨부·다른 채널 첨부·브리지 첨부·이미 묶인 첨부는 VALIDATION 이고 메시지도 안 생긴다(seq 그대로)", async () => {
      const { db, bus, created, userId, channelId, workspaceId } = await setup();
      const other = await createChannel(db, { workspaceId, createdBy: userId, name: "other" });
      const mine = await insertAttachment(db, { channelId, uploaderId: userId });
      const bound = await insertAttachment(db, { channelId, uploaderId: userId });
      await createUserMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        authorId: userId,
        bodyMd: "먼저",
        clientMsgId: "c0",
        attachments: [bound.id],
      });
      const bad = [
        await insertAttachment(db, { channelId, uploaderId: uuid() }), // 남의 것
        await insertAttachment(db, { channelId: other.id, uploaderId: userId }), // 다른 채널
        await insertAttachment(db, { channelId, uploaderType: "bridge" }), // 브리지
        bound, // 이미 묶임
      ];
      for (const [i, att] of bad.entries()) {
        await expect(async () =>
          createUserMessage(db, bus, {
            conversationId: await channelConversation(db, channelId),
            authorId: userId,
            bodyMd: "x",
            clientMsgId: `bad-${i}`,
            attachments: [mine.id, att.id],
          }),
        ).rejects.toThrow(expect.objectContaining({ status: 400 }));
      }
      expect(created).toHaveLength(1);
      // 롤백 — 함께 보낸 멀쩡한 첨부도 묶이지 않았다
      expect(await boundTo(db, [mine.id])).toEqual([null]);
      expect(
        (
          await createUserMessage(db, bus, {
            conversationId: await channelConversation(db, channelId),
            authorId: userId,
            bodyMd: "y",
            clientMsgId: "ok",
          })
        ).seq,
      ).toBe(2);
    });

    it("[Review Focus 4] ack 를 잃고 같은 clientMsgId·같은 첨부로 다시 보내면 처음 메시지를 그대로 돌려준다", async () => {
      const { db, bus, created, userId, channelId } = await setup();
      const a = await insertAttachment(db, { channelId, uploaderId: userId });
      const input = {
        conversationId: await channelConversation(db, channelId),
        authorId: userId,
        bodyMd: "",
        clientMsgId: "same",
        attachments: [a.id],
      };
      const first = await createUserMessage(db, bus, input);
      const again = await createUserMessage(db, bus, input);
      expect(again).toEqual(first);
      expect(created).toHaveLength(1);
    });

    it("에이전트: 브리지 첨부 둘만 순서대로 묶고, 다른 채널 것은 빼고 onDroppedAttachments 로 알린다", async () => {
      const { db, bus, userId, channelId, workspaceId, devId } = await setup();
      const other = await createChannel(db, { workspaceId, createdBy: userId, name: "other" });
      const f1 = await insertAttachment(db, {
        channelId,
        uploaderType: "bridge",
        kind: "file",
        name: "1.pdf",
      });
      const f2 = await insertAttachment(db, {
        channelId,
        uploaderType: "bridge",
        kind: "file",
        name: "2.pdf",
      });
      const stray = await insertAttachment(db, { channelId: other.id, uploaderType: "bridge" });
      const onDropped = vi.fn();
      const m = await createAgentMessage(
        db,
        bus,
        {
          conversationId: await channelConversation(db, channelId),
          agentId: devId,
          externalId: "o1",
          bodyMd: "파일",
          attachmentIds: [f2.id, stray.id, f1.id],
          uploadedBy: { runnerTokenId: RUNNER },
        },
        { onDroppedAttachments: onDropped },
      );
      expect(m.attachments).toEqual([f2, f1]);
      expect(onDropped).toHaveBeenCalledExactlyOnceWith([stray.id]);
      expect(await boundTo(db, [f1.id, f2.id, stray.id])).toEqual([m.id, m.id, null]);
    });

    it("에이전트: 빠진 것이 없으면 onDroppedAttachments 를 부르지 않고, 본문 없이 첨부만 있어도 저장한다", async () => {
      const { db, bus, channelId, devId } = await setup();
      const f = await insertAttachment(db, { channelId, uploaderType: "bridge" });
      const onDropped = vi.fn();
      const m = await createAgentMessage(
        db,
        bus,
        {
          conversationId: await channelConversation(db, channelId),
          agentId: devId,
          externalId: "o1",
          bodyMd: "",
          attachmentIds: [f.id],
          uploadedBy: { runnerTokenId: RUNNER },
        },
        { onDroppedAttachments: onDropped },
      );
      expect(m).toMatchObject({ bodyMd: "", attachments: [f] });
      expect(onDropped).not.toHaveBeenCalled();
    });

    it("에이전트: 같은 externalId 재전송은 같은 메시지 — 이미 묶인 첨부를 빠진 것으로 알리지 않는다", async () => {
      const { db, bus, created, channelId, devId } = await setup();
      const f = await insertAttachment(db, { channelId, uploaderType: "bridge" });
      const input = {
        conversationId: await channelConversation(db, channelId),
        agentId: devId,
        externalId: "o1",
        bodyMd: "파일",
        attachmentIds: [f.id],
        uploadedBy: { runnerTokenId: RUNNER },
      };
      const first = await createAgentMessage(db, bus, input);
      expect(first.attachments).toEqual([f]);
      const onDropped = vi.fn();
      expect(await createAgentMessage(db, bus, input, { onDroppedAttachments: onDropped })).toEqual(first);
      expect(created).toHaveLength(1);
      expect(onDropped).not.toHaveBeenCalled();
    });
  });

  it("createAgentMessage 는 externalId 로 중복을 흡수하고 components 에 id·componentState 를 붙인다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-15T00:00:00.000Z"));
    const { db, bus, created, userId, channelId, devId } = await setup();
    const runId = uuid();
    const input = {
      conversationId: await channelConversation(db, channelId),
      agentId: devId,
      runId,
      externalId: "out-1",
      bodyMd: "@jang 골라 주세요",
      components: {
        ttlMs: 60_000,
        blocks: [{ type: "actions" as const, items: [{ type: "button" as const, id: "ok", label: "OK" }] }],
      },
    };
    const a = await createAgentMessage(db, bus, input);
    expect(Message.parse(a)).toEqual(a);
    expect(a).toMatchObject({
      seq: 1,
      kind: "normal",
      authorType: "agent",
      authorId: devId,
      runId,
      externalId: "out-1",
      bodyMd: `<@u:${userId}> 골라 주세요`,
      mentions: { agents: [], users: [userId] },
      componentState: { expiresAt: "2026-09-15T00:01:00.000Z", consumed: [] },
    });
    expect(a.components?.id).toMatch(/^cmp_[0-9a-f-]{36}$/);
    expect(a.components?.reusable).toBe(false);

    const again = await createAgentMessage(db, bus, { ...input, bodyMd: "재전송" });
    expect(again).toEqual(a);
    expect(created).toHaveLength(1);

    const plain = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId: devId,
      externalId: "out-2",
      bodyMd: "끝",
    });
    expect(plain.seq).toBe(2);
    expect(plain.components).toBeUndefined();
    expect(plain.componentState).toBeUndefined();
  });

  it("components 에 ttlMs 가 없으면 30분 뒤 만료", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-15T00:00:00.000Z"));
    const { db, bus, channelId, devId } = await setup();
    const m = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId: devId,
      externalId: "out-ttl",
      bodyMd: "x",
      components: { blocks: [{ type: "actions", items: [{ type: "button", id: "go", label: "Go" }] }] },
    });
    expect(m.componentState?.expiresAt).toBe("2026-09-15T00:30:00.000Z");
  });

  it("createSystemMessage 는 authorId 없이 system 종류와 systemMeta 를 저장한다", async () => {
    const { db, bus, created, channelId, devId } = await setup();
    const runId = uuid();
    const m = await createSystemMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      kind: "run_error",
      bodyMd: "@dev 실행이 실패했습니다",
      systemMeta: { runId },
    });
    expect(Message.parse(m)).toEqual(m);
    expect(m).toMatchObject({
      seq: 1,
      kind: "system",
      authorType: "system",
      bodyMd: "@dev 실행이 실패했습니다",
      mentions: { agents: [], users: [] },
      systemMeta: { kind: "run_error", runId },
    });
    expect(m.authorId).toBeUndefined();
    expect(created).toHaveLength(1);

    const relay = { fromAgentId: devId, toAgentId: devId, sourceRunId: runId, rootMessageId: m.id };
    const withButton = await createSystemMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      kind: "relay_limit",
      bodyMd: "릴레이 상한",
      systemMeta: { kind: "relay_limit", relay },
      components: {
        blocks: [{ type: "actions", items: [{ type: "button", id: "continue_relay", label: "이어가기" }] }],
      },
    });
    expect(withButton.systemMeta).toEqual({ kind: "relay_limit", relay });
    expect(withButton.componentState?.consumed).toEqual([]);
    expect(created).toHaveLength(2);
  });

  it("listMessages 는 beforeSeq 미만·afterSeq 초과를 seq 오름차순으로 잘라 hasMore 를 준다", async () => {
    const { db, bus, userId, channelId } = await setup();
    for (let i = 1; i <= 5; i++) {
      await createUserMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        authorId: userId,
        bodyMd: `m${i}`,
        clientMsgId: `c${i}`,
      });
    }
    const seqs = (page: { messages: Message[] }) => page.messages.map((m) => m.seq);

    const before = await listMessages(db, channelId, { beforeSeq: 3, limit: 2 });
    expect(seqs(before)).toEqual([1, 2]);
    expect(before.hasMore).toBe(false);

    const olderMore = await listMessages(db, channelId, { beforeSeq: 5, limit: 2 });
    expect(seqs(olderMore)).toEqual([3, 4]);
    expect(olderMore.hasMore).toBe(true);

    const latest = await listMessages(db, channelId, { limit: 2 });
    expect(seqs(latest)).toEqual([4, 5]);
    expect(latest.hasMore).toBe(true);

    const after = await listMessages(db, channelId, { afterSeq: 1, limit: 2 });
    expect(seqs(after)).toEqual([2, 3]);
    expect(after.hasMore).toBe(true);
    expect(await listMessages(db, channelId, { afterSeq: 3, limit: 2 })).toMatchObject({ hasMore: false });
    expect(seqs(await listMessages(db, channelId, { afterSeq: 0, limit: 200 }))).toEqual([1, 2, 3, 4, 5]);
    expect(seqs(await listMessages(db, channelId, { afterSeq: 1, beforeSeq: 4, limit: 50 }))).toEqual([2, 3]);
    expect(await listMessages(db, uuid(), { limit: 10 })).toEqual({ messages: [], hasMore: false });
  });

  it("withInteractions — components 있는 메시지에만 붙고, 최신 20건이 오름차순", async () => {
    const { db, bus, userId, channelId, devId } = await setup();
    const card = async (externalId: string) =>
      createAgentMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        agentId: devId,
        externalId,
        bodyMd: "골라",
        components: CARD,
      });
    const msgWithComponents = await card("out-c");
    const other = await card("out-other");
    const msgPlain = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId: devId,
      externalId: "out-p",
      bodyMd: "끝",
    });
    // 21건을 createdAt 이 1분씩 늘게 — 넣는 순서는 거꾸로라 행 순서·id 순서로는 정렬이 맞지 않는다
    const t0 = Date.parse("2026-09-21T00:00:00.000Z");
    for (let i = 20; i >= 0; i--) {
      await insertInteraction(
        db,
        msgWithComponents,
        userId,
        i === 0 ? "oldest" : `n${i}`,
        new Date(t0 + i * 60_000),
      );
    }
    await insertInteraction(db, other, userId, "ok", new Date(t0), { values: ["a"] });

    const [withC, otherC, plain] = await withInteractions(db, [msgWithComponents, other, msgPlain]);
    if (!withC || !otherC || !plain) throw new Error("메시지 셋이 그대로 돌아와야 한다");
    expect(withC.interactions).toHaveLength(INTERACTIONS_MAX);
    expect((withC.interactions[0]?.createdAt ?? "") < (withC.interactions[19]?.createdAt ?? "")).toBe(true);
    // 잘린 것은 가장 오래된 1건 — 최신 20건이 오름차순으로 남는다
    expect(withC.interactions.some((i) => i.itemId === "oldest")).toBe(false);
    expect(withC.interactions.map((i) => i.itemId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `n${i + 1}`),
    );
    expect(withC.interactions[0]).toEqual({
      id: expect.any(String),
      componentId: msgWithComponents.components?.id,
      userId,
      itemId: "n1",
      values: {},
      createdAt: "2026-09-21T00:01:00.000Z",
    });
    expect(Message.parse(withC)).toEqual(withC);
    // 메시지별로 나뉜다
    expect(otherC.interactions.map((i) => i.itemId)).toEqual(["ok"]);
    expect(otherC.interactions[0]?.values).toEqual({ values: ["a"] });
    expect(plain.interactions).toEqual([]);
  });

  it("withInteractions — createdAt 이 같으면 id 순이다(같은 밀리초의 두 클릭)", async () => {
    const { db, bus, userId, channelId, devId } = await setup();
    const card = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId: devId,
      externalId: "out-tie",
      bodyMd: "골라",
      components: CARD,
    });
    const at = new Date("2026-09-21T00:00:00.000Z");
    // uuidv7 — 같은 밀리초 안에서도 뒤에 만든 쪽이 크다(interact() 가 기록 id 를 만드는 방식 그대로)
    const firstId = uuid();
    const secondId = uuid();
    expect(firstId < secondId).toBe(true);
    // id 역순으로 넣는다 — 행 순서로는 id 순이 나오지 않는다
    await insertInteraction(db, card, userId, "second", at, {}, secondId);
    await insertInteraction(db, card, userId, "first", at, {}, firstId);

    const [hydrated] = await withInteractions(db, [card]);
    expect(hydrated?.interactions.map((i) => i.itemId)).toEqual(["first", "second"]);
  });

  it("components 가 하나도 없으면 질의하지 않는다", async () => {
    const { db, bus, userId, channelId } = await setup();
    const msgPlain = await createUserMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      authorId: userId,
      bodyMd: "hi",
      clientMsgId: "c1",
    });
    const spy = vi.spyOn(db, "select");
    expect(await withInteractions(db, [msgPlain])).toEqual([msgPlain]);
    expect(await withInteractions(db, [])).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("listMessages 는 components 카드에 상호작용 기록을 싣는다 — REST 히스토리·구독 ack 가 이 경로다", async () => {
    const { db, bus, userId, channelId, devId } = await setup();
    await createUserMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      authorId: userId,
      bodyMd: "골라 줘",
      clientMsgId: "c1",
    });
    const card = await createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      agentId: devId,
      externalId: "out-1",
      bodyMd: "골라",
      components: CARD,
    });
    await insertInteraction(db, card, userId, "ok", new Date());

    const [user, listed] = (await listMessages(db, channelId, { limit: 50 })).messages;
    expect(user?.interactions).toEqual([]);
    expect(listed?.interactions).toMatchObject([{ userId, itemId: "ok", componentId: card.components?.id }]);
    // 서버 내부 읽기(getMessage)는 거치지 않는다
    expect((await getMessage(db, card.id))?.interactions).toEqual([]);
  });

  it(
    "listMessages 의 limit 은 200 을 넘지 않는다",
    async () => {
      const { db, bus, userId, channelId } = await setup();
      for (let i = 1; i <= 201; i++) {
        await createUserMessage(db, bus, {
          conversationId: await channelConversation(db, channelId),
          authorId: userId,
          bodyMd: "m",
          clientMsgId: `c${i}`,
        });
      }
      const page = await listMessages(db, channelId, { afterSeq: 0, limit: 1000 });
      expect(page.messages).toHaveLength(200);
      expect(page.hasMore).toBe(true);
    },
    MANY_ROUND_TRIPS_MS,
  );
});

describe("hydrateForClient 의 runRoot(답 묶음 설계)", () => {
  async function chain() {
    const { db, bus, userId, workspaceId, channelId, devId } = await setup();
    const fin = await createAgent(db, { workspaceId, providerAgentId: "fin", handle: "fin", name: "Fin" });
    const conversationId = await channelConversation(db, channelId);
    const root = await createUserMessage(db, bus, {
      conversationId,
      authorId: userId,
      bodyMd: "@dev 봐줘",
      clientMsgId: "r",
    });
    const run = async (
      agentId: string,
      triggerMessageId: string,
      extra: { parentRunId?: string; relayDepth?: number } = {},
    ) =>
      insertRun(db, {
        channelId,
        conversationId,
        agentId,
        triggerKind: extra.parentRunId ? "relay" : "mention",
        triggerMessageId,
        rootMessageId: root.id,
        relayDepth: extra.relayDepth ?? 0,
        parentRunId: extra.parentRunId,
        sessionKey: `agent:${agentId}:dodok:channel:${conversationId}`,
        createdAt: new Date(),
      });
    const say = async (agentId: string, runId: string, externalId: string) =>
      createAgentMessage(db, bus, { conversationId, agentId, runId, externalId, bodyMd: "답" });
    return { db, bus, channelId, conversationId, root, devId, finId: fin.id, run, say };
  }

  it("hydrateForClient 는 에이전트 메시지에 runRoot 를 붙인다", async () => {
    const { db, root, devId, run, say } = await chain();
    const r = await run(devId, root.id);
    const [m] = await hydrateForClient(db, [await say(devId, r.id, "o1")]);
    expect(m?.runRoot).toEqual({
      runId: r.id,
      agentId: devId,
      rootMessageId: root.id,
      triggerMessageId: root.id,
    });
  });

  it("릴레이 런의 메시지는 원래 루트와 부른 글을 싣는다", async () => {
    const { db, root, devId, finId, run, say } = await chain();
    const a = await run(devId, root.id);
    const m1 = await say(devId, a.id, "o1");
    const b = await run(finId, m1.id, { parentRunId: a.id, relayDepth: 1 });
    const m2 = await say(finId, b.id, "o2");
    const [h1, h2] = await hydrateForClient(db, [m1, m2]);
    expect(h1?.runRoot?.rootMessageId).toBe(root.id);
    expect(h2?.runRoot).toEqual({
      runId: b.id,
      agentId: finId,
      rootMessageId: root.id,
      triggerMessageId: m1.id,
    });
  });

  it("run_error 시스템 메시지에도 붙는다", async () => {
    const { db, bus, conversationId, root, devId, run } = await chain();
    const r = await run(devId, root.id);
    const sys = await createSystemMessage(db, bus, {
      conversationId,
      kind: "run_error",
      bodyMd: "@dev 실행이 실패했습니다",
      systemMeta: { runId: r.id },
    });
    const [m] = await hydrateForClient(db, [sys]);
    expect(m?.runRoot).toEqual({
      runId: r.id,
      agentId: devId,
      rootMessageId: root.id,
      triggerMessageId: root.id,
    });
  });

  it("사람 글·info 시스템 글에는 붙지 않는다", async () => {
    const { db, bus, conversationId, root } = await chain();
    const info = await createSystemMessage(db, bus, { conversationId, kind: "info", bodyMd: "알림" });
    const [a, b] = await hydrateForClient(db, [root, info]);
    expect(a?.runRoot).toBeUndefined();
    expect(b?.runRoot).toBeUndefined();
  });

  it("사람 최상위 글에 rootRuns — 메시지 없이 중지된 런도 상태와 함께 런 id 순", async () => {
    const { db, root, devId, finId, run, say } = await chain();
    const a = await run(devId, root.id);
    const m1 = await say(devId, a.id, "o1");
    const b = await run(finId, root.id);
    await updateRun(db, b.id, { status: "aborted" });
    const [h, agent] = await hydrateForClient(db, [root, m1]);
    expect(h?.rootRuns).toEqual([
      { runId: a.id, agentId: devId, status: "queued", triggerMessageId: root.id },
      { runId: b.id, agentId: finId, status: "aborted", triggerMessageId: root.id },
    ]);
    expect(agent?.rootRuns).toBeUndefined();
  });

  it("에이전트 글이 부른 런 둘이 그 에이전트 글의 rootRuns 에 실린다", async () => {
    const { db, root, devId, finId, run, say } = await chain();
    const a = await run(devId, root.id);
    const m1 = await say(devId, a.id, "o1");
    const b = await run(finId, m1.id, { parentRunId: a.id, relayDepth: 1 });
    const c = await run(devId, m1.id, { parentRunId: a.id, relayDepth: 1 });
    const [h, agent] = await hydrateForClient(db, [root, m1]);
    expect(h?.rootRuns?.map((r) => r.runId)).toEqual([a.id]);
    expect(agent?.rootRuns?.map((r) => r.runId)).toEqual([b.id, c.id]);
  });

  it("trigger 없는 런은 root 글에 실린다", async () => {
    const { db, channelId, conversationId, root, devId } = await chain();
    const r = await insertRun(db, {
      channelId,
      conversationId,
      agentId: devId,
      triggerKind: "mention",
      triggerMessageId: undefined,
      rootMessageId: root.id,
      relayDepth: 0,
      sessionKey: `agent:${devId}:dodok:channel:${conversationId}`,
      createdAt: new Date(),
    });
    const [h] = await hydrateForClient(db, [root]);
    expect(h?.rootRuns).toEqual([{ runId: r.id, agentId: devId, status: "queued" }]);
  });

  it("rootRuns 는 스레드 답·런 없는 글에는 없고, ROOT_RUNS_MAX 를 넘으면 최근 것만", async () => {
    const { db, bus, conversationId, root, devId, run } = await chain();
    const reply = await createUserMessage(db, bus, {
      conversationId,
      authorId: root.authorId!,
      bodyMd: "스레드 답",
      clientMsgId: "t",
      threadRootId: root.id,
    });
    const bare = await createUserMessage(db, bus, {
      conversationId,
      authorId: root.authorId!,
      bodyMd: "그냥 글",
      clientMsgId: "b",
    });
    const made = await mapAsync(
      Array.from({ length: ROOT_RUNS_MAX + 2 }),
      async () => (await run(devId, root.id)).id,
    );
    const [h, t, n] = await hydrateForClient(db, [root, reply, bare]);
    expect(t?.rootRuns).toBeUndefined();
    expect(n?.rootRuns).toBeUndefined();
    expect(h?.rootRuns?.map((r) => r.runId)).toEqual(made.slice(2));
  });
});

describe("hydrateForClient 의 위임 요약·gather 표지(위임 모아 받기)", () => {
  async function delegated() {
    const { db, bus, userId, workspaceId, channelId, devId } = await setup();
    const fin = await createAgent(db, { workspaceId, providerAgentId: "fin", handle: "fin", name: "Fin" });
    const conversationId = await channelConversation(db, channelId);
    const human = await createUserMessage(db, bus, {
      conversationId,
      authorId: userId,
      bodyMd: "@dev 해",
      clientMsgId: "h",
    });
    const run = async (
      agentId: string,
      triggerKind: "mention" | "relay" | "gather",
      triggerMessageId: string,
      relayDepth = 0,
    ) =>
      insertRun(db, {
        channelId,
        conversationId,
        agentId,
        triggerKind,
        triggerMessageId,
        rootMessageId: human.id,
        relayDepth,
        sessionKey: `agent:${agentId}:dodok:channel:${conversationId}:${triggerKind}`,
        createdAt: new Date(),
      });
    const ra = await run(devId, "mention", human.id);
    const m = await createAgentMessage(db, bus, {
      conversationId,
      agentId: devId,
      runId: ra.id,
      externalId: "o-m",
      bodyMd: "@fin 맡김",
    });
    const rf = await run(fin.id, "relay", m.id, 1);
    const deadline = new Date("2026-12-02T05:00:00.000Z");
    await insertDelegation(
      db,
      {
        id: m.id,
        channelId,
        conversationId,
        threadRootId: null,
        delegatorAgentId: devId,
        delegatorRunId: ra.id,
        deadlineAt: deadline,
        createdAt: new Date(),
      },
      [
        { position: 0, agentId: fin.id, runId: rf.id, blockedReason: null },
        { position: 1, agentId: devId, runId: null, blockedReason: "max_turns" },
      ],
    );
    return { db, bus, channelId, conversationId, human, devId, finId: fin.id, ra, m, rf, run, deadline };
  }

  it("listMessages carries the delegation summary on the delegation message", async () => {
    const t = await delegated();
    await updateRun(t.db, t.ra.id, { status: "done", endedAt: new Date() });
    const page = async () => (await listMessages(t.db, t.channelId, { limit: 50 })).messages;
    const find = async (id: string) => (await page()).find((m) => m.id === id);
    expect((await find(t.m.id))?.delegation).toEqual({
      status: "gathering",
      total: 2,
      finished: 1, // 막힌 칸은 처음부터 끝남
      deadline: t.deadline.toISOString(),
    });
    expect((await find(t.human.id))?.delegation).toBeUndefined();
    await updateRun(t.db, t.rf.id, { status: "done", endedAt: new Date() });
    const wake = await t.run(t.devId, "gather", t.m.id, 1);
    await updateDelegation(t.db, t.m.id, { status: "summarizing", timedOut: true, wakeRunId: wake.id });
    expect((await find(t.m.id))?.delegation).toEqual({
      status: "summarizing",
      total: 2,
      finished: 2,
      deadline: t.deadline.toISOString(),
      timedOut: true,
      wakeRunId: wake.id,
    });
  });

  it("gather runs are marked on runRoot and rootRuns", async () => {
    const t = await delegated();
    const wake = await t.run(t.devId, "gather", t.m.id, 1);
    const reply = await createAgentMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      agentId: t.devId,
      runId: wake.id,
      externalId: "o-wake",
      bodyMd: "정리",
    });
    const [hydratedReply, hydratedM] = await hydrateForClient(t.db, [
      reply,
      (await getMessage(t.db, t.m.id)) as Message,
    ]);
    expect(hydratedReply?.runRoot).toMatchObject({ runId: wake.id, triggerMessageId: t.m.id, gather: true });
    expect(hydratedM?.rootRuns).toEqual([
      { runId: t.rf.id, agentId: t.finId, status: "queued", triggerMessageId: t.m.id },
      { runId: wake.id, agentId: t.devId, status: "queued", triggerMessageId: t.m.id, gather: true },
    ]);
    // 실시간 message.created 경로(realtime/events.ts hydrate)는 withRunRoots 를 지난다 — run.state 를 못 받은 탭도 표지를 본다
    expect((await withRunRoots(t.db, [reply]))[0]?.runRoot?.gather).toBe(true);
    expect(Message.safeParse(hydratedReply).success).toBe(true);
    expect(Message.safeParse(hydratedM).success).toBe(true);
  });

  it("withDelegations does not query without agent messages", async () => {
    const t = await delegated();
    const spy = vi.spyOn(t.db, "select");
    expect(await withDelegations(t.db, [t.human])).toEqual([t.human]);
    expect(await withDelegations(t.db, [])).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    // 에이전트 글이 있으면 질의 한 번으로 위임 없음을 안다
    const plain = await createAgentMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      agentId: t.devId,
      runId: t.ra.id,
      externalId: "o-plain",
      bodyMd: "그냥",
    });
    spy.mockClear();
    expect(await withDelegations(t.db, [plain])).toEqual([plain]);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe("createAutomationMessage", () => {
  /** 채널 밖 워크스페이스 사람 — 사람 메시지처럼 멘션으로 풀린다 */
  async function addPerson(db: Db, workspaceId: string, handle: string): Promise<string> {
    const id = uuid();
    await db
      .insert(users)
      .values({ id, workspaceId, handle, displayName: handle, authProvider: "local", createdAt: new Date() });
    await db.insert(memberships).values({ id: uuid(), workspaceId, userId: id, role: "member" });
    return id;
  }

  it("평문 @핸들을 사람 메시지와 같은 참가자로 토큰화해 자동화 작성자·kind normal·최상위로 저장하고 message.created 를 낸다", async () => {
    const { db, bus, created, userId, channelId, devId } = await setup();
    const automationId = uuid();
    const message = await createAutomationMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      automationId,
      bodyMd: "@reviewer 와 @jang, 점검",
    });
    expect(Message.parse(message)).toEqual(message);
    expect(message).toMatchObject({
      seq: 1,
      kind: "normal",
      authorType: "automation",
      authorId: automationId,
      bodyMd: `<@a:${devId}> 와 <@u:${userId}>, 점검`,
      mentions: { agents: [devId], users: [userId] },
      attachments: [],
    });
    expect(message.threadRootId).toBeUndefined();
    expect(message.clientMsgId).toBeUndefined();
    expect(created.map((m) => m.id)).toEqual([message.id]);
    expect(await getMessage(db, message.id)).toEqual(message);
  });

  it("클라이언트 하이드레이션이 자동화 글에 그 자동화의 이름을 붙인다 — 지운 자동화·다른 작성자에는 없다", async () => {
    const { db, bus, userId, workspaceId, channelId } = await setup();
    const automationId = uuid();
    const now = new Date();
    await db.insert(automations).values({
      id: automationId,
      workspaceId,
      name: "아침 점검",
      channelId,
      kind: "webhook",
      bodyMd: "점검",
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    const conversationId = await channelConversation(db, channelId);
    const live = await createAutomationMessage(db, bus, { conversationId, automationId, bodyMd: "점검" });
    const gone = await createAutomationMessage(db, bus, {
      conversationId,
      automationId: uuid(),
      bodyMd: "옛 점검",
    });
    const human = await createUserMessage(db, bus, {
      conversationId,
      authorId: userId,
      bodyMd: "사람",
      clientMsgId: "h1",
    });
    const [a, b, c] = await hydrateForClient(db, [live, gone, human]);
    expect(a?.automationName).toBe("아침 점검");
    expect(Message.parse(a)).toEqual(a);
    expect(b).not.toHaveProperty("automationName");
    expect(c).not.toHaveProperty("automationName");
    // 저장된 메시지(서버 내부 경로)에는 싣지 않는다 — 클라이언트 경로만
    expect(await getMessage(db, live.id)).not.toHaveProperty("automationName");
  });

  it("채널 밖 사람을 멘션하면 그 사람이 채널에 들어온다(사람 멘션과 같다) — channel.member.changed 한 번", async () => {
    const { db, bus, workspaceId, channelId } = await setup();
    const mia = await addPerson(db, workspaceId, "mia");
    const changes: string[] = [];
    bus.on("channel.member.changed", (p) => changes.push(p.channelId));
    const message = await createAutomationMessage(db, bus, {
      conversationId: await channelConversation(db, channelId),
      automationId: uuid(),
      bodyMd: "@mia 확인",
    });
    expect(message.mentions.users).toEqual([mia]);
    const joined = (await db.select().from(channelMembers)).filter(
      (m) => m.channelId === channelId && m.memberType === "user" && m.memberId === mia,
    );
    expect(joined).toHaveLength(1);
    expect(changes).toEqual([channelId]);
    // 자동화 자신은 채널 멤버가 되지 않는다
    expect((await db.select().from(channelMembers)).some((m) => m.memberId === message.authorId)).toBe(false);
  });

  it("보관한 채널이면 CHANNEL_ARCHIVED — 저장·이벤트가 없다", async () => {
    const { db, bus, created, channelId } = await setup();
    await db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, channelId));
    await expect(async () =>
      createAutomationMessage(db, bus, {
        conversationId: await channelConversation(db, channelId),
        automationId: uuid(),
        bodyMd: "x",
      }),
    ).rejects.toThrow(
      expect.objectContaining({ status: 409, body: expect.objectContaining({ code: "CHANNEL_ARCHIVED" }) }),
    );
    expect(created).toHaveLength(0);
    expect((await listMessages(db, channelId, { limit: 10 })).messages).toEqual([]);
  });
});

describe("direct 의 멘션(사람 간 DM 계획 판정 PH6)", () => {
  async function person(db: Db, workspaceId: string, handle: string): Promise<string> {
    const id = uuid();
    await db
      .insert(users)
      .values({ id, workspaceId, handle, displayName: handle, authProvider: "local", createdAt: new Date() });
    await db.insert(memberships).values({ id: uuid(), workspaceId, userId: id, role: "member" });
    return id;
  }
  async function directSetup() {
    const t = await setup();
    const jun = await person(t.db, t.workspaceId, "jun");
    const kai = await person(t.db, t.workspaceId, "kai");
    const fin = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "fin",
      handle: "fin",
      name: "Fin",
    });
    const direct = await createDirectChannelForTest(t.db, {
      workspaceId: t.workspaceId,
      createdBy: t.userId,
      userIds: [jun],
      agentIds: [t.devId],
    });
    const conversationId = await seedConversation(t.db, direct.id, { createdBy: t.userId });
    const members = async () =>
      (
        await t.db
          .select({ id: channelMembers.memberId })
          .from(channelMembers)
          .where(eq(channelMembers.channelId, direct.id))
      )
        .map((m) => m.id)
        .sort();
    return { ...t, jun, kai, fin, direct, conversationId, members };
  }

  it("사람 글은 참여자만 토큰 — 비참여 사람·에이전트·손으로 쓴 토큰은 글자로, 자동 참여 없음", async () => {
    const t = await directSetup();
    const before = await t.members();
    const changes: string[] = [];
    t.bus.on("channel.member.changed", (p) => changes.push(p.channelId));
    const message = await createUserMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      authorId: t.userId,
      bodyMd: `@jun @dev @kai @fin <@u:${t.kai}> <@a:${t.fin.id}> <@u:${t.jun}>`,
      clientMsgId: "d1",
    });
    expect(message.mentions).toEqual({ users: [t.jun], agents: [t.devId] });
    expect(message.bodyMd.startsWith(`<@u:${t.jun}> <@a:${t.devId}> @kai @fin `)).toBe(true);
    expect(message.bodyMd).not.toContain(`<@u:${t.kai}>`);
    expect(message.bodyMd).not.toContain(`<@a:${t.fin.id}>`);
    expect(message.bodyMd.endsWith(`<@u:${t.jun}>`)).toBe(true);
    expect(await t.members()).toEqual(before);
    expect(changes).toEqual([]);
  });

  it("참여자가 아닌 더 긴 핸들이 있으면 짧은 참여자 핸들로 내려가지 않는다 — 「@지은이에게」는 지은이(비참여)라 글자로", async () => {
    const t = await setup();
    const short = await person(t.db, t.workspaceId, "지은");
    await person(t.db, t.workspaceId, "지은이");
    const direct = await createDirectChannelForTest(t.db, {
      workspaceId: t.workspaceId,
      createdBy: t.userId,
      userIds: [short],
      agentIds: [],
    });
    const conversationId = await seedConversation(t.db, direct.id, { createdBy: t.userId });
    const message = await createUserMessage(t.db, t.bus, {
      conversationId,
      authorId: t.userId,
      bodyMd: "@지은이에게 @지은에게",
      clientMsgId: "d-ko",
    });
    expect(message.bodyMd).toBe(`@지은이에게 <@u:${short}>에게`);
    expect(message.mentions).toEqual({ users: [short], agents: [] });
  });

  it("에이전트 정본도 같다 — 비참여 사람·에이전트의 토큰은 중화", async () => {
    const t = await directSetup();
    const message = await createAgentMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      agentId: t.devId,
      bodyMd: `@jun @kai @fin <@u:${t.kai}> <@a:${t.fin.id}>`,
      externalId: "d-agent-1",
    });
    expect(message.mentions).toEqual({ users: [t.jun], agents: [] });
    expect(message.bodyMd).not.toContain(`<@u:${t.kai}>`);
    expect(message.bodyMd).not.toContain(`<@a:${t.fin.id}>`);
  });
});
