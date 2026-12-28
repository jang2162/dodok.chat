/**
 * 서브세션 REST(서브세션 계획 Task 7) — 사람이 열기·닫기, 부모 닫기의 연쇄 확인(409), 세션 목록은 최상위만·parentId 로 자식,
 * 내려 보내는 대화에 서브세션 칸(agentIds·state)이 채워진다. 역할 전수는 roles.matrix.test.ts
 */
import type { Conversation, ConversationList } from "@dodok/shared";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { channels as channelsTable, runs as runsTable } from "../src/db/schema";
import { addMember } from "../src/modules/channels/service";
import { insertRun, updateRun } from "../src/modules/runs/store";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { newAgent, newChannel } from "./helpers/control";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { createDirectChannelForTest, seedConversation } from "./helpers/seed";
import { eq } from "drizzle-orm";

describe("서브세션 REST", () => {
  let app: App;
  let owner: string;
  const mia = { id: "", token: "" };

  beforeAll(async () => {
    app = await bootTestApp();
    owner = (await login(app)).token;
    Object.assign(mia, await userWithRole(app, "mia", "member"));
  });
  afterAll(async () => {
    await app.close();
  });

  const call = (token: string, method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
    app.fastify.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload }),
    });

  /** 에이전트 둘이 있는 채널의 세션 하나 */
  const session = async () => {
    const channel = await newChannel(app);
    const a = await newAgent(app);
    const b = await newAgent(app);
    for (const agent of [a, b])
      await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const conversationId = await seedConversation(app.db, channel.id);
    return { channel, a, b, conversationId };
  };
  const open = async (token: string, conversationId: string, targets: object[]) =>
    call(token, "POST", `/api/v1/conversations/${conversationId}/subsessions`, { targets });

  it("a person opens one subsession per target — 201, children under the parent", async () => {
    const { a, b, conversationId } = await session();
    const res = await open(owner, conversationId, [
      { agentId: a.id, brief: "하나" },
      { handle: b.handle, brief: "둘", title: "둘째" },
    ]);
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as {
      anchorMessageId: string;
      subsessions: { conversationId: string; title: string }[];
    };
    expect(body.subsessions).toHaveLength(2);
    expect(body.subsessions[1]?.title).toBe("둘째");
    const child = (
      await call(owner, "GET", `/api/v1/conversations/${body.subsessions[1]?.conversationId}`)
    ).json() as {
      conversation: Conversation;
    };
    expect(child.conversation.subsession).toMatchObject({
      parentConversationId: conversationId,
      originMessageId: body.anchorMessageId,
      depth: 1,
      agentIds: [b.id],
    });
  });

  it("session policy managers keeps a plain member out (403), a non-participant of a group DM sees 404", async () => {
    const { channel, a, conversationId } = await session();
    await app.db
      .update(channelsTable)
      .set({ sessionPolicy: { create: "managers" } })
      .where(eq(channelsTable.id, channel.id));
    expect((await open(mia.token, conversationId, [{ agentId: a.id, brief: "x" }])).statusCode).toBe(403);

    const group = await createDirectChannelForTest(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      userIds: [],
      agentIds: [a.id],
    });
    const groupSession = await seedConversation(app.db, group.id);
    expect((await open(mia.token, groupSession, [{ agentId: a.id, brief: "x" }])).statusCode).toBe(404);
  });

  it("a person closes with a result — stored, closed, hydrated", async () => {
    const { a, conversationId } = await session();
    const opened = (await open(owner, conversationId, [{ agentId: a.id, brief: "봐 줘" }])).json() as {
      subsessions: { conversationId: string }[];
    };
    const sub = opened.subsessions[0]?.conversationId as string;
    const res = await call(owner, "POST", `/api/v1/conversations/${sub}/close-subsession`, {
      result: "다 됐음",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { conversation: Conversation }).conversation.subsession).toMatchObject({
      state: "closed",
      resultText: "다 됐음",
      agentIds: [a.id],
    });
    // 서브세션이 아닌 대화는 VALIDATION
    expect(
      (await call(owner, "POST", `/api/v1/conversations/${conversationId}/close-subsession`, {})).statusCode,
    ).toBe(400);
  });

  it("the person whose run opened an agent subsession may close it, another member may not", async () => {
    const { channel, a, b, conversationId } = await session();
    const run = await insertRun(app.db, {
      channelId: channel.id,
      conversationId,
      agentId: a.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `agent:${a.providerAgentId}:dodok:channel:${conversationId}`,
      connectionId: FAKE_GATEWAY_ID,
      requestedBy: mia.id,
      createdAt: new Date(),
    });
    const opened = await app.services.subsessions.openByAgent({
      run,
      targets: [{ agentId: b.id, brief: "봐 줘" }],
    });
    const sub = opened.subsessions[0]?.conversationId as string;
    const noah = await userWithRole(app, `noah${uuid().slice(-6)}`, "member");
    expect(
      (await call(noah.token, "POST", `/api/v1/conversations/${sub}/close-subsession`, {})).statusCode,
    ).toBe(403);
    expect(
      (await call(mia.token, "POST", `/api/v1/conversations/${sub}/close-subsession`, {})).statusCode,
    ).toBe(200);
  });

  it("closing a parent with an open child is 409 with openSubsessions, cascade closes both", async () => {
    const { a, conversationId } = await session();
    await open(owner, conversationId, [{ agentId: a.id, brief: "봐 줘" }]);
    const refused = await call(owner, "PATCH", `/api/v1/conversations/${conversationId}`, { closed: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "CONFLICT", details: { openSubsessions: 1 } });
    // `ifIdle` 로 묻지 않은 쪽(옛 화면·바깥 도구)의 답은 그대로다
    expect((refused.json() as { details: object }).details).toEqual({ openSubsessions: 1 });
    const asked = await call(owner, "PATCH", `/api/v1/conversations/${conversationId}`, {
      closed: true,
      ifIdle: true,
    });
    expect(asked.statusCode).toBe(409);
    expect(asked.json()).toMatchObject({ details: { openSubsessions: 1 } });
    const done = await call(owner, "PATCH", `/api/v1/conversations/${conversationId}`, {
      closed: true,
      cascade: true,
    });
    expect(done.statusCode, done.body).toBe(200);
  });

  it("close-subsession with an open child is 409 with openSubsessions, cascade keeps the result and closes the child", async () => {
    const { a, b, conversationId } = await session();
    const sub = (
      (await open(owner, conversationId, [{ agentId: a.id, brief: "봐 줘" }])).json() as {
        subsessions: { conversationId: string }[];
      }
    ).subsessions[0]?.conversationId as string;
    const grand = (
      (await open(owner, sub, [{ agentId: b.id, brief: "더 봐 줘" }])).json() as {
        subsessions: { conversationId: string }[];
      }
    ).subsessions[0]?.conversationId as string;
    const url = `/api/v1/conversations/${sub}/close-subsession`;

    const refused = await call(owner, "POST", url, { result: "결론" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "CONFLICT", details: { openSubsessions: 1 } });

    const done = await call(owner, "POST", url, { result: "결론", cascade: true });
    expect(done.statusCode, done.body).toBe(200);
    expect((done.json() as { conversation: Conversation }).conversation.subsession).toMatchObject({
      state: "closed",
      resultText: "결론",
    });
    const child = (await call(owner, "GET", `/api/v1/conversations/${grand}`)).json() as {
      conversation: Conversation;
    };
    expect(child.conversation.subsession).toMatchObject({
      state: "closed",
      resultText: "(본 세션이 닫힘)",
    });
  });

  it("the session list holds top-level sessions only, parentId lists the children with their state", async () => {
    const { channel, a, b, conversationId } = await session();
    const updated: Conversation[] = [];
    const off = app.bus.on("conversation.updated", (p) => updated.push(p.conversation));
    let opened: { subsessions: { conversationId: string }[] };
    try {
      opened = (
        await open(owner, conversationId, [
          { agentId: a.id, brief: "하나" },
          { agentId: b.id, brief: "둘" },
        ])
      ).json() as typeof opened;
    } finally {
      off();
    }
    // 열면 부모의 conversation.updated 가 새 수를 싣는다 — 웹 목록이 접기 단추를 그 자리에서 단다
    expect(updated.filter((c) => c.id === conversationId).at(-1)?.subsessionCount).toBe(2);
    const parent = (await call(owner, "GET", `/api/v1/conversations/${conversationId}`)).json() as {
      conversation: Conversation;
    };
    expect(parent.conversation.subsessionCount).toBe(2);
    const top = (
      await call(owner, "GET", `/api/v1/channels/${channel.id}/conversations?status=all`)
    ).json() as ConversationList;
    expect(top.conversations.map((c) => c.id)).toEqual([conversationId]);
    // 웹 목록이 접기 단추를 달 행을 안다 — 직계 서브세션 수(자식 줄은 펼칠 때 parentId 로 받는다)
    expect(top.conversations[0]?.subsessionCount).toBe(2);

    const children = (
      await call(
        owner,
        "GET",
        `/api/v1/channels/${channel.id}/conversations?status=all&parentId=${conversationId}`,
      )
    ).json() as ConversationList;
    expect(children.conversations.map((c) => c.id).sort()).toEqual(
      opened.subsessions.map((s) => s.conversationId).sort(),
    );
    // 사람이 연 서브세션의 브리프 런은 FakeAdapter 가 아직 끝내지 않았다 — 열림. 칸은 채워져 나간다
    for (const c of children.conversations) {
      expect(c.subsession?.agentIds).toHaveLength(1);
      expect(c.subsession?.state).toMatch(/^(open|needs_attention)$/);
      // 자식이 없는 대화는 칸을 싣지 않는다
      expect(c.subsessionCount).toBeUndefined();
    }
  });

  it("needs_attention and agentIds go out on the list, the single read, conversation.updated and list_conversations", async () => {
    const { channel, a, conversationId } = await session();
    const opened = (await open(owner, conversationId, [{ agentId: a.id, brief: "봐 줘" }])).json() as {
      subsessions: { conversationId: string }[];
    };
    const sub = opened.subsessions[0]?.conversationId as string;
    // 브리프 런이 답 없이 끝났다 — 열림 + 도는 런 없음
    for (const r of await app.db
      .select({ id: runsTable.id })
      .from(runsTable)
      .where(eq(runsTable.conversationId, sub)))
      await updateRun(app.db, r.id, { status: "done", endedAt: new Date() });
    const want = { state: "needs_attention", agentIds: [a.id] };

    const listed = (
      await call(
        owner,
        "GET",
        `/api/v1/channels/${channel.id}/conversations?status=all&parentId=${conversationId}`,
      )
    ).json() as ConversationList;
    expect(listed.conversations[0]?.subsession).toMatchObject(want);

    const single = (await call(owner, "GET", `/api/v1/conversations/${sub}`)).json() as {
      conversation: Conversation;
    };
    expect(single.conversation.subsession).toMatchObject(want);

    const updated: Conversation[] = [];
    const off = app.bus.on("conversation.updated", (p) => updated.push(p.conversation));
    try {
      expect(
        (await call(owner, "PATCH", `/api/v1/conversations/${sub}`, { title: "새 제목" })).statusCode,
      ).toBe(200);
    } finally {
      off();
    }
    expect(updated.at(-1)?.subsession).toMatchObject(want);

    const tool = await app.control.call({ userId: app.ownerUserId, via: "pat" }, "list_conversations", {
      channelId: channel.id,
      parentId: conversationId,
    });
    expect(tool.ok ? (tool.data as ConversationList).conversations[0]?.subsession : tool.error).toMatchObject(
      want,
    );
  });
});
