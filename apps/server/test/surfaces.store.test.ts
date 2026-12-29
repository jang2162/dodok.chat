import type { Message } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it, vi } from "vitest";
import { messages, messageSurfaces } from "../src/db/schema";
import { deleteMessage, editMessage, hydrateForClient, listMessages } from "../src/modules/messages/service";
import { newSurface } from "../src/modules/surfaces/service";
import { getSurface, insertSurface, withSurfaces } from "../src/modules/surfaces/store";
import { inOrg, watchQueries } from "./helpers/db";
import { DEPLOY, surfaceSetup } from "./helpers/surfaces";
import { seedAgentSession, seedWorkspace } from "./helpers/seed";

const surfaceReads = (texts: string[]) => texts.filter((t) => /from "message_surfaces"/.test(t)).length;

describe("카드 저장", () => {
  it("메시지와 함께 저장하고, 정책과 만료를 싣는다", async () => {
    const t = await surfaceSetup();
    const card = await t.card(DEPLOY, { ttlMs: 60_000, reusable: true, allowedUsers: [t.userId] });
    expect(card.surfaceId).toMatch(/^srf_[0-9a-f-]{36}$/);
    const { surface, bodyMd, createdAt } = await t.shown(card.messageId);
    expect(bodyMd).toBe("배포를 시작했습니다");
    expect(surface).toMatchObject({ revision: 1, componentsRevision: 1, consumed: [] });
    expect(Date.parse(surface?.expiresAt ?? "") - Date.parse(createdAt)).toBe(60_000);
    expect(surface?.message.createSurface).toMatchObject({
      surfaceId: card.surfaceId,
      catalogId: "dodok.chat:chat/v1",
      dataModel: { done: 3, total: 8 },
      metadata: {
        extensions: { chat_dodok_policy: { ttlMs: 60_000, reusable: true, allowedUsers: [t.userId] } },
      },
    });
  });

  it("같은 outboundId 가 다시 오면 저장된 메시지와 카드 id 를 돌려준다", async () => {
    const t = await surfaceSetup();
    const first = await t.send(DEPLOY, { outboundId: "same" });
    expect(await t.send(DEPLOY, { outboundId: "same" })).toEqual(first);
    expect(await t.db.select().from(messageSurfaces)).toHaveLength(1);
    // 카드 없이 보낸 글에는 카드 id 가 없다
    expect(await t.send("", { outboundId: "plain", surface: undefined })).not.toHaveProperty("surfaceId");
  });

  it("변환하지 못하면 메시지도 없고, 고칠 곳을 적은 VALIDATION 이다", async () => {
    const t = await surfaceSetup();
    await expect(t.send("root = Colum([])")).rejects.toMatchObject({
      code: "VALIDATION",
      message: expect.stringContaining("`Colum` 은 없는 부품입니다"),
    });
    expect(await t.db.select().from(messages)).toHaveLength(0);
  });

  it("카드 저장이 실패하면 메시지도 없다", async () => {
    const t = await surfaceSetup();
    const { messageId } = await t.card();
    const row = (await t.db.select().from(messageSurfaces))[0]!;
    // 메시지 하나에 카드 하나 — 둘째는 DB 가 거절한다
    await expect(
      t.db.tx(async (tx) => {
        await tx.update(messages).set({ bodyMd: "바뀜" }).where(eq(messages.id, messageId));
        await insertSurface(
          tx,
          { messageId, agentId: row.agentId, now: new Date() },
          newSurface({ format: "express", code: DEPLOY, ttlMs: 1000, reusable: false }),
        );
      }),
    ).rejects.toThrow();
    expect((await t.shown(messageId)).bodyMd).toBe("배포를 시작했습니다");
    expect(await t.db.select().from(messageSurfaces)).toHaveLength(1);
  });

  it("목록·스레드·찾아간 자리에 모두 카드가 있고, 카드를 찾는 질의는 한 페이지에 한 번이다", async () => {
    const t = await surfaceSetup();
    const root = await t.card();
    const threadRootId = root.messageId;
    const key = `agent:dev:dodok:channel:${t.conversationId}:thread:${threadRootId}`;
    const reply = await t.send(DEPLOY, { threadId: threadRootId, sessionKey: key }).catch((e: unknown) => e);
    // 스레드 세션이 없으면 정본도 받지 않는다 — 세션을 만들고 다시
    expect(reply).toMatchObject({ code: "FORBIDDEN" });
    await seedAgentSession(t.db, { conversationId: t.conversationId, agentId: t.agentId, threadRootId });
    await t.send(DEPLOY, { threadId: threadRootId, sessionKey: key });
    await t.card();

    const seen = watchQueries();
    const { messages: roots } = await listMessages(t.db, t.channelId, { limit: 50 });
    seen.restore();
    expect(roots.map((m) => m.surface?.revision)).toEqual([1, 1]);
    expect(surfaceReads(seen.texts)).toBe(1);
    const pages = await Promise.all([
      listMessages(t.db, t.channelId, { limit: 50, scope: { threadRootId } }),
      listMessages(t.db, t.channelId, { limit: 50, aroundSeq: roots[0]!.seq }),
    ]);
    for (const page of pages) for (const m of page.messages) expect(m.surface, m.id).toBeDefined();
    // 스레드는 루트와 답글
    expect(pages[0]?.messages).toHaveLength(2);
  });

  it("카드가 있을 수 없는 글만 있으면 질의하지 않는다", async () => {
    const t = await surfaceSetup();
    const { messageId } = await t.card();
    const card = await t.shown(messageId);
    const seen = watchQueries();
    const user: Message = { ...card, authorType: "user", surface: undefined };
    expect(await withSurfaces(t.db, [user])).toEqual([user]);
    seen.restore();
    expect(surfaceReads(seen.texts)).toBe(0);
  });

  it("상한을 줄이기 전의 카드나 모르는 부품이 저장돼 있어도 페이지를 읽는다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    const components = Array.from({ length: 150 }, (_, i) => ({ id: `x-${i}`, component: "Hologram" }));
    await t.db.update(messageSurfaces).set({ components }).where(eq(messageSurfaces.id, surfaceId));
    expect((await t.shown(messageId)).surface?.message.createSurface.components).toHaveLength(150);
  });

  it("카드가 있는 글은 고치거나 지울 수 없고, 에이전트가 카드를 없애면 지울 수 있다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    const input = { messageId, userId: t.userId };
    const deps = { abortRun: vi.fn(), logger: { error: vi.fn() }, resetAutoTitle: async () => undefined };
    const rejected = { body: { code: "VALIDATION" } };
    await expect(editMessage(t.db, t.bus, { ...input, bodyMd: "x" })).rejects.toMatchObject(rejected);
    await expect(deleteMessage(t.db, t.bus, deps, input)).rejects.toMatchObject(rejected);
    await t.update(surfaceId, `deleteSurface("${surfaceId}")`);
    // 이제 막는 것은 카드가 아니라 권한이다(이 사람은 관리자가 아니다)
    await expect(deleteMessage(t.db, t.bus, deps, input)).rejects.toMatchObject({
      body: { code: "FORBIDDEN" },
    });
  });

  it("다른 조직의 카드는 보이지 않는다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    const other = inOrg(t.db, uuid());
    await seedWorkspace(other);
    const card = await t.shown(messageId);
    expect(await getSurface(other, surfaceId)).toBeUndefined();
    const [seen] = await hydrateForClient(other, [{ ...card, surface: undefined }]);
    expect(seen?.surface).toBeUndefined();
  });
});
