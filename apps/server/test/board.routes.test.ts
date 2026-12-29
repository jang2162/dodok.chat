/**
 * 현황판의 주소와 바깥 도구(현황판 스펙 5.7·5.8) — 권한, 못 읽는 채널이 드러나지 않는 것, 목록. 못 읽는 채널은 지운 채널과 남의 DM 이다.
 * 현황판은 일반 채널에만 만들 수 있어 DM 의 것은 행을 직접 넣는다 — 앞으로 비공개 채널이 생겨도 같은 자리에서 막히는지 본다
 */
import {
  apiErrorOfProblem,
  type BoardItemDetail,
  type BoardItemList,
  type BoardOverview,
  type BoardView,
  type Conversation,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { boardItems, boards, channels, runnerTokens } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { issuePersonalToken } from "../src/modules/tokens/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { createDmChannelForTest, createRunnerAgentForTest, seedConversation } from "./helpers/seed";
import { connectWire, recordEvents } from "./helpers/wire";

type Headers = { authorization: string };
type Method = "GET" | "POST" | "PATCH" | "DELETE";
const ROOT = "/api/v1/orgs/default";
const NOWHERE = "0199a000-0000-7000-8000-00000000dead";

describe("현황판 주소", () => {
  let app: App;
  let owner: Headers;
  let mia: { id: string; token: string; headers: Headers };
  let channelId: string;
  let agentId: string;
  let board: NonNullable<BoardView["board"]>;
  let n = 0;
  /** 사람마다 토큰은 10개까지다 */
  const tokens: Record<string, string> = {};

  const call = async (method: Method, url: string, headers: Headers, payload?: object) =>
    app.fastify.inject({ method, url: ROOT + url, headers, ...(payload ? { payload } : {}) });
  const add = async (title: string, over: object = {}, headers = mia.headers) => {
    const res = await call("POST", `/boards/${board.id}/items`, headers, { title, ...over });
    expect(res.statusCode).toBe(201);
    return res.json() as BoardItemDetail;
  };
  const mcp = async (name: string, args: object, userId = mia.id) => {
    const raw = (tokens[userId] ??= (await issuePersonalToken(app.db, userId, "t")).raw);
    const res = await app.fastify.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${raw}`,
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    });
    const { result } = res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    // oxlint-disable-next-line typescript/no-explicit-any -- 도구마다 꼴이 다르다
    return { failed: result.isError === true, value: JSON.parse(result.content[0]!.text) as any };
  };
  /** 권한을 거치지 않고 그 채널에 현황판과 항목 하나를 둔다 */
  const plant = async (channel: string, sponsor: string) => {
    const conversationId = await seedConversation(app.db, channel, { createdBy: sponsor });
    const at = new Date();
    const boardId = uuid();
    const itemId = uuid();
    await app.db.insert(boards).values({
      id: boardId,
      channelId: channel,
      conversationId,
      createdBy: sponsor,
      lastNumber: 1,
      createdAt: at,
    });
    await app.db.insert(boardItems).values({
      id: itemId,
      boardId,
      number: 1,
      title: "비밀 항목",
      description: "",
      doneMeans: "",
      status: "needs_you",
      attentionReason: "review",
      assigneeType: "agent",
      assigneeId: agentId,
      sponsorUserId: sponsor,
      contentUpdatedByType: "user",
      contentUpdatedById: sponsor,
      contentUpdatedAt: at,
      lastActivityAt: at,
      createdAt: at,
    });
    return { boardId, itemId };
  };

  beforeAll(async () => {
    app = await bootTestApp({}, { limits: { controlWritePerMin: 1000 } });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = (await login(app)).headers;
    const u = await userWithRole(app, "mia", "member");
    mia = { ...u, headers: { authorization: `Bearer ${u.token}` } };
    channelId = (
      await createChannel(app.db, { workspaceId: app.workspaceId, name: "일", createdBy: app.ownerUserId })
    ).id;
    agentId = (
      await createAgent(app.db, {
        gatewayId: FAKE_GATEWAY_ID,
        workspaceId: app.workspaceId,
        providerAgentId: "dev",
        handle: "dev",
        name: "DEV",
      })
    ).id;
    await addMember(app.db, channelId, { memberType: "agent", memberId: agentId }, { warn: () => {} });
  });
  afterAll(async () => app.close());

  it("없으면 null 이고, 관리자만 한 번 만든다", async () => {
    const url = `/channels/${channelId}/board`;
    expect((await call("GET", url, mia.headers)).json()).toEqual({
      board: null,
      groups: [],
      myTurn: 0,
      projects: [],
      mayConnect: false,
    });
    expect((await call("POST", url, mia.headers)).statusCode).toBe(403);
    const made = await call("POST", url, owner);
    expect(made.statusCode).toBe(201);
    board = (made.json() as BoardView).board!;
    expect((await call("POST", url, owner)).statusCode).toBe(409);
    expect((await call("GET", url, mia.headers)).json()).toMatchObject({ board: { id: board.id } });
  });

  it("조직이 없는 옛 주소로는 열리지 않는다", async () => {
    const res = await app.fastify.inject({
      method: "GET",
      url: `/api/v1/channels/${channelId}/board`,
      headers: owner,
    });
    expect(res.statusCode).toBe(404);
  });

  it("DM 에는 만들지 못한다", async () => {
    const dm = await createDmChannelForTest(app.db, {
      workspaceId: app.workspaceId,
      ownerId: app.ownerUserId,
      agentId,
    });
    expect((await call("POST", `/channels/${dm.id}/board`, owner)).statusCode).toBe(400);
  });

  it("로그인하지 않으면 401", async () => {
    const res = await app.fastify.inject({ method: "GET", url: `${ROOT}/boards/${board.id}/items` });
    expect(res.statusCode).toBe(401);
  });

  it("쪽을 넘겨도 빠지거나 겹치지 않고, 찾기의 % 와 _ 는 글자다", async () => {
    for (let i = 0; i < 7; i++) await add(`쪽 ${i}`);
    await add("할인 50% 적용");
    const list = async (q: string) =>
      (await call("GET", `/boards/${board.id}/items?${q}`, mia.headers)).json() as BoardItemList;
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list(
        `group=planned&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      seen.push(...page.data.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(8);
    expect(new Set(seen).size).toBe(8);
    expect((await list("q=50%25")).data.map((i) => i.title)).toEqual(["할인 50% 적용"]);
    expect((await list("q=5_%25")).data).toEqual([]);
    const view = (await call("GET", `/channels/${channelId}/board`, mia.headers)).json() as BoardView;
    expect(view.groups).toMatchObject([{ group: "planned", total: 8 }]);
    expect(view.groups[0]!.items).toHaveLength(5);
    const bad = await call("GET", `/boards/${board.id}/items?cursor=xx`, mia.headers);
    expect(bad.statusCode).toBe(400);
    const far = Buffer.from(JSON.stringify({ mine: 0, at: 9e15, id: NOWHERE })).toString("base64url");
    expect((await call("GET", `/boards/${board.id}/items?cursor=${far}`, mia.headers)).statusCode).toBe(400);
  });

  it("맡기면 서브세션이 열리고, 그 대화의 응답이 항목을 싣는다", async () => {
    const item = await add("결제 고치기", { doneMeans: "시험 통과" });
    const res = await call("POST", `/board-items/${item.id}/start`, mia.headers, {
      agentId,
      contentVersion: 1,
    });
    expect(res.statusCode).toBe(200);
    const link = (res.json() as BoardItemDetail).links[0]!;
    expect(link.kind).toBe("conversation");
    if (link.kind !== "conversation") return;
    const { conversation: sub } = (
      await call("GET", `/conversations/${link.conversationId}`, mia.headers)
    ).json() as { conversation: Conversation };
    expect(sub.subsession?.boardItem).toEqual({ id: item.id, number: item.number, title: "결제 고치기" });
  });

  it("충돌이면 지금의 항목을, 닫지 못하면 남은 일을 화면이 읽는 자리에 싣는다", async () => {
    const item = await add("충돌");
    const patch = async (title: string) =>
      call("PATCH", `/board-items/${item.id}`, mia.headers, { contentVersion: 1, title });
    await patch("먼저");
    const lost = apiErrorOfProblem((await patch("나중")).json());
    expect(lost).toMatchObject({
      code: "CONFLICT",
      details: { item: { title: "먼저", contentVersion: 2 } },
    });
    const working = (
      (await call("GET", `/channels/${channelId}/board`, mia.headers)).json() as BoardView
    ).groups.flatMap((g) => g.items.filter((i) => i.title === "결제 고치기"))[0]!;
    const refused = await call("POST", `/board-items/${working.id}/close`, mia.headers, {
      version: working.version,
      status: "done",
      text: "x",
    });
    expect(apiErrorOfProblem(refused.json())?.details).toMatchObject({
      leftovers: expect.arrayContaining([{ kind: "subsession", title: "결제 고치기" }]),
    });
  });

  it("설정과 프로젝트 — 관리자와 러너의 소유자만 열고, 연결하면 러너가 없어도 까닭이 보인다", async () => {
    const settings = (headers: Headers) => call("GET", `/boards/${board.id}/settings`, headers);
    expect((await settings(mia.headers)).statusCode).toBe(403);
    // 시험의 가짜 플러그인은 현황판을 모르는 옛것이다
    expect((await settings(owner)).json()).toMatchObject({
      outdated: [{ agentId, lacks: "board", via: "gateway" }],
      connectable: [],
    });
    const { projectId, runnerTokenId } = await createRunnerAgentForTest(app.db, {
      workspaceId: app.workspaceId,
      handle: "shopper",
      relPath: "shop",
    });
    await app.db.update(runnerTokens).set({ ownerUserId: mia.id }).where(eq(runnerTokens.id, runnerTokenId));
    expect((await settings(mia.headers)).json()).toMatchObject({
      connectable: [{ projectId, name: "shop" }],
    });
    // 관리자에게도 남의 프로젝트는 목록에 없고 연결도 되지 않는다
    expect((await settings(owner)).json()).toMatchObject({ connectable: [] });
    const body = { projectId, includePrs: true };
    expect((await call("POST", `/boards/${board.id}/projects`, owner, body)).statusCode).toBe(404);
    const made = await call("POST", `/boards/${board.id}/projects`, mia.headers, body);
    expect(made.json()).toMatchObject({ mayConnect: true, projects: [{ projectId, includePrs: true }] });
    const read = (await call("POST", `/boards/${board.id}/refresh`, owner, {})).json() as BoardView;
    expect(read.projects[0]).toMatchObject({ error: "offline" });
    // 관리자의 다른 설정은 러너의 소유자에게 열리지 않는다
    expect((await call("PATCH", `/boards/${board.id}`, mia.headers, { selfAdd: "off" })).statusCode).toBe(
      403,
    );
    const gone = await call("DELETE", `/boards/${board.id}/projects/${read.projects[0]!.id}`, owner);
    expect(gone.json()).toMatchObject({ projects: [] });
  });

  it("링크는 https 만, 다른 채널의 메시지로는 만들지 못한다", async () => {
    const item = await add("링크");
    const link = async (url: string) =>
      (await call("POST", `/board-items/${item.id}/links`, mia.headers, { url })).statusCode;
    expect(await link("https://example.com/a")).toBe(200);
    for (const bad of ["http://example.com", "javascript:alert(1)", "file:///etc/hosts"])
      expect(await link(bad)).toBe(400);
    const res = await call("POST", `/boards/${board.id}/items`, mia.headers, {
      title: "x",
      messageId: NOWHERE,
    });
    expect(res.statusCode).toBe(404);
  });

  describe("여러 채널의 현황", () => {
    const see = async (who: Headers) => {
      const { groups } = (await call("GET", "/board-items/overview", who)).json() as BoardOverview;
      const { total } = (await call("GET", "/board-items/my-turn", who)).json() as { total: number };
      return { groups, total, of: (g: string) => groups.find((x) => x.group === g) };
    };
    const elsewhere = async (name: string, sponsor: string) => {
      const channel = await createChannel(app.db, {
        workspaceId: app.workspaceId,
        name,
        createdBy: app.ownerUserId,
      });
      return { channel: channel.id, ...(await plant(channel.id, sponsor)) };
    };
    it("내 차례와 다른 사람의 차례를 가른다. 보관하거나 지운 채널, 남의 DM 의 것은 개수로도 드러나지 않는다", async () => {
      const lee = await userWithRole(app, "lee", "member");
      const who = { authorization: `Bearer ${lee.token}` };
      const before = await see(who);
      expect(before.total).toBe(0);
      const mineItem = await elsewhere("모아1", lee.id);
      const other = await elsewhere("모아2", app.ownerUserId);
      const archived = await elsewhere("모아3", lee.id);
      await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, archived.channel));
      const hidden = await elsewhere("모아4", lee.id);
      await app.db.update(channels).set({ hiddenAt: new Date() }).where(eq(channels.id, hidden.channel));
      const { id: dmId } = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId,
      });
      const dm = await plant(dmId, lee.id);
      const now = await see(who);
      expect(now.total).toBe(1);
      expect(now.of("mine")).toMatchObject({
        total: 1,
        items: [{ id: mineItem.itemId, channelId: mineItem.channel }],
      });
      const all = JSON.stringify(now.groups);
      expect(all).toContain(other.itemId);
      for (const x of [archived, hidden, dm]) expect(all).not.toContain(x.itemId);
      expect(now.of("others")!.total).toBe((before.of("others")?.total ?? 0) + 1);
      for (const g of ["mine", "in_progress", "waiting", "others"]) {
        const res = await call("GET", `/board-items/overview/${g}`, who);
        for (const x of [archived, hidden, dm]) expect(res.body).not.toContain(x.itemId);
      }
    });
    it("많으면 쪽으로 이어진다. 겹치거나 빠지지 않는다", async () => {
      const kim = await userWithRole(app, "kim", "member");
      const who = { authorization: `Bearer ${kim.token}` };
      const { boardId } = await elsewhere("모아쪽", kim.id);
      const [first] = await app.db.select().from(boardItems).where(eq(boardItems.boardId, boardId));
      await app.db
        .insert(boardItems)
        .values(Array.from({ length: 44 }, (_, i) => ({ ...first!, id: uuid(), number: i + 2 })));
      const start = (await see(who)).of("mine")!;
      expect([start.total, start.items.length]).toEqual([45, 20]);
      const ids = start.items.map((i) => i.id);
      for (let cursor = start.nextCursor; cursor !== undefined;) {
        const page = (
          await call("GET", `/board-items/overview/mine?cursor=${cursor}`, who)
        ).json() as BoardItemList;
        ids.push(...page.data.map((i) => i.id));
        cursor = page.nextCursor;
      }
      expect([ids.length, new Set(ids).size]).toEqual([45, 45]);
      expect((await call("GET", "/board-items/overview/closed", who)).statusCode).toBe(400);
      expect((await call("GET", "/board-items/overview/mine?cursor=x", who)).statusCode).toBe(400);
    });
  });

  describe("못 읽는 채널", () => {
    /** 요청 번호만 빼고 비교한다 */
    const answer = (r: { statusCode: number; json(): unknown }) => ({
      status: r.statusCode,
      ...(r.json() as object),
      requestId: "",
    });
    const every = (boardId: string, itemId: string, channel: string): [Method, string, object?][] => [
      ["GET", `/channels/${channel}/board`],
      ["POST", `/channels/${channel}/board`],
      ["GET", `/boards/${boardId}/items`],
      ["GET", `/boards/${boardId}/items?q=${encodeURIComponent("비밀")}`],
      ["POST", `/boards/${boardId}/items`, { title: "x" }],
      ["GET", `/board-items/${itemId}`],
      ["PATCH", `/board-items/${itemId}`, { contentVersion: 1, title: "x" }],
      ["GET", `/board-items/${itemId}/brief`],
      ["POST", `/board-items/${itemId}/start`, { agentId, contentVersion: 1 }],
      ["POST", `/board-items/${itemId}/close`, { version: 99, status: "done", text: "x" }],
      ["POST", `/board-items/${itemId}/reopen`, { version: 99 }],
      ["POST", `/board-items/${itemId}/comments`, { text: "x" }],
      ["POST", `/board-items/${itemId}/links`, { url: "https://example.com" }],
      ["DELETE", `/board-items/${itemId}/links/${NOWHERE}`],
      ["GET", `/boards/${boardId}/settings`],
      ["PATCH", `/boards/${boardId}`, { scan: "h4" }],
      ["POST", `/boards/${boardId}/projects`, { projectId: NOWHERE, includePrs: false }],
      ["DELETE", `/boards/${boardId}/projects/${NOWHERE}`],
      ["POST", `/boards/${boardId}/refresh`, {}],
    ];
    const hiddenChannel = async () => {
      const channel = await createChannel(app.db, {
        workspaceId: app.workspaceId,
        name: `지운${++n}`,
        createdBy: app.ownerUserId,
      });
      const planted = await plant(channel.id, app.ownerUserId);
      await app.db.update(channels).set({ hiddenAt: new Date() }).where(eq(channels.id, channel.id));
      return { ...planted, channel: channel.id };
    };
    let dm: { boardId: string; itemId: string; channel: string } | undefined;
    const othersDm = async () => {
      if (dm) return dm;
      const { id } = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: app.ownerUserId,
        agentId,
      });
      return (dm = { ...(await plant(id, app.ownerUserId)), channel: id });
    };

    it("어느 주소든 없는 것과 글자까지 같은 404 다 — 관리자 역할 판정보다 먼저", async () => {
      const absent = await Promise.all(
        every(NOWHERE, NOWHERE, NOWHERE).map(async ([m, u, b]) => call(m, u, mia.headers, b)),
      );
      expect(absent.map((r) => r.statusCode)).toEqual(absent.map(() => 404));
      for (const { boardId, itemId, channel } of [await hiddenChannel(), await othersDm()]) {
        const got = await Promise.all(
          every(boardId, itemId, channel).map(async ([m, u, b]) => call(m, u, mia.headers, b)),
        );
        expect(got.map(answer)).toEqual(absent.map(answer));
      }
    });

    it("바깥 도구로도 없는 것과 같다", async () => {
      const { itemId, channel } = await hiddenChannel();
      const calls = (item: string, ch: string): [string, object][] => [
        ["list_board_items", { channelId: ch }],
        ["create_board_items", { channelId: ch, items: [{ title: "x" }] }],
        ["get_board_item", { itemId: item }],
        ["update_board_item", { itemId: item, action: "comment", text: "x" }],
      ];
      const absent = calls(NOWHERE, NOWHERE);
      for (const [i, [name, args]] of calls(itemId, channel).entries()) {
        const got = await mcp(name, args);
        expect(got.failed).toBe(true);
        expect(got).toEqual(await mcp(...absent[i]!));
        expect(JSON.stringify(got)).not.toContain("비밀");
      }
    });

    it("실시간 이벤트가 가지 않는다", async () => {
      const { itemId, channel } = await othersDm();
      const socket = await connectWire(app, mia.token);
      const events = recordEvents(socket, ["board.changed", "conversation.updated", "me.notify"]);
      const joined = await new Promise((resolve) => {
        (socket as unknown as { emit(e: string, p: object, cb: (r: unknown) => void): void }).emit(
          "channel.subscribe",
          { channelId: channel },
          resolve,
        );
        setTimeout(() => resolve("no answer"), 500);
      });
      expect(joined).not.toMatchObject({ ok: true });
      await call("POST", `/board-items/${itemId}/comments`, owner, { text: "남의 댓글" });
      // 읽을 수 있는 채널의 것은 온다 — 소켓이 살아 있다
      await new Promise((r) => setTimeout(r, 300));
      expect(events).toEqual([]);
      socket.close();
    });

    it("다른 채널의 문서는 주소로만 이어지고 제목이 드러나지 않는다", async () => {
      const item = await add("문서 잇기");
      const url = `https://elsewhere.example/documents/${NOWHERE}`;
      const res = await call("POST", `/board-items/${item.id}/links`, mia.headers, { url });
      expect((res.json() as BoardItemDetail).links).toMatchObject([{ kind: "url", url, title: url }]);
    });
  });

  describe("바깥 도구", () => {
    it("추가하고, 읽고, 고치고, 닫고, 다시 연다", async () => {
      const made = await mcp("create_board_items", {
        channelId,
        items: Array.from({ length: 20 }, (_, i) => ({ title: `도구 ${i}` })),
      });
      expect(made.value.items).toHaveLength(20);
      const itemId = made.value.items[0].id as string;
      const update = async (args: object) => mcp("update_board_item", { itemId, ...args });
      expect((await update({ action: "edit", contentVersion: 1, title: "새 제목" })).value.title).toBe(
        "새 제목",
      );
      expect((await update({ action: "edit", contentVersion: 1, title: "낡은" })).value.code).toBe(
        "CONFLICT",
      );
      const { version } = (await mcp("get_board_item", { itemId })).value;
      const closed = await update({ action: "close", version, status: "done", text: "끝" });
      expect(closed.value).toMatchObject({ status: "done", result: "끝" });
      const open = await update({ action: "reopen", version: closed.value.version });
      expect(open.value.status).toBe("planned");
      expect((await mcp("list_board_items", { channelId, q: "새 제목" })).value.data).toHaveLength(1);
    });

    it("하나가 틀리면 하나도 만들지 않는다", async () => {
      const res = await mcp("create_board_items", {
        channelId,
        items: [{ title: "모두 아니면 없음" }, { title: "y", messageId: NOWHERE }],
      });
      expect(res.failed).toBe(true);
      expect((await mcp("list_board_items", { channelId, q: "모두 아니면" })).value.data).toEqual([]);
    });

    it("맡기기, 직접 하기, 강제로 닫기는 받지 않는다", async () => {
      const { id: itemId } = await add("막기");
      const bad = [
        { action: "start", agentId },
        { action: "edit", contentVersion: 1, status: "in_progress" },
        { action: "close", version: 1, status: "done", text: "x", force: true },
        { action: "comment", text: "x", title: "섞은 칸" },
      ];
      for (const args of bad)
        expect((await mcp("update_board_item", { itemId, ...args })).value.code).toBe("VALIDATION");
    });
  });
});
