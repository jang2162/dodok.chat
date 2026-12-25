import type { SessionLayout, SessionLayoutView } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { channels, conversations, userSessionLayouts } from "../src/db/schema";
import { addMember } from "../src/modules/channels/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { newAgent, newChannel } from "./helpers/control";
import { createDmChannelForTest, seedConversation } from "./helpers/seed";
import { connectWire, recordEvents, waitFor, type WireClient } from "./helpers/wire";

// 세션 고정과 그룹(세션 그룹 스펙 G2·G6) — 사람·채널마다 배치 한 벌, 본인만 읽고 쓴다

const layoutOf = (pinned: string[], groups: string[][] = []): SessionLayout => ({
  pinned,
  groups: groups.map((items, i) => ({ id: uuid(), name: `그룹 ${i + 1}`, collapsed: false, items })),
});

describe("GET·PUT /api/v1/channels/:id/session-layout", () => {
  let app: App;
  let token: string;
  const mia = { id: "", token: "" };
  const sockets: WireClient[] = [];

  beforeAll(async () => {
    app = await bootTestApp();
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    token = (await login(app)).token;
    Object.assign(mia, await userWithRole(app, "mia-layout", "member"));
  });
  afterEach(() => {
    for (const s of sockets.splice(0)) s.close();
  });
  afterAll(async () => {
    await app.close();
  });

  const bearer = (t: string) => (t === "" ? {} : { authorization: `Bearer ${t}` });
  const get = (channelId: string, t = token) =>
    app.fastify.inject({
      method: "GET",
      url: `/api/v1/channels/${channelId}/session-layout`,
      headers: bearer(t),
    });
  const put = (channelId: string, payload: object, t = token) =>
    app.fastify.inject({
      method: "PUT",
      url: `/api/v1/channels/${channelId}/session-layout`,
      headers: bearer(t),
      payload,
    });
  const view = async (channelId: string, t = token): Promise<SessionLayoutView> =>
    (await get(channelId, t)).json();
  const seenIds = (v: SessionLayoutView) => v.conversations.map((c) => c.id).sort();
  const set = async (id: string, change: Partial<typeof conversations.$inferInsert>) =>
    app.db.update(conversations).set(change).where(eq(conversations.id, id));
  const rowsOf = async (channelId: string) =>
    app.db.select().from(userSessionLayouts).where(eq(userSessionLayouts.channelId, channelId));

  it("처음 GET 은 빈 배치, PUT 뒤 GET 은 같은 배치와 그 세션들", async () => {
    const ch = (await newChannel(app)).id;
    const [a, b, c] = [
      await seedConversation(app.db, ch, { title: "가" }),
      await seedConversation(app.db, ch),
      await seedConversation(app.db, ch),
    ];
    await seedConversation(app.db, ch, { title: "배치에 없는 것" });
    const first = await get(ch);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ layout: { pinned: [], groups: [] }, conversations: [] });
    // 고정과 그룹에 함께 든 세션(a)은 conversations 에 한 번
    const layout = layoutOf([a], [[b, a], [c]]);
    const res = await put(ch, layout);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual(layout);
    const after = await view(ch);
    expect(after.layout).toEqual(layout);
    expect(seenIds(after)).toEqual([a, b, c].sort());
    expect(after.conversations.find((x) => x.id === a)).toMatchObject({ title: "가", channelId: ch });
  });

  it("PUT 은 없는 id·다른 채널의 세션·서브세션·목록에서 지운 세션을 말없이 걷는다", async () => {
    const ch = (await newChannel(app)).id;
    const keep = await seedConversation(app.db, ch);
    const sub = await seedConversation(app.db, ch);
    await set(sub, { parentConversationId: keep, depth: 1 });
    const hidden = await seedConversation(app.db, ch);
    await set(hidden, { closedAt: new Date(), hiddenAt: new Date() });
    const elsewhere = await seedConversation(app.db, (await newChannel(app)).id);
    const bad = [uuid(), elsewhere, sub, hidden];
    for (const layout of [layoutOf([...bad, keep]), layoutOf([], [[...bad, keep]])]) {
      const res = await put(ch, layout);
      expect(res.statusCode, res.body).toBe(200);
      const clean = {
        pinned: layout.pinned.filter((id) => id === keep),
        groups: layout.groups.map((g) => ({ ...g, items: [keep] })),
      };
      expect(res.json()).toEqual(clean);
      const after = await view(ch);
      expect(after.layout).toEqual(clean);
      expect(seenIds(after)).toEqual([keep]);
    }
  });

  it("닫힌 세션 id 는 남고 conversations 에 closedAt 과 함께 온다(G6)", async () => {
    const ch = (await newChannel(app)).id;
    const closed = await seedConversation(app.db, ch);
    await set(closed, { closedAt: new Date("2026-12-01T00:00:00.000Z") });
    const layout = layoutOf([], [[closed]]);
    expect((await put(ch, layout)).json()).toEqual(layout);
    const after = await view(ch);
    expect(after.layout).toEqual(layout);
    expect(after.conversations[0]).toMatchObject({ id: closed, closedAt: "2026-12-01T00:00:00.000Z" });
  });

  it("저장한 뒤 목록에서 지운 세션은 GET 의 배치와 conversations 양쪽에 없다 — 앞뒤 순서는 그대로", async () => {
    const ch = (await newChannel(app)).id;
    const [a, gone, b] = [
      await seedConversation(app.db, ch),
      await seedConversation(app.db, ch),
      await seedConversation(app.db, ch),
    ];
    await put(ch, layoutOf([a, gone, b], [[gone, a]]));
    await set(gone, { closedAt: new Date(), hiddenAt: new Date() });
    const after = await view(ch);
    expect(after.layout.pinned).toEqual([a, b]);
    expect(after.layout.groups[0]?.items).toEqual([a]);
    expect(seenIds(after)).toEqual([a, b].sort());
  });

  it("채널마다·사람마다 따로다", async () => {
    const one = (await newChannel(app, { members: [mia.id] })).id;
    const two = (await newChannel(app)).id;
    const [a, b] = [await seedConversation(app.db, one), await seedConversation(app.db, two)];
    const mine = layoutOf([a]);
    await put(one, mine);
    expect((await view(two)).layout).toEqual({ pinned: [], groups: [] });
    expect(await view(one, mia.token)).toEqual({ layout: { pinned: [], groups: [] }, conversations: [] });
    const hers = layoutOf([], [[a]]);
    const other = layoutOf([b]);
    expect((await put(one, hers, mia.token)).statusCode).toBe(200);
    expect((await put(two, other)).statusCode).toBe(200);
    expect((await view(one)).layout).toEqual(mine);
    expect((await view(one, mia.token)).layout).toEqual(hers);
    expect((await view(two)).layout).toEqual(other);
  });

  it("남의 에이전트 DM 은 GET·PUT 모두 404 이고 행이 생기지 않는다 — 주인은 쓴다", async () => {
    const agent = await newAgent(app);
    const dm = (
      await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId: agent.id,
      })
    ).id;
    const session = await seedConversation(app.db, dm, { createdBy: mia.id });
    expect((await get(dm)).statusCode).toBe(404);
    expect((await put(dm, layoutOf([session]))).statusCode).toBe(404);
    expect(await rowsOf(dm)).toHaveLength(0);
    expect((await get(uuid())).statusCode).toBe(404);
    expect((await put(dm, layoutOf([session]), mia.token)).statusCode).toBe(200);
    expect((await rowsOf(dm)).map((r) => r.userId)).toEqual([mia.id]);
  });

  it("보관한 채널에서도 자기 배치는 읽고 바꾼다", async () => {
    const ch = (await newChannel(app)).id;
    const a = await seedConversation(app.db, ch);
    await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, ch));
    expect((await put(ch, layoutOf([a]))).statusCode).toBe(200);
    const res = await get(ch);
    expect(res.statusCode).toBe(200);
    expect(res.json().layout.pinned).toEqual([a]);
  });

  it("PUT 뒤 본인의 두 소켓이 걷은 배치를 me.sessionLayout 으로 받고, 다른 사람은 받지 않는다", async () => {
    const ch = (await newChannel(app, { members: [mia.id] })).id;
    const a = await seedConversation(app.db, ch);
    const [one, two, theirs] = [
      await connectWire(app, token),
      await connectWire(app, token),
      await connectWire(app, mia.token),
    ];
    sockets.push(one, two, theirs);
    const theirsSeen = recordEvents(theirs, ["me.sessionLayout"]);
    const arrived = Promise.all([waitFor(one, "me.sessionLayout"), waitFor(two, "me.sessionLayout")]);
    await put(ch, layoutOf([uuid(), a]));
    const expected = { channelId: ch, layout: { pinned: [a], groups: [] } };
    expect(await arrived).toEqual([expected, expected]);
    // 그 사람이 다른 배치를 저장해 그것이 올 때까지 기다린다 — 앞의 것이 갔다면 그보다 먼저 와 있다
    const hers = { channelId: ch, layout: layoutOf([]) };
    const arrivedHers = waitFor(theirs, "me.sessionLayout", (p) => p.layout.pinned.length === 0);
    await put(ch, hers.layout, mia.token);
    await arrivedHers;
    expect(theirsSeen).toEqual([{ event: "me.sessionLayout", payload: hers }]);
  });

  it("서브세션이 있는 세션에는 subsessionCount 가 있다", async () => {
    const channel = await newChannel(app);
    const agent = await newAgent(app);
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const a = await seedConversation(app.db, channel.id);
    await set(await seedConversation(app.db, channel.id), { parentConversationId: a, depth: 1 });
    await put(channel.id, layoutOf([a]));
    expect((await view(channel.id)).conversations[0]).toMatchObject({ id: a, subsessionCount: 1 });
  });

  it("상한·겹침 위반은 400 VALIDATION, 로그인 없으면 401", async () => {
    const ch = (await newChannel(app)).id;
    const a = await seedConversation(app.db, ch);
    for (const bad of [
      layoutOf(
        [],
        Array.from({ length: 51 }, () => []),
      ),
      layoutOf([a, a]),
      layoutOf([], [[a], [a]]),
    ]) {
      const res = await put(ch, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("VALIDATION");
    }
    expect((await get(ch, "")).statusCode).toBe(401);
    expect((await put(ch, layoutOf([a]), "")).statusCode).toBe(401);
  });
});
