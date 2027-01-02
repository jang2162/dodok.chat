import { one } from "../src/db/client";
import { eq } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { describe, expect, it } from "vitest";
import { agentSessions, agents, channelMembers, channels, users, workspaces } from "../src/db/schema";
import { newTestDb, rawSql } from "./helpers/db";
import { channelConversation, seedChannelWithAgent } from "./helpers/seed";

describe("agent_sessions", () => {
  it("채널·에이전트당 한 행이고 promptRevision 기본값은 1", async () => {
    const db = await newTestDb();
    const { channelId, agentId } = await seedChannelWithAgent(db);
    expect((await one(db.select().from(channels).where(eq(channels.id, channelId))))?.promptRevision).toBe(1);
    await db.insert(agentSessions).values({
      id: uuidv7(),
      channelId,
      conversationId: await channelConversation(db, channelId),
      agentId,
      sessionKey: "k",
      promptRevisionAtStart: 1,
    });
    await expect(async () =>
      db.insert(agentSessions).values({
        id: uuidv7(),
        channelId,
        conversationId: await channelConversation(db, channelId),
        agentId,
        sessionKey: "k",
        promptRevisionAtStart: 1,
      }),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
  });

  it("0.21 까지의 로그인 표는 남지 않는다", async () => {
    const db = await newTestDb();
    const names = (
      await rawSql<{ name: string }>(
        db,
        "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'",
      )
    ).map((r) => r.name);
    expect(names).toContain("agent_sessions");
    for (const gone of ["user", "session", "account", "verification", "previous_token"])
      expect(names).not.toContain(gone);
  });
});

describe("seedChannelWithAgent", () => {
  it("workspaces·users·agents·channels·channel_members 에 행을 만든다", async () => {
    const db = await newTestDb();
    const ids = await seedChannelWithAgent(db, { agentHandle: "fin", channelName: "ops" });
    expect((await db.select().from(workspaces)).map((r) => r.id)).toEqual([ids.workspaceId]);
    expect(await one(db.select().from(users))).toMatchObject({
      id: ids.userId,
      workspaceId: ids.workspaceId,
      authProvider: "local",
    });
    expect(await one(db.select().from(agents))).toMatchObject({
      id: ids.agentId,
      provider: "openclaw",
      providerAgentId: "fin",
      handle: "fin",
    });
    expect(await one(db.select().from(channels))).toMatchObject({
      id: ids.channelId,
      name: "ops",
      relayPolicy: { maxRelayTurns: 4, allowPairs: "all" },
      visibility: "public",
    });
    const members = await db
      .select({ memberType: channelMembers.memberType, memberId: channelMembers.memberId })
      .from(channelMembers)
      .where(eq(channelMembers.channelId, ids.channelId));
    expect(members).toEqual(
      expect.arrayContaining([
        { memberType: "user", memberId: ids.userId },
        { memberType: "agent", memberId: ids.agentId },
      ]),
    );
    expect(members).toHaveLength(2);
  });
});
