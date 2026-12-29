import type { SidebarLayout } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { channelMembers, channels, userSidebarLayouts } from "../src/db/schema";
import { getSidebarLayout, saveSidebarLayout } from "../src/modules/sidebar/store";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { connectWire, recordEvents, waitFor, type WireClient } from "./helpers/wire";
import { newChannel } from "./helpers/control";
import { newTestDb } from "./helpers/db";
import { createDirectChannelForTest, seedWorkspace } from "./helpers/seed";

// 사이드바 개인 섹션(사이드바 섹션 스펙 B4·B7) — 사람마다 배치 한 벌, 본인만 읽고 쓴다

const layoutOf = (items: string[][]): SidebarLayout => ({
  sections: items.map((ids, i) => ({ id: uuid(), name: `섹션 ${i + 1}`, collapsed: false, items: ids })),
});

describe("store — getSidebarLayout·saveSidebarLayout", () => {
  it("행이 없으면 빈 배치, 저장하면 그대로 읽는다 — DB 에 없는 채널 id 만 걷는다", async () => {
    const db = await newTestDb();
    const { workspaceId, userId } = await seedWorkspace(db);
    expect(await getSidebarLayout(db, userId)).toEqual({ sections: [] });
    const real = (await createDirectChannelForTest(db, { workspaceId, createdBy: userId, userIds: [] })).id;
    const gone = uuid();
    const saved = await saveSidebarLayout(db, userId, layoutOf([[gone, real]]));
    expect(saved.sections[0]?.items).toEqual([real]);
    expect(await getSidebarLayout(db, userId)).toEqual(saved);
  });
});

describe("GET·PUT /api/v1/me/sidebar", () => {
  let app: App;
  let headers: { authorization: string };
  let token: string;
  const sockets: WireClient[] = [];

  beforeAll(async () => {
    app = await bootTestApp();
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    ({ headers, token } = await login(app));
  });
  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });
  beforeEach(async () => {
    await put({ sections: [] });
  });

  const get = (h = headers) => app.fastify.inject({ method: "GET", url: "/api/v1/me/sidebar", headers: h });
  const put = (payload: object, h = headers) =>
    app.fastify.inject({ method: "PUT", url: "/api/v1/me/sidebar", headers: h, payload });

  const storedOf = async (userId: string) =>
    (await app.db.select().from(userSidebarLayouts).where(eq(userSidebarLayouts.userId, userId)))[0]
      ?.layoutJson;

  it("처음 GET 은 빈 배치, PUT 뒤 GET 은 같은 값", async () => {
    expect((await get()).json()).toEqual({ sections: [] });
    const a = (await newChannel(app)).id;
    const b = (await newChannel(app)).id;
    const layout = layoutOf([[a], [b]]);
    const res = await put(layout);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(layout);
    expect((await get()).json()).toEqual(layout);
  });

  it("PUT 은 그 사람의 user 룸에만 me.sidebar 하나 — 본인의 다른 탭은 받고, 다른 사람은 받지 않는다", async () => {
    const other = await userWithRole(app, "noa-sidebar", "member");
    const mine = await connectWire(app, token);
    const theirs = await connectWire(app, other.token);
    sockets.push(mine, theirs);
    const mineSeen = recordEvents(mine, ["me.sidebar"]);
    const theirsSeen = recordEvents(theirs, ["me.sidebar"]);
    const seen: Array<{ userId: string; layout: SidebarLayout }> = [];
    const off = app.bus.on("me.sidebar", (p) => seen.push(p));
    try {
      const layout = layoutOf([[(await newChannel(app)).id]]);
      const arrived = waitFor(mine, "me.sidebar");
      await put(layout);
      expect(await arrived).toEqual({ layout });
      expect(seen).toEqual([{ userId: app.ownerUserId, layout }]);
      // 다른 사람의 소켓 — 같은 서버를 한 번 더 돌고 본다
      await put(layout, { authorization: `Bearer ${other.token}` });
      await waitFor(theirs, "me.sidebar");
      expect(mineSeen).toHaveLength(1);
      expect(theirsSeen).toHaveLength(1);
    } finally {
      off();
    }
  });

  it("다른 사람의 배치와 섞이지 않는다 — 각자 자기 것만 읽는다", async () => {
    const mia = await userWithRole(app, "mia-sidebar", "member");
    const miaHeaders = { authorization: `Bearer ${mia.token}` };
    const mine = layoutOf([[(await newChannel(app)).id]]);
    await put(mine);
    expect((await get(miaHeaders)).json()).toEqual({ sections: [] });
    const hers = layoutOf([[(await newChannel(app, { members: [mia.id] })).id]]);
    expect((await put(hers, miaHeaders)).statusCode).toBe(200);
    expect((await get(miaHeaders)).json()).toEqual(hers);
    expect((await get()).json()).toEqual(mine);
  });

  it("보관한 채널은 자리를 지킨다(B7)", async () => {
    const archived = (await newChannel(app)).id;
    const kept = (await newChannel(app)).id;
    const layout = layoutOf([[kept, archived]]);
    await put(layout);
    await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, archived));
    const moved = { sections: [{ ...layout.sections[0]!, items: [archived, kept] }] };
    expect((await put(moved)).json()).toEqual(moved);
    expect((await get()).json()).toEqual(moved);
  });

  it("읽을 수 있는 채널의 자리만 돌려준다 — 읽을 수 없는 id 는 없는 id 와 응답·wire·저장이 같다", async () => {
    const other = await userWithRole(app, "kai-sidebar", "member");
    const third = await userWithRole(app, "lee-sidebar", "member");
    const unreadable = (
      await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: other.id,
        userIds: [third.id],
      })
    ).id;
    const kept = (await newChannel(app)).id;
    const seen: SidebarLayout[] = [];
    const off = app.bus.on("me.sidebar", (p) => seen.push(p.layout));
    try {
      for (const id of [unreadable, uuid()]) {
        const layout = layoutOf([[id, kept]]);
        const expected = { sections: [{ ...layout.sections[0]!, items: [kept] }] };
        const res = await put(layout);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual(expected);
        expect((await get()).json()).toEqual(expected);
        expect(seen.at(-1)).toEqual(expected);
        expect(await storedOf(app.ownerUserId)).toEqual(expected);
      }
    } finally {
      off();
    }
  });

  it("넣어 둔 뒤 읽을 수 없게 된 채널은 돌려주지 않지만, 그사이 저장해도 다시 읽게 되면 원래 자리로 온다", async () => {
    const other = await userWithRole(app, "sol-sidebar", "member");
    const direct = (
      await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: app.ownerUserId,
        userIds: [other.id],
      })
    ).id;
    const [a, b, c] = [(await newChannel(app)).id, (await newChannel(app)).id, (await newChannel(app)).id];
    const layout = layoutOf([[a, direct, b], [c]]);
    await put(layout);
    const mine = and(eq(channelMembers.channelId, direct), eq(channelMembers.memberId, app.ownerUserId));
    const [seat] = await app.db.select().from(channelMembers).where(mine);
    await app.db.delete(channelMembers).where(mine);
    const without = { sections: [{ ...layout.sections[0]!, items: [a, b] }, layout.sections[1]!] };
    expect((await get()).json()).toEqual(without);
    // 받은 대로 다시 저장한다 — 화면은 빠진 자리를 모른다. 옮긴 것과 뺀 것은 그대로 따른다
    const moved = {
      sections: [
        { ...layout.sections[0]!, items: [b, a] },
        { ...layout.sections[1]!, items: [] },
      ],
    };
    expect((await put(moved)).json()).toEqual(moved);
    await app.db.insert(channelMembers).values(seat!);
    expect((await get()).json().sections.map((s: { items: string[] }) => s.items)).toEqual([
      [b, a, direct],
      [],
    ]);
    // 섹션을 지우면 그 안의 자리도 없어진다
    await app.db.delete(channelMembers).where(mine);
    await put({ sections: [] });
    await app.db.insert(channelMembers).values(seat!);
    expect((await get()).json()).toEqual({ sections: [] });
  });

  it("DB 에 없는 채널 id 는 걷어 저장하고, 응답·wire 도 걷은 배치", async () => {
    const real = (await newChannel(app)).id;
    const seen: SidebarLayout[] = [];
    const off = app.bus.on("me.sidebar", (p) => seen.push(p.layout));
    try {
      const res = await put(layoutOf([[uuid(), real]]));
      expect(res.json().sections[0].items).toEqual([real]);
      expect(seen[0]?.sections[0]?.items).toEqual([real]);
    } finally {
      off();
    }
  });

  it("목록에서 지운 채널 id 는 없는 채널과 같다 — PUT 은 걷어 저장하고, 지우기 전에 저장한 배치도 GET 이 빼고 준다", async () => {
    const hidden = (await newChannel(app)).id;
    const [a, b, c, d] = [
      (await newChannel(app)).id,
      (await newChannel(app)).id,
      (await newChannel(app)).id,
      (await newChannel(app)).id,
    ];
    // 걷힌 자리의 앞뒤 순서와 다른 섹션은 그대로 남아야 한다
    expect(
      (
        await put(
          layoutOf([
            [a, hidden, b],
            [c, d],
          ]),
        )
      ).statusCode,
    ).toBe(200);
    await app.db
      .update(channels)
      .set({ archivedAt: new Date(), hiddenAt: new Date() })
      .where(eq(channels.id, hidden));
    const itemsOf = (layout: SidebarLayout) => layout.sections.map((s) => s.items);
    // 지우기 전에 저장한 배치 — 읽을 때 뺀다
    expect(itemsOf((await get()).json())).toEqual([
      [a, b],
      [c, d],
    ]);
    // 지운 뒤의 저장 — 유효한 id 로 보지 않는다
    const res = await put(
      layoutOf([
        [b, a],
        [d, hidden, c],
      ]),
    );
    expect(res.statusCode).toBe(200);
    expect(itemsOf(res.json())).toEqual([
      [b, a],
      [d, c],
    ]);
    expect(itemsOf(await getSidebarLayout(app.db, app.ownerUserId))).toEqual([
      [b, a],
      [d, c],
    ]);
  });

  it("상한 위반은 400 VALIDATION — 51개 섹션·41자 이름·두 섹션에 같은 채널", async () => {
    const c = (await newChannel(app)).id;
    for (const bad of [
      layoutOf(Array.from({ length: 51 }, () => [])),
      { sections: [{ id: uuid(), name: "가".repeat(41), collapsed: false, items: [] }] },
      layoutOf([[c], [c]]),
    ]) {
      const res = await put(bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("VALIDATION");
    }
  });

  it("로그인 없으면 401", async () => {
    expect((await get({ authorization: "" })).statusCode).toBe(401);
    expect((await put({ sections: [] }, { authorization: "" })).statusCode).toBe(401);
  });
});
