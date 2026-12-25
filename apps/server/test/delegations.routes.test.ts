import type { MessageDelegation } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { agents, conversations } from "../src/db/schema.sqlite";
import { createChannel } from "../src/modules/channels/service";
import { getDelegation, insertDelegation } from "../src/modules/delegations/store";
import { createAgentMessage } from "../src/modules/messages/service";
import { insertRun } from "../src/modules/runs/store";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { createDirectChannelForTest, seedConversation } from "./helpers/seed";

// 「지금까지로 정리」(서브세션 스펙 「시간 초과」) — POST /delegations/:id/gather-now. 역할별 허용·거부의 전수는 roles.matrix.test.ts

describe("POST /api/v1/delegations/:id/gather-now", () => {
  let app: App;
  let owner: string;
  const member = { id: "", token: "" };
  const outsider = { id: "", token: "" };
  let agentId = "";
  let n = 0;

  beforeAll(async () => {
    app = await bootTestApp();
    owner = (await login(app)).token;
    Object.assign(member, await userWithRole(app, "mia", "member"));
    Object.assign(outsider, await userWithRole(app, "noah", "member"));
    agentId = uuid();
    app.db
      .insert(agents)
      .values({
        id: agentId,
        workspaceId: app.workspaceId,
        provider: "openclaw",
        providerAgentId: "guideline",
        handle: "guideline",
        name: "guideline",
        createdAt: new Date(),
        gatewayId: null,
      })
      .run();
  });
  afterAll(async () => {
    await app.close();
  });

  const post = (token: string, id: string) =>
    app.fastify.inject({
      method: "POST",
      url: `/api/v1/delegations/${id}/gather-now`,
      headers: { authorization: `Bearer ${token}` },
    });

  /** 그 대화에 모으는 중 위임 하나 — 위임 글 M 과 아직 도는 구성원 런 */
  const delegationIn = async (channelId: string, conversationId: string) => {
    const delegator = await insertRun(app.db, {
      channelId,
      conversationId,
      agentId,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `k:${++n}`,
      createdAt: new Date(),
    });
    const m = await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId,
      runId: delegator.id,
      externalId: uuid(),
      bodyMd: "맡김",
    });
    const member = await insertRun(app.db, {
      channelId,
      conversationId,
      agentId,
      triggerKind: "relay",
      rootMessageId: m.id,
      relayDepth: 1,
      sessionKey: `k:${++n}`,
      createdAt: new Date(),
    });
    await insertDelegation(
      app.db,
      {
        id: m.id,
        channelId,
        conversationId,
        threadRootId: null,
        delegatorAgentId: agentId,
        delegatorRunId: delegator.id,
        deadlineAt: null,
        createdAt: new Date(),
      },
      [{ position: 0, agentId, runId: member.id, blockedReason: null }],
    );
    return m.id;
  };
  const inChannel = async () => {
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: `g${++n}`,
    });
    const conversationId = await seedConversation(app.db, channel.id);
    return { channelId: channel.id, conversationId, id: await delegationIn(channel.id, conversationId) };
  };

  it("쓸 수 있는 사람이면 200 — 누른 사람을 남기고 요약을 돌려준다", async () => {
    const { id } = await inChannel();
    const res = await post(member.token, id);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { delegation: MessageDelegation };
    expect(body.delegation.gatheredByPerson).toBe(true);
    expect((await getDelegation(app.db, id))?.gatheredBy).toBe(member.id);
    expect((await getDelegation(app.db, id))?.status).not.toBe("gathering");
    // 두 번째 누름도 200 — 이미 정리로 넘어갔으면 아무것도 안 한다
    expect((await post(owner, id)).statusCode).toBe(200);
    expect((await getDelegation(app.db, id))?.gatheredBy).toBe(member.id);
  });

  it("없는 위임은 404", async () => {
    expect((await post(member.token, uuid())).statusCode).toBe(404);
  });

  it("그룹 DM 의 위임은 비참여자에게 404, 참여자는 200", async () => {
    const direct = await createDirectChannelForTest(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      userIds: [member.id],
      agentIds: [agentId],
    });
    const conversationId = await seedConversation(app.db, direct.id, { createdBy: app.ownerUserId });
    const id = await delegationIn(direct.id, conversationId);
    expect((await post(outsider.token, id)).statusCode).toBe(404);
    expect((await getDelegation(app.db, id))?.gatheredBy).toBeNull();
    expect((await post(member.token, id)).statusCode).toBe(200);
  });

  it("닫힌 대화의 위임은 409 CONVERSATION_CLOSED", async () => {
    const { conversationId, id } = await inChannel();
    app.db
      .update(conversations)
      .set({ closedAt: new Date(), closedBy: app.ownerUserId })
      .where(eq(conversations.id, conversationId))
      .run();
    const res = await post(member.token, id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "CONVERSATION_CLOSED" });
    expect((await getDelegation(app.db, id))?.status).toBe("gathering");
  });
});
