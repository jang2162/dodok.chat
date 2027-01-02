/**
 * 폼으로 보낸 값이 어디까지 가는가(A2UI 스펙 5부 「보낸 값이 가는 길」). 실제 앱에서 보내고, 그 대화를 읽는 화면과 그 에이전트 말고는
 * 어디에도 없는지 본다. 가야 할 곳에 간 것을 먼저 봐서, 아무 데도 가지 않은 것을 통과로 읽지 않는다
 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type Agent, type Message, messageLinkPath, type ServerToClientEvents } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { componentInteractions } from "../src/db/schema";
import { createLogger } from "../src/logger";
import { addMember, createChannel } from "../src/modules/channels/service";
import { createAgentMessage } from "../src/modules/messages/service";
import { LIMITS } from "../src/modules/ops/limits";
import { newSurface, updateSurface } from "../src/modules/surfaces/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { expectOk, newAgent, pat } from "./helpers/control";
import { signedIn, makePrivate, type User } from "./helpers/private";
import { seedConversation } from "./helpers/seed";
import { connectWire, recordEvents, type WireClient } from "./helpers/wire";

const SENT = "표시가나다라";
const REFUSED = "거절마바사아";
/** 에이전트가 칸에 값을 넣은 때 — 카드와 함께만 간다 */
const FILLED_AT = "2031-02-03T04:05:06.000Z";
const EVENTS = [
  "message.updated",
  "run.state",
  "run.event",
  "me.notify",
  "channel.activity",
  "channel.work",
  "board.changed",
  "conversation.updated",
] as const satisfies (keyof ServerToClientEvents)[];

describe("폼으로 보낸 값이 가는 길 — 비공개 채널", () => {
  let app: App;
  const adapter = new FakeAdapter();
  const logs: string[] = [];
  let owner: User;
  let mia: User;
  let jun: User;
  let channelId = "";
  let conversationId = "";
  let asker: Agent;
  let card: Message;
  let interactionId = "";
  const sockets: WireClient[] = [];
  const events: Record<string, { event: string; payload: unknown }[]> = {};
  const get = async (as: User, path: string) =>
    (
      await app.fastify.inject({
        method: "GET",
        url: `/api/v1/orgs/default${path}`,
        headers: signedIn(as),
      })
    ).body;
  const form = () =>
    newSurface({
      format: "express",
      code: `root = Column([memo, send])
memo = TextField("메모", $/memo, checks=[?length(_, 20)])
send = Button(Text("보내기"), action=Event("go", {memo: $/memo}))`,
    } as never);
  const press = (memo: string, at = card) =>
    sockets[1]!.emitWithAck("surface.action", {
      messageId: at.id,
      surfaceId: at.surface!.message.createSurface.surfaceId,
      sourceComponentId: "send",
      componentsRevision: 1,
      inputs: { memo },
      seenContext: { memo },
      seenTexts: ["보내기"],
    });
  /** mia 가 그 에이전트를 부르고, 에이전트가 받은 것을 준다. 실행이 도는 에이전트는 줄을 서므로 부를 때마다 다른 에이전트를 쓴다 */
  const call = async (handle: string, bodyMd: string, at = conversationId) => {
    const before = adapter.calls.send.length;
    const sent = await sockets[1]!.emitWithAck("message.send", {
      channelId,
      conversationId: at,
      bodyMd: `@${handle} ${bodyMd}`,
      clientMsgId: uuid(),
    });
    expect(sent).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(adapter.calls.send.length).toBeGreaterThan(before));
    return JSON.stringify(adapter.calls.send.slice(before));
  };

  beforeAll(async () => {
    app = await bootTestApp(
      {},
      {
        adapters: [adapter],
        // 소켓 하나로 연달아 보낸다 — 빈도는 여기서 볼 것이 아니다
        limits: { wire: { ...LIMITS.wire, heavy: { perMin: 10_000, burst: 1_000 } } },
        logger: createLogger("trace", { write: (l: string) => void logs.push(l) }),
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = { id: app.ownerUserId, cookie: (await login(app)).cookie };
    mia = await userWithRole(app, "mia", "member");
    jun = await userWithRole(app, "jun", "admin");
    asker = await newAgent(app, "asker");
    const readers = [];
    for (const handle of ["other", "linked", "parent"]) readers.push(await newAgent(app, handle));
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: owner.id,
      name: "폼",
    });
    channelId = channel.id;
    await addMember(app.db, channelId, { memberType: "user", memberId: mia.id }, app.logger);
    for (const a of [asker, ...readers])
      await addMember(app.db, channelId, { memberType: "agent", memberId: a.id }, app.logger);
    conversationId = await seedConversation(app.db, channelId);
    await makePrivate(app, channelId);
    for (const [name, user] of Object.entries({ owner, mia, jun })) {
      const socket = await connectWire(app, user.cookie);
      sockets.push(socket);
      await socket.emitWithAck("channel.subscribe", { channelId });
      events[name] = recordEvents(socket, [...EVENTS]);
    }
    const { id } = await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId: asker.id,
      bodyMd: "채워 주세요",
      externalId: uuid(),
      surface: form(),
    });
    const { surfaceId } = (JSON.parse(await get(mia, `/messages/${id}`)) as { message: Message }).message
      .surface!.message.createSurface;
    await updateSurface(
      { db: app.db, bus: app.bus, now: () => new Date(FILLED_AT) },
      {
        surfaceId,
        outboundId: uuid(),
        agentId: asker.id,
        conversationId,
        messages: [{ version: "1.0", updateDataModel: { surfaceId, path: "/memo", value: "" } }],
      },
    );
    card = (JSON.parse(await get(mia, `/messages/${id}`)) as { message: Message }).message;

    // 먼저 거절된다 — 값이 로그나 이벤트에 남지 않는지 아래에서 함께 본다
    const refused = await press(`${REFUSED}${"가".repeat(20)}`);
    expect(refused).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(JSON.stringify(refused)).not.toContain(REFUSED);
    const sent = await press(SENT);
    if (!sent.ok) throw new Error(JSON.stringify(sent));
    ({ interactionId } = sent.data);
    await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(1));
  }, 60_000);
  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });

  it("그 에이전트와 그 대화를 읽는 사람에게는 간다", async () => {
    expect(JSON.stringify(adapter.calls.send[0])).toContain(SENT);
    for (const user of [owner, mia])
      expect(await get(user, `/conversations/${conversationId}/messages`)).toContain(SENT);
    await vi.waitFor(() => expect(JSON.stringify(events.owner)).toContain(SENT));
    expect(events.owner!.filter((e) => JSON.stringify(e).includes(SENT)).map((e) => e.event)).toEqual([
      "message.updated",
    ]);
  });

  it("읽지 못하는 사람에게는 이벤트로도 주소로도 가지 않는다 — 관리자여도", async () => {
    expect(JSON.stringify(events.jun)).not.toContain(SENT);
    expect(await get(jun, `/messages/${card.id}`)).not.toContain(SENT);
  });

  it("에이전트가 값을 넣은 때도 그 대화를 읽는 사람의 카드에만 있다. 누가 부탁했는지는 어디에도 없다", async () => {
    expect(card.surface?.filled).toEqual({ memo: { revision: 2, at: FILLED_AT } });
    await vi.waitFor(() => expect(JSON.stringify(events.owner)).toContain(FILLED_AT));
    const read = expectOk(await app.control.call(pat(mia.id), "read_messages", { conversationId }));
    const elsewhere = [
      events.jun,
      events.owner!.filter((e) => e.event !== "message.updated"),
      adapter.calls.send,
      read,
      await get(jun, `/messages/${card.id}`),
      await get(owner, "/channels"),
      await get(owner, "/ops/events"),
      logs,
    ];
    expect(JSON.stringify(elsewhere)).not.toContain(FILLED_AT);
  });

  it("다른 에이전트의 대화 블록, 다시 부른 같은 에이전트의 블록에 싣지 않는다", async () => {
    await sockets[1]!.emitWithAck("run.abort", { runId: adapter.calls.send[0]!.runId });
    for (const handle of ["other", "asker"]) {
      const inbound = await call(handle, "앞의 대화를 읽어 줘");
      expect(inbound).toContain("채워 주세요");
      expect(inbound).not.toContain(SENT);
    }
  });

  it("카드가 있는 글의 링크를 붙여도 본문만 싣는다", async () => {
    const link = messageLinkPath({ channelId, conversationId, messageId: card.id });
    const inbound = await call("linked", `이것 봐 ${app.url}${link}`);
    expect(inbound).toContain(card.id);
    expect(inbound).not.toContain(SENT);
  });

  it("검색과 에이전트의 읽는 도구에 나오지 않는다", async () => {
    const q = encodeURIComponent(SENT);
    expect(JSON.parse(await get(mia, `/search?q=${q}`))).toMatchObject({ hits: [] });
    expect(JSON.stringify(await app.control.call(pat(mia.id), "search_messages", { q: SENT }))).not.toContain(
      card.id,
    );
    const read = JSON.stringify(
      expectOk(await app.control.call(pat(mia.id), "read_messages", { conversationId })),
    );
    expect(read).toContain("채워 주세요");
    expect(read).not.toContain(SENT);
  });

  it("활동, 현황판, 알림, 목록, 운영에 없다", async () => {
    const runId = adapter.calls.send[0]!.runId;
    await app.fastify.inject({
      method: "POST",
      url: `/api/v1/orgs/default/channels/${channelId}/board`,
      headers: signedIn(owner),
    });
    for (const path of [
      `/runs/${runId}`,
      `/runs/${runId}/events`,
      `/channels/${channelId}/board`,
      `/channels/${channelId}`,
      "/boards",
      "/unread",
      "/ops/events",
      "/ops/runs?days=7",
      "/channels",
    ])
      expect(await get(owner, path), path).not.toContain(SENT);
    for (const user of ["owner", "mia"])
      expect(
        events[user]!.filter((e) => e.event !== "message.updated" && JSON.stringify(e).includes(SENT)),
      ).toEqual([]);
  });

  it("서브세션에서 보낸 값은 닫은 뒤 본 세션으로 가지 않는다 — 본 세션의 에이전트가 받는 결과에도", async () => {
    const post = async (path: string, payload: object) => {
      const res = await app.fastify.inject({
        method: "POST",
        url: `/api/v1/orgs/default${path}`,
        headers: signedIn(owner),
        payload,
      });
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.json() as { subsessions: { conversationId: string }[] };
    };
    const opened = await post(`/conversations/${conversationId}/subsessions`, {
      targets: [{ handle: "asker", brief: "물어봐 줘" }],
    });
    const sub = opened.subsessions[0]!.conversationId;
    const asked = await createAgentMessage(app.db, app.bus, {
      conversationId: sub,
      agentId: asker.id,
      bodyMd: "서브세션의 폼",
      externalId: uuid(),
      surface: form(),
    });
    const { message } = JSON.parse(await get(mia, `/messages/${asked.id}`)) as { message: Message };
    expect(await press(SENT, message)).toMatchObject({ ok: true });
    expect(await get(owner, `/conversations/${sub}/messages`)).toContain(SENT);
    await post(`/conversations/${sub}/close-subsession`, {});
    expect(await get(owner, `/conversations/${sub}`)).not.toContain(SENT);
    const parent = JSON.parse(await get(owner, `/conversations/${conversationId}/messages`)) as {
      messages: Message[];
    };
    expect(JSON.stringify(parent.messages.filter((m) => m.id !== card.id))).not.toContain(SENT);
    expect(await call("parent", "서브세션의 결과를 알려 줘")).not.toContain(SENT);
  });

  it("보낸 값도 거절한 값도 서버 로그에 없다", () => {
    // 가장 자세한 로그가 정말 모였는지부터
    expect(logs.length).toBeGreaterThan(10);
    expect(logs.filter((l) => l.includes(SENT) || l.includes(REFUSED))).toEqual([]);
    expect(JSON.stringify(events)).not.toContain(REFUSED);
  });

  it("삭제하면 열린 다른 화면에 비운 글이 가고 DB 에도 없다. 못 읽는 관리자에게는 404 다", async () => {
    const erase = (as: User) =>
      app.fastify.inject({
        method: "DELETE",
        url: `/api/v1/orgs/default/messages/${card.id}/interactions/${interactionId}`,
        headers: signedIn(as),
      });
    expect((await erase(jun)).statusCode).toBe(404);
    events.owner!.length = 0;
    expect((await erase(mia)).statusCode).toBe(200);
    await vi.waitFor(() => expect(events.owner!.map((e) => e.event)).toContain("message.updated"));
    expect(JSON.stringify(events.owner)).not.toContain(SENT);
    expect(await get(owner, `/conversations/${conversationId}/messages`)).not.toContain(SENT);
    const rows = await app.db
      .select()
      .from(componentInteractions)
      .where(eq(componentInteractions.id, interactionId));
    expect(JSON.stringify(rows)).not.toContain(SENT);
  });
});
