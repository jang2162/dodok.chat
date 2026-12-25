import { one } from "../src/db/client";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agentSessions, agents } from "../src/db/schema";
import { updateChannel } from "../src/modules/channels/service";
import {
  ensureProviderSessionId,
  ensureSession,
  renewSessionOnPromptChange,
} from "../src/modules/sessions/service";
import { newTestDb } from "./helpers/db";
import { channelConversation, seedChannelWithAgent } from "./helpers/seed";

async function setup() {
  const db = await newTestDb();
  const adapter = new FakeAdapter();
  const ids = await seedChannelWithAgent(db);
  // handle 과 다른 값으로 두어 세션 키가 agents.providerAgentId 에서 오는지 가른다
  await db.update(agents).set({ providerAgentId: "dev-main" }).where(eq(agents.id, ids.agentId));
  return { db, adapter, ...ids };
}

describe("sessions service", () => {
  it("첫 ensureSession 은 현재 promptRevision 으로 행을 만들고 needsPromptContext=false, 다시 불러도 같은 행", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    const first = await ensureSession(db, adapter, {
      conversationId: await channelConversation(db, channelId),
      agentId,
    });
    expect(first.needsPromptContext).toBe(false);
    expect(first.session).toMatchObject({
      channelId,
      agentId,
      sessionKey: `agent:dev-main:dodok:channel:${await channelConversation(db, channelId)}`,
      promptRevisionAtStart: 1,
    });

    const again = await ensureSession(db, adapter, {
      conversationId: await channelConversation(db, channelId),
      agentId,
    });
    expect(again.session.id).toBe(first.session.id);
    expect(again.needsPromptContext).toBe(false);
    expect(await db.select().from(agentSessions)).toHaveLength(1);
  });

  it("세션이 생긴 뒤 채널 promptRevision 이 오르면 needsPromptContext=true", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    await ensureSession(db, adapter, { conversationId: await channelConversation(db, channelId), agentId });
    await updateChannel(db, channelId, { prompt: "짧게 답해" });
    await updateChannel(db, channelId, { prompt: "더 짧게" });

    const stale = await ensureSession(db, adapter, {
      conversationId: await channelConversation(db, channelId),
      agentId,
    });
    expect(stale.session.promptRevisionAtStart).toBe(1);
    expect(stale.needsPromptContext).toBe(true);
  });

  it("ensureProviderSessionId 는 비었을 때 UUID 를 써 두고 다음에는 같은 값", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    const { session } = await ensureSession(db, adapter, {
      conversationId: await channelConversation(db, channelId),
      agentId,
    });
    expect(session.providerSessionId).toBeNull();

    const first = await ensureProviderSessionId(db, session.id);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await ensureProviderSessionId(db, session.id)).toBe(first);

    await expect(async () =>
      ensureProviderSessionId(db, "01a09fc9-d204-7551-89d6-38544d07a1ff"),
    ).rejects.toThrow();
  });

  it("renewSessionOnPromptChange — 리비전이 그대로면 아무것도 안 바꾸고 false", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    const { session } = await ensureSession(db, adapter, {
      conversationId: await channelConversation(db, channelId),
      agentId,
    });
    const id = await ensureProviderSessionId(db, session.id);
    await updateChannel(db, channelId, { prompt: null, topic: "주제만" });
    expect(await renewSessionOnPromptChange(db, session.id)).toBe(false);
    expect(await ensureProviderSessionId(db, session.id)).toBe(id);
  });

  it("renewSessionOnPromptChange — 리비전이 오르면 세션 id 를 비우고 리비전을 맞춘다, 한 번만 true", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    const { session } = await ensureSession(db, adapter, {
      conversationId: await channelConversation(db, channelId),
      agentId,
    });
    const old = await ensureProviderSessionId(db, session.id);
    await updateChannel(db, channelId, { prompt: "짧게 답해" });

    expect(await renewSessionOnPromptChange(db, session.id)).toBe(true);
    const row = await one(db.select().from(agentSessions).where(eq(agentSessions.id, session.id)));
    expect(row).toMatchObject({
      providerSessionId: null,
      promptRevisionAtStart: 2,
    });
    expect(
      (
        await ensureSession(db, adapter, {
          conversationId: await channelConversation(db, channelId),
          agentId,
        })
      ).needsPromptContext,
    ).toBe(false);
    expect(await renewSessionOnPromptChange(db, session.id)).toBe(false);
    expect(await ensureProviderSessionId(db, session.id)).not.toBe(old);
  });

  it("renewSessionOnPromptChange — 아직 세션 id 가 없으면(대화 전) 리비전만 맞추고 false", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    const { session } = await ensureSession(db, adapter, {
      conversationId: await channelConversation(db, channelId),
      agentId,
    });
    await updateChannel(db, channelId, { prompt: "짧게 답해" });
    expect(await renewSessionOnPromptChange(db, session.id)).toBe(false);
    expect(
      (
        await ensureSession(db, adapter, {
          conversationId: await channelConversation(db, channelId),
          agentId,
        })
      ).session.promptRevisionAtStart,
    ).toBe(2);
  });

  it("renewSessionOnPromptChange — 스레드 세션 행은 채널 행과 따로 센다", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    const threadRootId = "01a09fc9-d204-7551-89d6-38544d07a1ff";
    const channelSession = (
      await ensureSession(db, adapter, {
        conversationId: await channelConversation(db, channelId),
        agentId,
      })
    ).session;
    const threadSession = (
      await ensureSession(db, adapter, {
        conversationId: await channelConversation(db, channelId),
        agentId,
        threadRootId,
      })
    ).session;
    await ensureProviderSessionId(db, channelSession.id);
    const threadId = await ensureProviderSessionId(db, threadSession.id);
    await updateChannel(db, channelId, { prompt: "짧게 답해" });

    expect(await renewSessionOnPromptChange(db, channelSession.id)).toBe(true);
    const threadRow = await one(
      db.select().from(agentSessions).where(eq(agentSessions.id, threadSession.id)),
    );
    expect(threadRow).toMatchObject({ providerSessionId: threadId, promptRevisionAtStart: 1 });
    expect(await renewSessionOnPromptChange(db, threadSession.id)).toBe(true);
  });

  it("스레드 세션은 (에이전트, 채널, 스레드)마다 따로 — 키에 스레드 접미사, 채널 세션과 섞이지 않는다", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    const ROOT_A = "01a09fc9-d204-7551-89d6-38544d07a1aa";
    const ROOT_B = "01a09fc9-d204-7551-89d6-38544d07a1bb";
    const channel = (
      await ensureSession(db, adapter, {
        conversationId: await channelConversation(db, channelId),
        agentId,
      })
    ).session;
    const a = (
      await ensureSession(db, adapter, {
        conversationId: await channelConversation(db, channelId),
        agentId,
        threadRootId: ROOT_A,
      })
    ).session;
    const b = (
      await ensureSession(db, adapter, {
        conversationId: await channelConversation(db, channelId),
        agentId,
        threadRootId: ROOT_B,
      })
    ).session;
    expect(a.sessionKey).toBe(
      `agent:dev-main:dodok:channel:${await channelConversation(db, channelId)}:thread:${ROOT_A}`,
    );
    expect(a.threadRootId).toBe(ROOT_A);
    expect(new Set([channel.id, a.id, b.id]).size).toBe(3);
    expect(
      (
        await ensureSession(db, adapter, {
          conversationId: await channelConversation(db, channelId),
          agentId,
          threadRootId: ROOT_A,
        })
      ).session.id,
    ).toBe(a.id);
    expect(
      (
        await ensureSession(db, adapter, {
          conversationId: await channelConversation(db, channelId),
          agentId,
        })
      ).session.id,
    ).toBe(channel.id);
    expect(await db.select().from(agentSessions)).toHaveLength(3);
  });

  describe("리액션 커서(reactions_seen_at) — 새 세션은 그 전에 달린 리액션을 받지 않는다", () => {
    const LONG_AGO = new Date("2000-01-01T00:00:00.000Z");
    const cursorOf = async (db: Awaited<ReturnType<typeof setup>>["db"], id: string) =>
      (await one(db.select().from(agentSessions).where(eq(agentSessions.id, id))))?.reactionsSeenAt;
    const rewind = async (db: Awaited<ReturnType<typeof setup>>["db"], id: string) =>
      db.update(agentSessions).set({ reactionsSeenAt: LONG_AGO }).where(eq(agentSessions.id, id));

    it("ensureSession 이 만든 행(채널·스레드)은 만든 시각", async () => {
      const { db, adapter, channelId, agentId } = await setup();
      const before = Date.now();
      const channel = (
        await ensureSession(db, adapter, {
          conversationId: await channelConversation(db, channelId),
          agentId,
        })
      ).session;
      const thread = (
        await ensureSession(db, adapter, {
          conversationId: await channelConversation(db, channelId),
          agentId,
          threadRootId: "01a09fc9-d204-7551-89d6-38544d07a1dd",
        })
      ).session;
      for (const row of [channel, thread]) {
        expect(row.reactionsSeenAt?.getTime()).toBeGreaterThanOrEqual(before);
        expect((await cursorOf(db, row.id))?.getTime()).toBeGreaterThanOrEqual(before);
      }
    });

    it("이미 있는 행을 ensureSession 이 다시 읽을 때는 커서를 건드리지 않는다", async () => {
      const { db, adapter, channelId, agentId } = await setup();
      const { session } = await ensureSession(db, adapter, {
        conversationId: await channelConversation(db, channelId),
        agentId,
      });
      await rewind(db, session.id);
      expect(
        (
          await ensureSession(db, adapter, {
            conversationId: await channelConversation(db, channelId),
            agentId,
          })
        ).session.reactionsSeenAt,
      ).toEqual(LONG_AGO);
    });

    it("새 스레드 행은 min(지금, 채널 세션 행 커서) — 스레드를 열기 전 루트 반응을 받는다, 채널 행은 그대로", async () => {
      const { db, adapter, channelId, agentId } = await setup();
      const conversationId = await channelConversation(db, channelId);
      const channel = (await ensureSession(db, adapter, { conversationId, agentId })).session;
      await rewind(db, channel.id);
      const thread = (
        await ensureSession(db, adapter, {
          conversationId,
          agentId,
          threadRootId: "01a09fc9-d204-7551-89d6-38544d07a1aa",
        })
      ).session;
      expect(thread.reactionsSeenAt).toEqual(LONG_AGO);
      expect(await cursorOf(db, channel.id)).toEqual(LONG_AGO);
    });

    it("채널 세션 행이 없거나 커서가 비었으면 새 스레드 행은 지금", async () => {
      const { db, adapter, channelId, agentId } = await setup();
      const conversationId = await channelConversation(db, channelId);
      const before = Date.now();
      const lone = (
        await ensureSession(db, adapter, {
          conversationId,
          agentId,
          threadRootId: "01a09fc9-d204-7551-89d6-38544d07a1bb",
        })
      ).session;
      expect(lone.reactionsSeenAt?.getTime()).toBeGreaterThanOrEqual(before);

      const channel = (await ensureSession(db, adapter, { conversationId, agentId })).session;
      await db.update(agentSessions).set({ reactionsSeenAt: null }).where(eq(agentSessions.id, channel.id));
      const after = Date.now();
      const thread = (
        await ensureSession(db, adapter, {
          conversationId,
          agentId,
          threadRootId: "01a09fc9-d204-7551-89d6-38544d07a1cc",
        })
      ).session;
      expect(thread.reactionsSeenAt?.getTime()).toBeGreaterThanOrEqual(after);
    });

    it("renewSessionOnPromptChange 는 리비전이 바뀌었을 때만 지금으로 올린다", async () => {
      const { db, adapter, channelId, agentId } = await setup();
      const { session } = await ensureSession(db, adapter, {
        conversationId: await channelConversation(db, channelId),
        agentId,
      });
      await ensureProviderSessionId(db, session.id);
      await rewind(db, session.id);

      expect(await renewSessionOnPromptChange(db, session.id)).toBe(false);
      expect(await cursorOf(db, session.id)).toEqual(LONG_AGO);

      await updateChannel(db, channelId, { prompt: "짧게 답해" });
      const before = Date.now();
      expect(await renewSessionOnPromptChange(db, session.id)).toBe(true);
      expect((await cursorOf(db, session.id))?.getTime()).toBeGreaterThanOrEqual(before);
    });
  });

  it("규칙 밖 providerAgentId 는 세션 키를 만들지 않고 던진다(빌더 규칙)", async () => {
    const { db, adapter, channelId, agentId } = await setup();
    await db.update(agents).set({ providerAgentId: "dev:main" }).where(eq(agents.id, agentId));
    await expect(async () =>
      ensureSession(db, adapter, { conversationId: await channelConversation(db, channelId), agentId }),
    ).rejects.toThrow();
    expect(await db.select().from(agentSessions)).toHaveLength(0);
  });
});
