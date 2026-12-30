/**
 * 비공개 채널의 사람 — 공개 범위를 바꾸는 순간, 초대와 내보내기, 나가기, 이어받기, 아무도 남지 않은 채널. 못 읽게 된 사람의 열린 연결과
 * 그 사람이 시킨 일까지 본다
 */
import { readdirSync, readFileSync } from "node:fs";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { channelMembers, channels, memberships, runs } from "../src/db/schema";
import { listMembers } from "../src/modules/channels/service";
import { createUserMessage } from "../src/modules/messages/service";
import { LIMITS } from "../src/modules/ops/limits";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { newAgent } from "./helpers/control";
import { lineUp, MANY_ROUND_TRIPS_MS } from "./helpers/db";
import { bearer, leaks, type Room, seedRoom, type User } from "./helpers/private";
import { createRunnerAgentForTest } from "./helpers/seed";
import { connectWire, type WireClient } from "./helpers/wire";

const settle = async (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

describe("비공개 채널의 사람", () => {
  let app: App;
  const adapter = new FakeAdapter();
  let owner: User;
  /** 만든 사람 — 워크스페이스 관리자가 아니다 */
  let mia: User;
  let kai: User;
  let jun: User;
  let agentId: string;
  let room: Room;
  let sockets: WireClient[] = [];

  beforeAll(async () => {
    const wire = { perMin: 100_000, burst: 100_000 };
    app = await bootTestApp(
      {},
      {
        adapters: [adapter],
        privateChannels: true,
        limits: {
          ...LIMITS,
          restPerMin: 100_000,
          wire: { heavy: wire, replay: wire, approval: wire, chatter: wire },
        },
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = { id: app.ownerUserId, token: (await login(app)).token };
    mia = await userWithRole(app, "mia", "member");
    kai = await userWithRole(app, "kai", "admin");
    jun = await userWithRole(app, "jun", "member");
    agentId = (await newAgent(app, "scribe")).id;
  }, 60_000);
  beforeEach(async () => {
    for (const s of sockets) s.close();
    sockets = [];
    room = await seedRoom(app, {
      mark: `비밀표시${uuid().slice(-6)}`,
      creator: mia,
      people: [kai],
      agentId,
      admin: kai,
    });
  });
  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });

  const call = async (as: User, method: string, path: string, payload?: object) =>
    app.fastify.inject({
      method: method as "GET",
      url: `/api/v1/orgs/default${path}`,
      headers: bearer(as),
      ...(payload === undefined ? {} : { payload }),
    });
  const at = (tail = "") => `/channels/${room.channelId}${tail}`;
  const close = async (as = mia, participants = [mia.id, kai.id]) =>
    call(as, "POST", at("/visibility"), { visibility: "private", participants });
  const closed = async () => {
    const res = await close();
    expect(res.statusCode, res.body).toBe(200);
  };
  const reads = async (as: User) => (await call(as, "GET", at())).statusCode;
  const seats = async () =>
    (await listMembers(app.db, room.channelId))
      .filter((m) => m.memberType === "user")
      .map((m) => ({ id: m.memberId, admin: m.channelAdmin === true }));
  const row = async () => (await app.db.select().from(channels).where(eq(channels.id, room.channelId)))[0]!;
  const activate = async (user: User, active: boolean) => {
    const res = await app.fastify.inject({
      method: "POST",
      url: `/api/v1/members/${user.id}/${active ? "reactivate" : "deactivate"}`,
      headers: bearer(owner),
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const listen = async (user: User) => {
    const socket = await connectWire(app, user.token);
    sockets.push(socket);
    const seen: { event: string; text: string }[] = [];
    socket.onAny((event: string, p: unknown) => seen.push({ event, text: JSON.stringify(p) ?? "" }));
    const ack = await socket.emitWithAck("channel.subscribe", { channelId: room.channelId } as never);
    await settle();
    seen.length = 0;
    return { socket, ack, of: () => seen.filter((s) => leaks(s.text, room).length > 0).map((s) => s.event) };
  };
  const say = async () =>
    createUserMessage(app.db, app.bus, {
      conversationId: room.conversationId,
      authorId: mia.id,
      bodyMd: `${room.mark} 새 글`,
      clientMsgId: uuid(),
    });
  const unreadOf = async (as: User) => {
    const list = (await call(as, "GET", "/unread")).json() as {
      conversations: { conversationId: string; unread: boolean; mentions: number }[];
    };
    return list.conversations.find((c) => c.conversationId === room.conversationId);
  };

  describe("공개 → 비공개", () => {
    it("바꾸기 전에 볼 것 — 계속 볼 사람, 드러난 것의 수, 바꿀 수 있는 사람", async () => {
      const info = (await call(mia, "GET", at("/visibility"))).json();
      expect(info).toMatchObject({
        visibility: "public",
        marked: false,
        mayChange: true,
        participants: [mia.id, kai.id],
        people: 4,
        sharedDocuments: 0,
        sessions: 2,
        files: 1,
        documents: 1,
      });
      expect(info.messages).toBeGreaterThanOrEqual(3);
      expect((await call(owner, "GET", at("/visibility"))).json().mayChange).toBe(true);
      expect((await call(jun, "GET", at("/visibility"))).json().mayChange).toBe(false);
      expect((await close(jun, [jun.id])).statusCode).toBe(403);
      expect(await reads(jun)).toBe(200);
    });

    it("빠지는 사람의 열린 연결은 그 순간 끊기고, 남는 사람은 이어진다", async () => {
      const inside = await listen(kai);
      const out = [await listen(owner), await listen(jun), await listen(jun)];
      await closed();
      await settle();
      for (const o of out) expect(o.of()).toEqual(["channel.hidden"]);
      await say();
      await app.orchestrator.abort(room.runId);
      await settle();
      for (const o of out) expect(o.of()).toEqual(["channel.hidden"]);
      expect(inside.of()).toEqual(expect.arrayContaining(["channel.updated", "message.created"]));
      expect(inside.of()).not.toContain("channel.hidden");
      expect([await reads(owner), await reads(jun)]).toEqual([404, 404]);
      expect([await reads(mia), await reads(kai)]).toEqual([200, 200]);
      expect(await row()).toMatchObject({ kind: "private", visibility: "private" });
      expect(await seats()).toEqual([
        { id: mia.id, admin: true },
        { id: kai.id, admin: false },
      ]);
    });

    it("창에 보이지 않은 사람은 남지 않는다 — 그사이 들어온 사람, 비활성 멤버, 고르지 않은 사람", async () => {
      const gone = await userWithRole(app, `gone${uuid().slice(-6)}`, "member");
      await call(mia, "POST", at("/members"), { memberType: "user", memberId: gone.id });
      await activate(gone, false);
      await call(mia, "POST", at("/members"), { memberType: "user", memberId: jun.id });
      expect((await close(mia, [mia.id])).statusCode).toBe(200);
      const left = await app.db
        .select({ id: channelMembers.memberId })
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, room.channelId), eq(channelMembers.memberType, "user")));
      expect(left).toEqual([{ id: mia.id }]);
      expect(await reads(kai)).toBe(404);
    });

    it("창에 보인 사람이 그사이 나갔으면 바꾸지 않는다", async () => {
      await call(kai, "DELETE", at(`/members/${kai.id}`));
      const res = await close();
      expect(res.statusCode).toBe(409);
      expect(await row()).toMatchObject({ kind: "channel" });
    });

    it("참여하지 않던 관리자가 바꾸면 그 사람이 채널 관리자로 들어간다", async () => {
      expect((await close(owner, [owner.id, mia.id])).statusCode).toBe(200);
      expect(await seats()).toEqual([
        { id: mia.id, admin: false },
        { id: owner.id, admin: true },
      ]);
    });

    it("링크로 공개한 문서는 멈추고, 다시 공개로 바꿔도 살아나지 않는다", async () => {
      await patchOpsSettings(app.db, app.workspaceId, { publicDocuments: true });
      const shared = await call(mia, "PUT", `/documents/${room.documentId}/link`, { version: 1, days: 7 });
      expect(shared.statusCode, shared.body).toBe(200);
      const path = (shared.json() as { link: { path: string } }).link.path;
      const open = async () => (await app.fastify.inject({ method: "GET", url: path })).statusCode;
      expect(await open()).toBe(200);
      expect((await call(mia, "GET", at("/visibility"))).json().sharedDocuments).toBe(1);
      await closed();
      expect(await open()).toBe(404);
      const back = await call(mia, "POST", at("/visibility"), {
        visibility: "public",
        name: `${room.mark}-방`,
      });
      expect(back.statusCode, back.body).toBe(200);
      expect(await open()).toBe(404);
    });

    it("도는 실행은 이어지고, 빠진 사람이 시켜 줄 서 있던 실행은 나가지 않는다", async () => {
      const { directRunBlock } = await import("../src/modules/directs/service");
      const blocked = async (requestedBy: string | null) =>
        directRunBlock(app.db, { channelId: room.channelId, agentId, requestedBy });
      expect(await blocked(jun.id)).toBeNull();
      await closed();
      expect(await blocked(jun.id)).toBe("not_participant");
      // 사람 없이 도는 것은 채널의 일이다
      expect([await blocked(null), await blocked(kai.id)]).toEqual([null, null]);
      const [running] = await app.db.select().from(runs).where(eq(runs.id, room.runId));
      expect(running?.status).toBe("tool");

      // 보내기 직전의 판정까지 — 앞 실행 뒤에 줄을 세워 둔 채 내보낸다
      await app.orchestrator.abort(room.runId);
      const ask = async (user: User) => {
        const message = await createUserMessage(app.db, app.bus, {
          conversationId: room.conversationId,
          authorId: user.id,
          bodyMd: "@scribe 해 주세요",
          clientMsgId: uuid(),
        });
        await app.services.router.routeMessage(message);
        const [run] = await app.db.select().from(runs).where(eq(runs.triggerMessageId, message.id));
        return run!.id;
      };
      const statusOf = async (id: string) =>
        (await app.db.select().from(runs).where(eq(runs.id, id)))[0]!.status;
      const sent = () => adapter.calls.send.length;
      const start = sent();
      const first = await ask(mia);
      await settle();
      const byKai = await ask(kai);
      const byMia = await ask(mia);
      await settle();
      expect(sent()).toBe(start + 1);
      expect((await call(mia, "DELETE", at(`/members/${kai.id}`))).statusCode).toBe(200);
      await app.orchestrator.signal(first, { kind: "aborted" } as never).catch(() => undefined);
      await app.orchestrator.abort(first);
      await settle(400);
      expect(await statusOf(byKai)).toBe("aborted");
      expect(sent()).toBe(start + 2);
      await app.orchestrator.abort(byMia);
    });

    it("길이 열리지 않았으면 거절하고 아무것도 바꾸지 않는다", async () => {
      const shut = await bootTestApp({}, { adapters: [new FakeAdapter()], privateChannels: false });
      try {
        const token = (await login(shut)).token;
        const send = async (method: "GET" | "POST", url: string, payload?: object) =>
          shut.fastify.inject({
            method,
            url: `/api/v1/orgs/default${url}`,
            headers: { authorization: `Bearer ${token}` },
            ...(payload ? { payload } : {}),
          });
        const { id } = (await send("POST", "/channels", { name: "공개방" })).json().channel;
        expect((await send("GET", `/channels/${id}/visibility`)).json().mayChange).toBe(false);
        const res = await send("POST", `/channels/${id}/visibility`, {
          visibility: "private",
          participants: [shut.ownerUserId],
        });
        expect(res.statusCode).toBe(400);
        expect((await send("GET", `/channels/${id}`)).json().channel.visibility).toBe("public");
      } finally {
        await shut.close();
      }
    });
  });

  describe("비공개 → 공개", () => {
    beforeEach(closed);
    const open = async (as: User, name = `${room.mark}-방`) =>
      call(as, "POST", at("/visibility"), { visibility: "public", name });

    it("채널 관리자가 이름을 적어야 한다 — 참여한 워크스페이스 관리자도 안 된다", async () => {
      expect((await open(kai)).statusCode).toBe(403);
      expect((await open(owner)).statusCode).toBe(404);
      expect((await open(mia, "다른 이름")).statusCode).toBe(400);
      expect((await call(mia, "POST", at("/visibility"), { visibility: "public" })).statusCode).toBe(400);
      expect(await reads(jun)).toBe(404);
    });

    it("모두의 목록에 나타나고, 앞의 글은 새 글로 세지 않는다", async () => {
      const out = await listen(jun);
      expect(out.ack).toMatchObject({ ok: false });
      expect((await open(mia)).statusCode).toBe(200);
      await settle();
      expect(out.of()).toEqual(expect.arrayContaining(["channel.created", "channel.updated"]));
      expect(await reads(jun)).toBe(200);
      expect(await unreadOf(jun)).toMatchObject({ unread: false, mentions: 0 });
      await say();
      expect(await unreadOf(jun)).toMatchObject({ unread: true });
      expect((await seats()).some((s) => s.admin)).toBe(false);
      expect(await row()).toMatchObject({ kind: "channel", visibility: "public" });
    });
  });

  describe("초대와 내보내기", () => {
    beforeEach(closed);

    it("참여자 누구나 초대한다 — 초대된 사람은 곧바로 목록에서 보고, 지난 글은 새 글이 아니다", async () => {
      const out = await listen(jun);
      const res = await call(kai, "POST", at("/members"), { memberType: "user", memberId: jun.id });
      expect(res.statusCode, res.body).toBe(201);
      await settle();
      expect(out.of()).toContain("channel.created");
      expect(await reads(jun)).toBe(200);
      expect(await unreadOf(jun)).toMatchObject({ unread: false });
      const add = await call(owner, "POST", at("/members"), { memberType: "user", memberId: owner.id });
      expect(add.statusCode).toBe(404);
    });

    it("세션 관리자로 지정해도 참여자가 되지 않는다", async () => {
      const res = await call(mia, "PUT", at(`/session-managers/${jun.id}`));
      expect(res.statusCode).toBe(404);
      expect(await reads(jun)).toBe(404);
    });

    it("내보내기는 채널 관리자만 — 사람도 에이전트도", async () => {
      expect((await call(kai, "DELETE", at(`/members/${mia.id}`))).statusCode).toBe(403);
      expect((await call(kai, "DELETE", at(`/members/${agentId}`))).statusCode).toBe(403);
      expect((await call(mia, "DELETE", at(`/members/${agentId}`))).statusCode).toBe(200);
      expect((await call(mia, "DELETE", at(`/members/${kai.id}`))).statusCode).toBe(200);
      expect(await reads(kai)).toBe(404);
    });

    /** 구독과 내보내기를 겹칠 준비 — kai 의 소켓 하나 */
    const overlap = async () => {
      const inRoom = () =>
        [...app.io.sockets.sockets.values()].filter(
          (s) => s.data.userId === kai.id && [...s.rooms].some((r) => r.includes(room.channelId)),
        ).length;
      const socket = await connectWire(app, kai.token);
      sockets.push(socket);
      const subscribe = async () =>
        socket.emitWithAck("channel.subscribe", { channelId: room.channelId } as never);
      const kick = async () => call(mia, "DELETE", at(`/members/${kai.id}`));
      const invite = async () => call(mia, "POST", at("/members"), { memberType: "user", memberId: kai.id });
      return { inRoom, subscribe, kick, invite };
    };

    it("구독과 내보내기가 겹쳐도 방에 남지 않는다 — 구독이 먼저일 때와 내보내기가 먼저일 때", async () => {
      const { inRoom, subscribe, kick, invite } = await overlap();
      for (const first of ["subscribe", "kick"] as const) {
        const line = await lineUp(app.db);
        // 내보내기는 처리기까지 줄에 세운다 — 역할 확인만 세우면 뒤에 온 구독이 처리기를 앞지른다
        const kicked = first === "kick" ? await line.stand(kick, 2) : undefined;
        const subscribed = await line.stand(subscribe);
        const late = kicked ?? (await line.stand(kick));
        line.free();
        // 정한 차례로 돌았다 — 내보낸 뒤의 구독은 거절된다
        expect(await subscribed.done, first).toMatchObject({ ok: first === "subscribe" });
        expect((await late.done).statusCode).toBe(200);
        await app.db.idle();
        expect(await reads(kai)).toBe(404);
        expect(inRoom(), first).toBe(0);
        await invite();
      }
    });

    it(
      "구독과 내보내기가 마구 겹쳐도 방에 남지 않는다",
      async () => {
        const { inRoom, subscribe, kick, invite } = await overlap();
        let joined = 0;
        for (let i = 0; i < 25; i++) {
          const [ack] = await Promise.all([subscribe(), settle(i % 5).then(kick), subscribe()]);
          await app.db.idle();
          if ((ack as { ok: boolean }).ok) joined++;
          expect(inRoom(), `${i}`).toBe(0);
          await invite();
        }
        // 구독이 먼저 들어간 일이 있어야 이 시험이 뜻이 있다
        expect(joined).toBeGreaterThan(0);
      },
      MANY_ROUND_TRIPS_MS,
    );
  });

  describe("나가기와 이어받기", () => {
    beforeEach(closed);

    it("채널 관리자가 나가면 가장 먼저 들어온 사람이 이어받는다", async () => {
      await call(mia, "POST", at("/members"), { memberType: "user", memberId: jun.id });
      const res = await call(mia, "DELETE", at(`/members/${mia.id}`));
      expect(res.statusCode, res.body).toBe(200);
      expect(await reads(mia)).toBe(404);
      expect(await seats()).toEqual([
        { id: kai.id, admin: true },
        { id: jun.id, admin: false },
      ]);
    });

    it("마지막 사람이 나가면 보관되고 도는 실행이 멈춘다. 관리자는 이름 없이 보고 지울 수만 있다", async () => {
      await call(kai, "DELETE", at(`/members/${kai.id}`));
      const empty = async () => (await call(owner, "GET", "/channels/abandoned")).json().channels;
      expect((await empty()).map((c: { id: string }) => c.id)).not.toContain(room.channelId);
      expect((await call(mia, "DELETE", at(`/members/${mia.id}`))).statusCode).toBe(200);
      expect((await row()).archivedAt).not.toBeNull();
      const [run] = await app.db.select().from(runs).where(eq(runs.id, room.runId));
      expect(["aborted", "aborting"]).toContain(run?.status);
      const found = (await empty()).find((c: { id: string }) => c.id === room.channelId);
      expect(Object.keys(found).sort()).toEqual(["createdAt", "id", "lastActivityAt", "messages"]);
      expect(JSON.stringify(found)).not.toContain(room.mark);
      expect([await reads(owner), await reads(mia)]).toEqual([404, 404]);
      expect((await call(jun, "GET", "/channels/abandoned")).statusCode).toBe(403);
      expect((await call(jun, "DELETE", `/channels/abandoned/${room.channelId}`)).statusCode).toBe(403);
      expect((await call(owner, "DELETE", `/channels/abandoned/${room.channelId}`)).statusCode).toBe(200);
      expect((await row()).hiddenAt).not.toBeNull();
    });

    it("참여자가 있는 채널은 관리자가 지우지 못한다 — 없는 것과 같다", async () => {
      const res = await call(owner, "DELETE", `/channels/abandoned/${room.channelId}`);
      expect(res.statusCode).toBe(404);
      expect(await reads(mia)).toBe(200);
    });

    it("보관한 채널에서도 나갈 수 있다", async () => {
      expect((await call(mia, "POST", at("/archive"))).statusCode).toBe(200);
      expect((await call(kai, "DELETE", at(`/members/${kai.id}`))).statusCode).toBe(200);
      expect(await reads(kai)).toBe(404);
    });

    it("채널 관리자가 비활성이 되면 이어받고, 다시 활성화하면 참여자로 돌아온다", async () => {
      const boss = await userWithRole(app, `boss${uuid().slice(-6)}`, "member");
      await call(mia, "POST", at("/members"), { memberType: "user", memberId: boss.id });
      await app.db
        .update(channelMembers)
        .set({ channelAdmin: true })
        .where(and(eq(channelMembers.channelId, room.channelId), eq(channelMembers.memberId, boss.id)));
      await call(mia, "DELETE", at(`/members/${mia.id}`));
      await activate(boss, false);
      expect(await seats()).toEqual([{ id: kai.id, admin: true }]);
      await activate(boss, true);
      expect(await seats()).toEqual([
        { id: kai.id, admin: true },
        { id: boss.id, admin: false },
      ]);
    });

    it("혼자 남은 사람이 비활성이 되면 보관되고, 다시 활성화하면 그대로 돌아온다", async () => {
      const solo = await userWithRole(app, `solo${uuid().slice(-6)}`, "member");
      await call(mia, "POST", at("/members"), { memberType: "user", memberId: solo.id });
      for (const u of [kai, mia]) await call(u, "DELETE", at(`/members/${u.id}`));
      expect(await seats()).toEqual([{ id: solo.id, admin: true }]);
      await activate(solo, false);
      expect((await row()).archivedAt).not.toBeNull();
      await activate(solo, true);
      const [seat] = await app.db.select().from(memberships).where(eq(memberships.userId, solo.id));
      expect(seat?.deactivatedAt).toBeNull();
      expect(await seats()).toEqual([{ id: solo.id, admin: true }]);
      const { token } = await loginAs(app, solo.id);
      expect((await call({ id: solo.id, token }, "POST", at("/unarchive"))).statusCode).toBe(200);
    });
  });

  describe("채널 관리자의 일", () => {
    beforeEach(closed);

    it("워크스페이스 관리자가 아니어도 그 채널의 지시와 자동화, 보관을 다룬다 — 그 채널에서만", async () => {
      expect((await call(mia, "PATCH", at(), { prompt: "새 지시" })).statusCode).toBe(200);
      const auto = {
        name: `자동화 ${uuid()}`,
        channelId: room.channelId,
        kind: "webhook",
        bodyMd: "글",
        enabled: true,
      };
      const made = await call(mia, "POST", "/automations", auto);
      expect(made.statusCode, made.body).toBe(201);
      const list = (await call(mia, "GET", "/automations")).json() as { channelId: string }[];
      expect(list.map((a) => a.channelId)).toContain(room.channelId);
      const mine = await app.db
        .select({ id: channelMembers.channelId })
        .from(channelMembers)
        .where(and(eq(channelMembers.memberId, mia.id), eq(channelMembers.channelAdmin, true)));
      for (const a of list) expect(mine.map((m) => m.id)).toContain(a.channelId);
      const plain = (await call(owner, "POST", "/channels", { name: "다른 방" })).json().channel.id;
      const other = await call(mia, "POST", "/automations", { ...auto, name: "다른 것", channelId: plain });
      expect(other.statusCode).toBe(403);
      expect((await call(mia, "PATCH", `/channels/${plain}`, { prompt: "지시" })).statusCode).toBe(403);
      // 채널 관리자가 아닌 참여자
      await call(mia, "POST", at("/members"), { memberType: "user", memberId: jun.id });
      expect((await call(jun, "PATCH", at(), { prompt: "지시" })).statusCode).toBe(403);
      expect((await call(jun, "GET", "/automations")).statusCode).toBe(403);
      expect((await call(jun, "POST", at("/archive"))).statusCode).toBe(403);
      expect((await call(mia, "POST", at("/archive"))).statusCode).toBe(200);
    });

    it("에이전트의 권한 모드와 연결은 다루지 못한다 — 그 채널에서도", async () => {
      const { agent, runnerTokenId } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `runner${uuid().slice(-6)}`,
      });
      const add = { memberType: "agent", memberId: agent.id };
      expect((await call(mia, "POST", at("/members"), add)).statusCode).toBe(201);
      const settings = (as: User, permissionMode: string) =>
        call(as, "PATCH", `/conversations/${room.conversationId}/agent-settings/${agent.id}`, {
          permissionMode,
        });
      expect((await settings(mia, "acceptEdits")).statusCode).toBe(403);
      expect((await settings(mia, "default")).statusCode).toBe(200);
      // 참여한 워크스페이스 관리자는 할 수 있다 — 위의 403 이 다른 까닭이 아니다
      expect((await settings(kai, "acceptEdits")).statusCode).toBe(200);
      expect((await call(mia, "PATCH", `/agents/${agent.id}`, { enabled: false })).statusCode).toBe(403);
      expect((await call(mia, "GET", `/runners/${runnerTokenId}/settings`)).statusCode).not.toBe(200);
      expect((await call(mia, "GET", `/runners/${runnerTokenId}/projects`)).statusCode).not.toBe(200);
    });

    it("채널 관리자를 관리자로 보는 자리는 정해 둔 곳뿐이다 — 새 자리는 여기에 까닭과 함께 더한다", () => {
      const src = new URL("../src/", import.meta.url);
      const found = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
        (f) =>
          f.endsWith(".ts") &&
          f !== "modules/channels/seats.ts" &&
          /\b(roleInChannel|isChannelAdmin|channelAdminIds|managesAnyChannel|channelAdminSql)\b/.test(
            readFileSync(new URL(f, src), "utf8"),
          ),
      );
      expect(found.sort()).toEqual([
        "modules/approvals/deciders.ts", // 시킨 사람이 없는 실행의 승인 — 에이전트의 DM 허용도 함께 본다
        "modules/automations/routes.ts", // 그 채널의 자동화
        "modules/automations/store.ts",
        "modules/board/questions.ts", // 현황판의 질문에 답하기
        "modules/board/routes.ts", // 현황판 만들기와 담당 봇
        "modules/channels/routes.ts", // 지시, 릴레이, 자동 응답, 보관, 세션 관리자
      ]);
    });
  });

  describe("앞 버전에서 표시만 남은 채널", () => {
    beforeEach(async () => {
      await app.db.update(channels).set({ visibility: "private" }).where(eq(channels.id, room.channelId));
    });
    const marked = async (as: User) =>
      ((await call(as, "GET", "/channels/marked")).json().channels as { id: string }[]).map((c) => c.id);

    it("만든 사람과 관리자에게만 묻고, 공개로 유지하면 다시 묻지 않는다", async () => {
      expect(await marked(owner)).toContain(room.channelId);
      expect(await marked(mia)).toContain(room.channelId);
      expect(await marked(jun)).toEqual([]);
      expect(await reads(jun)).toBe(200);
      expect((await call(jun, "POST", at("/visibility"), { visibility: "public" })).statusCode).toBe(403);
      expect((await call(owner, "POST", at("/visibility"), { visibility: "public" })).statusCode).toBe(200);
      expect(await marked(owner)).not.toContain(room.channelId);
      expect(await row()).toMatchObject({ kind: "channel", visibility: "public" });
    });

    it("비공개로 바꾸면 그때부터 막힌다", async () => {
      await closed();
      expect(await marked(owner)).not.toContain(room.channelId);
      expect(await reads(jun)).toBe(404);
    });
  });

  it("확인 카드를 기다리는 사이 채널에서 빠졌으면 허용해도 바뀌지 않는다", async () => {
    await closed();
    const principal = {
      userId: kai.id,
      via: "agent" as const,
      agentId,
      runId: room.runId,
    };
    await app.db.update(runs).set({ requestedBy: kai.id }).where(eq(runs.id, room.runId));
    const socket = await connectWire(app, kai.token);
    sockets.push(socket);
    await settle();
    const asked = new Promise<string>((resolve) => {
      const off = app.bus.on("approval.requested", async ({ approval }) => {
        off();
        resolve(approval.id);
      });
    });
    const result = app.control.call(principal, "update_channel", {
      channelId: room.channelId,
      name: "바꾼 이름",
    });
    const approvalId = await asked;
    // 허용한 바로 뒤, 도구가 다시 줄을 서서 돌기 전에 내보내기가 낀다
    const line = await lineUp(app.db);
    const allowed = await line.stand(async () =>
      socket.emitWithAck("approval.resolve", { approvalId, decision: "allow-once" } as never),
    );
    const kicked = await line.stand(async () => call(mia, "DELETE", at(`/members/${kai.id}`)));
    line.free();
    expect(await allowed.done).toMatchObject({ ok: true });
    expect((await kicked.done).statusCode).toBe(200);
    expect(await result).toMatchObject({ ok: false });
    expect((await row()).name).toBe(`${room.mark}-방`);
  });
});

async function loginAs(app: App, userId: string): Promise<{ token: string }> {
  const session = await (await app.auth.$context).internalAdapter.createSession(userId);
  return { token: session.token };
}
