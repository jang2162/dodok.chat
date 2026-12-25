import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { channelMembers, messages, users } from "../src/db/schema.sqlite";
import { createAgent } from "../src/modules/agents/service";
import { createChannel } from "../src/modules/channels/service";
import { createUserMessage } from "../src/modules/messages/service";
import { SEARCH_PAGE_SIZE, searchMessages } from "../src/modules/search/service";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb } from "./helpers/db";
import {
  createDirectChannelForTest,
  createDmChannelForTest,
  seedConversation,
  seedWorkspace,
} from "./helpers/seed";

// 검색이 남의 DM 을 SQL 단계에서 거르는가(에이전트 DM 계획 Review Focus 2) — 결과를 뽑은 뒤 거르면 남의 DM 에 걸린 행이 페이지
// 자리를 먹어 빈 페이지·짧은 페이지가 나오고, 커서가 그 행을 가리켜 다음 페이지가 어긋난다

const NOW = new Date();
const WORD = "배포절차";

async function setup() {
  const db = newTestDb();
  const bus = new ServerBus();
  const { workspaceId, userId: other } = seedWorkspace(db, { userHandle: "jang" });
  const mia = uuid();
  await db
    .insert(users)
    .values({
      id: mia,
      workspaceId,
      handle: "mia",
      displayName: "mia",
      authProvider: "email",
      createdAt: NOW,
    })
    .run();
  const agent = await createAgent(db, { workspaceId, providerAgentId: "dev", handle: "dev", name: "Dev" });
  const dm = await createDmChannelForTest(db, { workspaceId, ownerId: mia, agentId: agent.id });
  const channel = await createChannel(db, { workspaceId, createdBy: other, name: "general" });
  const dmConversation = await seedConversation(db, dm.id, { createdBy: mia });
  const channelConversation = await seedConversation(db, channel.id);
  let n = 0;
  const say = async (conversationId: string, authorId: string, count: number) => {
    for (let i = 0; i < count; i++)
      await createUserMessage(db, bus, {
        conversationId,
        authorId,
        bodyMd: `${WORD} ${i}`,
        clientMsgId: `c${n++}`,
      });
  };
  // DM 행이 앞 페이지 자리에 섞이게 둘을 번갈아 넣는다 — 한쪽을 몰아 넣으면 최신순 동점 정렬에서 DM 이 통째로 뒤로 밀려 걸러도 티가 안 난다
  for (let round = 0; round < 30; round++) {
    await say(dmConversation, mia, 4);
    await say(channelConversation, other, 1);
  }
  return { db, bus, workspaceId, mia, other, agent, dm, channel, channelConversation };
}

/** 커서를 끝까지 따라가며 모든 페이지를 모은다 */
async function allPages(db: Awaited<ReturnType<typeof setup>>["db"], workspaceId: string, userId: string) {
  const pages: string[][] = [];
  const channels = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await searchMessages(
      db,
      workspaceId,
      userId,
      { q: WORD, ...(cursor ? { cursor } : {}) },
      NOW,
    );
    pages.push(page.hits.map((h) => h.messageId));
    for (const h of page.hits) channels.add(h.channelId);
    cursor = page.nextCursor;
  } while (cursor !== undefined && pages.length < 50);
  return { pages, ids: pages.flat(), channels };
}

describe("검색 — 남의 DM 은 SQL 에서 거른다", () => {
  it("남의 DM 에 120개·채널에 30개 → 남은 30개를 꽉 찬 페이지로 겹침·빠짐 없이, 주인은 150개", async () => {
    const { db, workspaceId, mia, other, dm, channel } = await setup();

    const theirs = await allPages(db, workspaceId, other);
    expect(theirs.ids).toHaveLength(30);
    expect(new Set(theirs.ids).size).toBe(30);
    expect([...theirs.channels]).toEqual([channel.id]);
    // 마지막 페이지 말고는 모두 꽉 찬다 — 뽑은 뒤 거르면 남의 DM 행이 자리를 먹어 짧아진다
    expect(theirs.pages.slice(0, -1).every((p) => p.length === SEARCH_PAGE_SIZE)).toBe(true);
    expect(theirs.pages.map((p) => p.length)).toEqual([20, 10]);

    const own = await allPages(db, workspaceId, mia);
    expect(own.ids).toHaveLength(150);
    expect(new Set(own.ids).size).toBe(150);
    expect([...own.channels].sort()).toEqual([dm.id, channel.id].sort());
  });

  it("2글자 검색(LIKE)도 같은 범위 — 남에게는 채널 것만", async () => {
    const { db, workspaceId, other, channel } = await setup();
    const res = await searchMessages(db, workspaceId, other, { q: "배포" }, NOW);
    expect(res.hits).toHaveLength(30);
    expect(new Set(res.hits.map((h) => h.channelId))).toEqual(new Set([channel.id]));
  });

  it("남의 DM 에만 붙은 에이전트 별칭은 그 에이전트로 풀리지 않는다 — 주인에게만 풀린다", async () => {
    const { db, bus, workspaceId, mia, other, agent, dm, channel, channelConversation } = await setup();
    // 별칭은 DM 의 에이전트 멤버 행에만(PD9 가 DM 멤버 바꾸기를 막으므로 DB 에 직접 넣는다)
    await db
      .update(channelMembers)
      .set({ aliases: ["secretnick"] })
      .where(and(eq(channelMembers.channelId, dm.id), eq(channelMembers.memberId, agent.id)))
      .run();
    // 일반 채널의 그 에이전트 멘션 — 본문에는 토큰만 있어 글자 「@secretnick」 로는 걸리지 않는다
    const mention = await createUserMessage(db, bus, {
      conversationId: channelConversation,
      authorId: other,
      bodyMd: "임시",
      clientMsgId: "alias-mention",
    });
    await db
      .update(messages)
      .set({ bodyMd: `<@a:${agent.id}> 회의록` })
      .where(eq(messages.id, mention.id))
      .run();
    const hits = async (userId: string) =>
      (await searchMessages(db, workspaceId, userId, { q: "@secretnick" }, NOW)).hits.map((h) => [
        h.messageId,
        h.channelId,
      ]);
    expect(await hits(other)).toEqual([]);
    expect(await hits(mia)).toEqual([[mention.id, channel.id]]);
  });

  it("그룹 direct 에 120개·채널에 30개 → 참여하지 않은 사람은 채널 30개를 꽉 찬 페이지로, 참여자는 150개", async () => {
    const db = newTestDb();
    const bus = new ServerBus();
    const { workspaceId, userId: other } = seedWorkspace(db, { userHandle: "jang" });
    const person = (handle: string) => {
      const id = uuid();
      db.insert(users)
        .values({ id, workspaceId, handle, displayName: handle, authProvider: "email", createdAt: NOW })
        .run();
      return id;
    };
    const mia = person("mia");
    const jun = person("jun");
    const agent = await createAgent(db, { workspaceId, providerAgentId: "dev", handle: "dev", name: "Dev" });
    const direct = await createDirectChannelForTest(db, {
      workspaceId,
      createdBy: mia,
      userIds: [jun],
      agentIds: [agent.id],
    });
    const channel = await createChannel(db, { workspaceId, createdBy: other, name: "general" });
    const directConversation = await seedConversation(db, direct.id, { createdBy: mia });
    const channelConversation = await seedConversation(db, channel.id);
    let n = 0;
    const say = async (conversationId: string, authorId: string, count: number) => {
      for (let i = 0; i < count; i++)
        await createUserMessage(db, bus, {
          conversationId,
          authorId,
          bodyMd: `${WORD} ${i}`,
          clientMsgId: `d${n++}`,
        });
    };
    // 위 DM 사례와 같은 까닭으로 번갈아 넣는다
    for (let round = 0; round < 30; round++) {
      await say(directConversation, mia, 4);
      await say(channelConversation, other, 1);
    }

    const theirs = await allPages(db, workspaceId, other);
    expect(theirs.ids).toHaveLength(30);
    expect([...theirs.channels]).toEqual([channel.id]);
    expect(theirs.pages.map((p) => p.length)).toEqual([20, 10]);

    const participant = await allPages(db, workspaceId, jun);
    expect(participant.ids).toHaveLength(150);
    expect(new Set(participant.ids).size).toBe(150);
    expect([...participant.channels].sort()).toEqual([direct.id, channel.id].sort());
  });
});
