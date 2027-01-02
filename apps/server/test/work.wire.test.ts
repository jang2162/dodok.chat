/**
 * 채널에서 도는 일(사이드바의 「작업 중」·「답 필요」)이 읽을 수 없는 사람에게 새지 않는다 — 신호(channel.work)와 연결 직후 스냅숏 둘 다.
 * 실제 서버를 띄우고 소켓 넷이 받은 것을 본다. 「답 필요」는 답할 수 있는 본인에게만 참이다
 */
import { type ChannelWork, WIRE_PROTOCOL } from "@dodok/shared";
import { and, eq, sql } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { canReadChannel } from "../src/auth/channel-access";
import { boardQuestions, channelMembers, channels, memberships, runs } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { upsertApproval } from "../src/modules/approvals/store";
import { answerQuestions, askQuestions } from "../src/modules/board/questions";
import { addItems, createBoard } from "../src/modules/board/service";
import { archiveChannelAndNotify } from "../src/modules/channels/actions";
import { createChannel, getChannel } from "../src/modules/channels/service";
import { getRun, insertRun } from "../src/modules/runs/store";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { createDirectChannelForTest, createDmChannelForTest, seedConversation } from "./helpers/seed";
import { openWire, type WireClient } from "./helpers/wire";

type Who = "owner" | "admin" | "member" | "mia";
const WHO: Who[] = ["owner", "admin", "member", "mia"];

describe("채널에서 도는 일", () => {
  let app: App;
  const tokens = {} as Record<Who, string>;
  const ids = {} as Record<Who, string>;
  const sockets = {} as Record<Who, WireClient>;
  let seen = {} as Record<Who, ChannelWork[]>;
  let first = {} as Record<Who, ChannelWork[]>;
  let n = 0;

  beforeAll(async () => {
    app = await bootTestApp();
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    tokens.owner = (await login(app)).cookie;
    ids.owner = app.ownerUserId;
    for (const who of ["admin", "member", "mia"] as const) {
      const user = await userWithRole(app, `work-${who}`, who === "admin" ? "admin" : "member");
      tokens[who] = user.cookie;
      ids[who] = user.id;
    }
  });
  const closeAll = () => {
    for (const who of WHO) sockets[who]?.close();
  };
  afterEach(closeAll);
  afterAll(async () => {
    await app.close();
  });

  const connectAll = async () => {
    closeAll();
    seen = { owner: [], admin: [], member: [], mia: [] };
    first = {} as typeof first;
    for (const who of WHO) {
      const socket = openWire(app, { protocol: WIRE_PROTOCOL }, { cookie: tokens[who] });
      sockets[who] = socket;
      socket.on("channel.work", (p) => seen[who].push(p));
      first[who] = await new Promise((resolve, reject) => {
        socket.once("channel.work.snapshot", (p) => resolve(p.channels));
        socket.once("connect_error", reject);
      });
    }
  };
  /** 같은 연결의 왕복 뒤에는 그 앞에 보낸 것이 모두 와 있다 */
  const settle = async () => {
    await app.db.idle();
    for (const who of WHO) await sockets[who].emitWithAck("channel.unsubscribe", { channelId: uuid() });
  };
  const got = (who: Who, channelId: string) => seen[who].filter((w) => w.channelId === channelId);
  const last = (who: Who, channelId: string) => got(who, channelId).at(-1);
  const receivers = (channelId: string) => WHO.filter((who) => got(who, channelId).length > 0);
  const inSnapshot = (channelId: string) =>
    WHO.filter((who) => first[who].some((w) => w.channelId === channelId));
  const needed = (channelId: string) => WHO.filter((who) => last(who, channelId)?.needsReply === true);

  const agent = async () =>
    createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: `work${++n}`,
      handle: `work${n}`,
      name: `work${n}`,
    });
  type Place = { channelId: string; conversationId: string; agentId: string };
  const place = async (channelId: string, agentId: string): Promise<Place> => ({
    channelId,
    agentId,
    conversationId: await seedConversation(app.db, channelId, { createdBy: ids.mia }),
  });
  const plain = async () => {
    const c = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: ids.owner,
      name: `work-${++n}`,
    });
    return place(c.id, (await agent()).id);
  };
  const dm = async () => {
    const a = await agent();
    const c = await createDmChannelForTest(app.db, {
      workspaceId: app.workspaceId,
      ownerId: ids.mia,
      agentId: a.id,
    });
    return place(c.id, a.id);
  };
  const group = async () => {
    const a = await agent();
    const c = await createDirectChannelForTest(app.db, {
      workspaceId: app.workspaceId,
      createdBy: ids.mia,
      userIds: [ids.member],
      agentIds: [a.id],
    });
    return place(c.id, a.id);
  };
  const unknown = async () => {
    const p = await plain();
    await app.db.execute(sql`UPDATE channels SET kind = 'zzz' WHERE id = ${p.channelId}`);
    return p;
  };
  /** 실행 하나를 세우고 시작을 알린다 */
  const start = async (p: Place, by: string | null = null) => {
    const run = await insertRun(app.db, {
      channelId: p.channelId,
      conversationId: p.conversationId,
      agentId: p.agentId,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `work:${uuid()}`,
      connectionId: FAKE_GATEWAY_ID,
      ...(by === null ? {} : { requestedBy: by }),
      createdAt: new Date(),
    });
    await app.orchestrator.signal(run.id, { kind: "gateway_started" });
    return run;
  };
  const ask = async (
    p: Place,
    over: { kind?: "dodok_control"; requestedBy?: string; ttlMs?: number } = {},
  ) => {
    const { approval } = await upsertApproval(app.db, {
      providerApprovalId: `plugin:${uuid()}`,
      kind: over.kind ?? "plugin",
      ...p,
      title: "도구",
      severity: "info",
      allowedDecisions: ["allow-once", "deny"],
      status: "pending",
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + (over.ttlMs ?? 60_000)),
      ...(over.requestedBy === undefined ? {} : { requestedBy: over.requestedBy }),
    });
    await app.db.section(async () => app.bus.emit("approval.requested", { approval }));
    return approval;
  };

  describe("읽을 수 있는 사람에게만", () => {
    it.each([
      ["일반 채널", plain, WHO],
      ["에이전트 DM", dm, ["mia"]],
      ["그룹 DM", group, ["member", "mia"]],
      ["모르는 종류", unknown, []],
    ] as const)("%s — 신호와 스냅숏", async (_name, make, expected) => {
      await connectAll();
      const p = await make();
      // 뒤의 일반 채널이 모두에게 닿으면 앞의 것도 닿을 것은 닿아 있다 — 팬아웃이 멈춰서 통과하지 않게
      const after = await plain();
      const run = await start(p);
      const other = await start(after);
      await settle();
      expect(receivers(after.channelId)).toEqual(WHO);
      expect(receivers(p.channelId)).toEqual(expected);
      for (const who of expected)
        expect(last(who, p.channelId)).toEqual({
          channelId: p.channelId,
          agentIds: [p.agentId],
          needsReply: false,
        });
      await connectAll();
      expect(inSnapshot(p.channelId)).toEqual(expected);
      expect(inSnapshot(after.channelId)).toEqual(WHO);
      for (const r of [run, other]) await app.orchestrator.signal(r.id, { kind: "gateway_aborted" });
    });

    it("받는 사람은 채널 접근 판정(canReadChannel)과 같다 — private 로 표시한 채널도 그 판정을 따른다", async () => {
      await connectAll();
      // 지금은 만들 수 없지만 전에 만든 비공개 채널이 남아 있을 수 있다
      const old = await plain();
      await app.db.update(channels).set({ visibility: "private" }).where(eq(channels.id, old.channelId));
      for (const p of [await plain(), old, await dm(), await group()]) {
        const run = await start(p);
        await settle();
        const channel = (await getChannel(app.db, p.channelId))!;
        const readable: Who[] = [];
        for (const who of WHO)
          if (await canReadChannel(app.db, { userId: ids[who] }, channel)) readable.push(who);
        expect(receivers(p.channelId)).toEqual(readable);
        await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
      }
    });

    it("그룹 DM 에서 빠진 사람은 그 뒤의 신호도 스냅숏도 받지 않고, 다시 들어오면 지금 값을 받는다", async () => {
      await connectAll();
      const p = await group();
      const run = await start(p);
      await settle();
      expect(receivers(p.channelId)).toEqual(["member", "mia"]);
      const row = and(eq(channelMembers.channelId, p.channelId), eq(channelMembers.memberId, ids.member));
      const [gone] = await app.db.delete(channelMembers).where(row).returning();
      const changed = async () =>
        app.db.section(async () =>
          app.bus.emit("channel.member.changed", { channelId: p.channelId, members: [] }),
        );
      seen.member = [];
      await changed();
      const second = await start({ ...p, agentId: (await agent()).id });
      await app.orchestrator.signal(second.id, { kind: "gateway_aborted" });
      await settle();
      expect(got("member", p.channelId)).toEqual([]);
      expect(got("mia", p.channelId).length).toBeGreaterThan(1);
      await connectAll();
      expect(inSnapshot(p.channelId)).toEqual(["mia"]);
      await app.db.insert(channelMembers).values(gone!);
      await changed();
      await settle();
      expect(last("member", p.channelId)?.agentIds).toEqual([p.agentId]);
      await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
    });

    it("보관하면 꺼지고 스냅숏에도 없다", async () => {
      await connectAll();
      const p = await plain();
      await start(p);
      await archiveChannelAndNotify(
        { db: app.db, bus: app.bus, logger: app.logger, orchestrator: app.orchestrator } as never,
        p.channelId,
        app.workspaceId,
      );
      await settle();
      expect(last("mia", p.channelId)?.agentIds).toEqual([]);
      await connectAll();
      expect(inSnapshot(p.channelId)).toEqual([]);
    });
  });

  describe("답 필요는 답할 수 있는 본인에게만", () => {
    it("일반 채널의 도구 승인은 관리자 이상, 확인 카드는 요청한 사람", async () => {
      await connectAll();
      const tool = await plain();
      await ask(tool);
      const control = await plain();
      await ask(control, { kind: "dodok_control", requestedBy: ids.member });
      await settle();
      expect(needed(tool.channelId)).toEqual(["owner", "admin"]);
      expect(needed(control.channelId)).toEqual(["member"]);
      // 남에게는 누가 답해야 하는지도 싣지 않는다
      for (const w of [...seen.mia, ...seen.member])
        expect(Object.keys(w).sort()).toEqual(["agentIds", "channelId", "needsReply"]);
      await connectAll();
      const flagged = (id: string) =>
        WHO.filter((who) => first[who].some((w) => w.channelId === id && w.needsReply));
      expect(flagged(tool.channelId)).toEqual(["owner", "admin"]);
      expect(flagged(control.channelId)).toEqual(["member"]);
      expect(inSnapshot(control.channelId)).toEqual(["member"]);
    });

    it("에이전트 DM 은 주인, 그룹 DM 은 요청한 사람 — 다른 참여자에게는 거짓이다", async () => {
      await connectAll();
      const d = await dm();
      await ask(d);
      const g = await group();
      const run = await start(g, ids.member);
      await ask(g, { requestedBy: ids.member });
      await settle();
      expect(needed(d.channelId)).toEqual(["mia"]);
      expect(receivers(d.channelId)).toEqual(["mia"]);
      expect(needed(g.channelId)).toEqual(["member"]);
      expect(last("mia", g.channelId)).toMatchObject({ agentIds: [g.agentId], needsReply: false });
      await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
    });

    it("답이 정해지거나 만료되면 꺼진다 — 바뀐 사람에게만 간다", async () => {
      await connectAll();
      const p = await plain();
      const approval = await ask(p);
      await settle();
      expect(needed(p.channelId)).toEqual(["owner", "admin"]);
      const before = got("mia", p.channelId).length;
      await app.db.execute(sql`UPDATE approvals SET status = 'denied' WHERE id = ${approval.id}`);
      await app.db.section(async () => app.bus.emit("approval.resolved", { approval }));
      await settle();
      expect(needed(p.channelId)).toEqual([]);
      expect(got("mia", p.channelId)).toHaveLength(before);
      // 아무 이벤트가 없어도 만료 시각이 지나면 스스로 꺼진다
      await ask(p, { ttlMs: 300 });
      await settle();
      expect(needed(p.channelId)).toEqual(["owner", "admin"]);
      await expect.poll(() => needed(p.channelId), { timeout: 3_000 }).toEqual([]);
    });

    it("현황판의 질문은 받은 사람에게만 — 묻자마자 켜지고, 다시 물어도 켜져 있고, 비활성 멤버는 빠지고, 답하면 꺼진다", async () => {
      await connectAll();
      const p = await plain();
      const deps = app.services.board.deps;
      const board = await createBoard(deps, p.channelId, ids.owner);
      const caller = { reader: ids.owner, by: { type: "user" as const, id: ids.owner }, userId: ids.owner };
      const [item] = await addItems(deps, caller, board.id, [
        { title: "정하기", description: "", doneMeans: "" },
      ]);
      const run = await start(p);
      const bot = {
        reader: ids.owner,
        by: { type: "agent" as const, id: p.agentId },
        userId: null,
        run: (await getRun(app.db, run.id))!,
      };
      const ask = async (version: number) =>
        askQuestions(deps, bot, item!.id, {
          version,
          questions: [{ prompt: "어느 쪽?", options: [{ label: "왼쪽" }, { label: "오른쪽" }] }],
          askTo: [ids.member, ids.mia],
        });
      const first = await ask(item!.version);
      await settle();
      // 물은 실행이 아직 도는 중이다
      expect(needed(p.channelId)).toEqual(["member", "mia"]);
      const before = got("mia", p.channelId).length;
      await ask(first.version);
      await settle();
      expect(
        got("mia", p.channelId)
          .slice(before)
          .every((w) => w.needsReply),
      ).toBe(true);
      expect(needed(p.channelId)).toEqual(["member", "mia"]);
      await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
      const mine = eq(memberships.userId, ids.mia);
      await app.db.update(memberships).set({ deactivatedAt: new Date() }).where(mine);
      await app.db.section(async () => app.bus.emit("people.changed", { people: [] }));
      await settle();
      expect(needed(p.channelId)).toEqual(["member"]);
      await app.db.update(memberships).set({ deactivatedAt: null }).where(mine);
      const [open] = await app.db
        .select()
        .from(boardQuestions)
        .where(and(eq(boardQuestions.itemId, item!.id), eq(boardQuestions.status, "open")));
      const answerer = {
        reader: ids.member,
        by: { type: "user" as const, id: ids.member },
        userId: ids.member,
      };
      await answerQuestions(deps, answerer, open!.id, [{ questionId: "q1", optionId: "o1" }]);
      await settle();
      expect(needed(p.channelId)).toEqual([]);
    });

    it("역할이 내려간 사람의 표시는 꺼진다", async () => {
      await connectAll();
      const p = await plain();
      await ask(p);
      await settle();
      const mine = eq(memberships.userId, ids.admin);
      await app.db.update(memberships).set({ role: "member" }).where(mine);
      await app.db.section(async () => app.bus.emit("people.changed", { people: [] }));
      await settle();
      expect(needed(p.channelId)).toEqual(["owner"]);
      await app.db.update(memberships).set({ role: "admin" }).where(mine);
    });
  });

  describe("켜진 채 남지 않는다", () => {
    it.each([
      ["정상으로 끝남", [{ kind: "canonical_received" }, { kind: "gateway_final" }]],
      ["실패", [{ kind: "gateway_error", code: "X", message: "x" }]],
      [
        "러너나 Gateway 끊김",
        [{ kind: "gateway_error", code: "ADAPTER_UNAVAILABLE", message: "x", connectionClosed: true }],
      ],
      ["시간 초과", [{ kind: "run_timeout" }]],
      ["중지", [{ kind: "abort_requested" }]],
    ] as const)("%s", async (_name, signals) => {
      await connectAll();
      const p = await plain();
      const run = await start(p);
      const approval = await ask(p);
      await app.db.execute(sql`UPDATE approvals SET run_id = ${run.id} WHERE id = ${approval.id}`);
      await settle();
      expect(last("mia", p.channelId)?.agentIds).toEqual([p.agentId]);
      for (const s of signals) await app.orchestrator.signal(run.id, s);
      await settle();
      for (const who of WHO)
        expect(last(who, p.channelId)).toEqual({ channelId: p.channelId, agentIds: [], needsReply: false });
      await connectAll();
      expect(inSnapshot(p.channelId)).toEqual([]);
    });

    it("부팅 정리가 앞 서버의 실행을 닫으면, 정리 전에 붙은 소켓의 표시도 꺼진다", async () => {
      const p = await plain();
      // 앞 서버가 남긴 것 — 이 서버의 버스는 시작을 보지 못했다
      await insertRun(app.db, {
        channelId: p.channelId,
        conversationId: p.conversationId,
        agentId: p.agentId,
        triggerKind: "mention",
        rootMessageId: uuid(),
        relayDepth: 0,
        sessionKey: `work:${uuid()}`,
        connectionId: FAKE_GATEWAY_ID,
        createdAt: new Date(),
      });
      await connectAll();
      expect(inSnapshot(p.channelId)).toEqual(WHO);
      await app.orchestrator.recoverOnBoot();
      await settle();
      for (const who of WHO) expect(last(who, p.channelId)?.agentIds).toEqual([]);
    });

    it("도구를 열 번 써도 신호는 시작과 끝 둘이고, 같은 에이전트의 둘째 실행은 신호를 내지 않는다", async () => {
      await connectAll();
      const p = await plain();
      const run = await start(p);
      for (let i = 0; i < 10; i++) {
        await app.orchestrator.signal(run.id, { kind: "tool_start" } as never);
        await app.orchestrator.signal(run.id, { kind: "tool_end", openTools: 0 } as never);
      }
      const twin = await start(p);
      await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
      await settle();
      expect(got("mia", p.channelId).map((w) => w.agentIds.length)).toEqual([1]);
      await app.orchestrator.signal(twin.id, { kind: "gateway_aborted" });
      await settle();
      expect(got("mia", p.channelId).map((w) => w.agentIds.length)).toEqual([1, 0]);
    });
  });

  it("되돌려진 구역의 시작과 끝은 센 것으로 치지 않는다 — 다음 것이 그대로 나간다", async () => {
    await connectAll();
    const p = await plain();
    const boom = async (work: () => Promise<unknown>) =>
      expect(
        app.db.section(async () => {
          await work();
          await app.db.execute(sql`select 1 / 0`);
        }),
      ).rejects.toThrow();
    const run = await start(p);
    await settle();
    expect(last("mia", p.channelId)?.agentIds).toEqual([p.agentId]);
    await boom(() => app.orchestrator.signal(run.id, { kind: "gateway_aborted" }));
    await settle();
    expect(last("mia", p.channelId)?.agentIds).toEqual([p.agentId]);
    const row = (await getRun(app.db, run.id))!;
    await app.db.update(runs).set({ status: "aborted" }).where(eq(runs.id, run.id));
    await app.db.section(async () => app.bus.emit("run.state", { run: { ...row, status: "aborted" } }));
    await settle();
    expect(last("mia", p.channelId)?.agentIds).toEqual([]);
    // 시작이 되돌려졌다가 같은 실행이 다시 시작한다
    const open = { run: { ...row, status: "streaming" as const } };
    const running = () => app.db.update(runs).set({ status: "streaming" }).where(eq(runs.id, run.id));
    await boom(async () => {
      await running();
      await app.bus.emit("run.state", open);
    });
    await running();
    await app.db.section(async () => app.bus.emit("run.state", open));
    await settle();
    expect(last("mia", p.channelId)?.agentIds).toEqual([p.agentId]);
  });

  it("지운 채널은 도는 일이 있어도 싣지 않는다", async () => {
    const p = await plain();
    const run = await start(p);
    await app.db.update(channels).set({ hiddenAt: new Date() }).where(eq(channels.id, p.channelId));
    await connectAll();
    expect(inSnapshot(p.channelId)).toEqual([]);
    await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
  });
});
