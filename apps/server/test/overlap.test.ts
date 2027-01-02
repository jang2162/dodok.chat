import { MANY_ROUND_TRIPS_MS } from "./helpers/db";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type Agent, type Message, type RunEvent, WIRE_PROTOCOL } from "@dodok/shared";
import { and, asc, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { messages, runs } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, type ChannelRecord, createChannel } from "../src/modules/channels/service";
import { LIMITS } from "../src/modules/ops/limits";
import { sendUserMessage } from "../src/modules/messages/service";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { bootTestApp, login } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { channelConversation, sendTarget } from "./helpers/seed";
import { connectWire, openWire, type WireClient } from "./helpers/wire";

/**
 * 질의가 동기였을 때 「사이에 아무도 끼지 않는다」 로 지켜지던 것 — 이제는 구역(src/db/section.ts)이 지킨다. 질의의 답이
 * 서버 밖에서 와서, 구역이 없으면 사이에 다른 요청이 실제로 낀다
 */
describe("겹쳐 온 일", () => {
  let app: App;
  let adapter: FakeAdapter;
  let token: string;
  let headers: { cookie: string };
  let channel: ChannelRecord;
  let dev: Agent;
  const sockets: WireClient[] = [];

  beforeEach(async () => {
    adapter = new FakeAdapter();
    app = await bootTestApp(
      {},
      {
        adapters: [adapter],
        limits: { localLoginPerMin: 100, wire: { ...LIMITS.wire, heavy: { perMin: 1000, burst: 1000 } } },
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    ({ cookie: token, headers } = await login(app));
    channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "겹침",
    });
    dev = await createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: "dev",
      handle: "dev",
      name: "Dev",
    });
    await addMember(app.db, channel.id, { memberType: "agent", memberId: dev.id }, app.logger);
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await app.close();
  });

  const connect = async () => {
    const socket = await connectWire(app, token);
    sockets.push(socket);
    const res = await socket.emitWithAck("channel.subscribe", { channelId: channel.id });
    if (!res.ok) throw new Error(res.error.code);
    return socket;
  };
  const say = async (socket: WireClient, bodyMd: string) =>
    socket.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: uuid(),
      bodyMd,
    });
  const runRows = async () => app.db.select().from(runs).where(eq(runs.channelId, channel.id));

  it("하루 한도가 하나 남았을 때 여럿이 한꺼번에 불러도 런은 하나다", async () => {
    await patchOpsSettings(app.db, app.workspaceId, { dailyRunLimit: 1 });
    const all = await Promise.all([1, 2, 3].map(() => connect()));
    await Promise.all(all.map((socket, i) => say(socket, `@dev 부탁 ${i}`)));
    await app.db.idle();
    expect(await runRows()).toHaveLength(1);
  });

  it(
    "한 런의 이벤트 300개를 한꺼번에 받아도 온 순서대로 저장하고 보낸다",
    async () => {
      const socket = await connect();
      const seen: RunEvent[] = [];
      socket.on("run.event", ({ event }) => seen.push(event));
      const sent = await say(socket, "@dev 길게");
      if (!sent.ok) throw new Error(sent.error.code);
      await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(1));
      const run = (await runRows())[0]!;
      await app.db.idle();
      for (let i = 0; i < 300; i++)
        adapter.emit({
          kind: "run_event",
          runId: run.id,
          event: { type: "CUSTOM", runId: run.id, name: "order", value: i },
        });
      await app.db.idle();
      const rows = (await app.db.section(async () => app.services.runs.replay(run.id, 0, app.ownerUserId)))
        .events;
      const order = (events: RunEvent[]) =>
        events.flatMap((e) => (e.type === "CUSTOM" && e.name === "order" ? [e.value] : []));
      const expected = Array.from({ length: 300 }, (_, i) => i);
      expect(order(rows)).toEqual(expected);
      const seqs = rows.map((e) => e.seq);
      expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
      await vi.waitFor(() => expect(order(seen)).toHaveLength(300));
      expect(order(seen)).toEqual(expected);
    },
    MANY_ROUND_TRIPS_MS,
  );

  it(
    "글 40개가 겹쳐 와도 seq 에 빈틈·겹침이 없고, 방송은 seq 순서다",
    async () => {
      const reader = await connect();
      const got: Message[] = [];
      reader.on("message.created", ({ message }) => got.push(message));
      const writers = await Promise.all([1, 2, 3, 4].map(() => connect()));
      const before = (await app.db.select().from(messages).where(eq(messages.channelId, channel.id))).length;
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) => say(writers[i % 4]!, `글 ${i}`)),
      );
      expect(results.every((r) => r.ok)).toBe(true);
      const seqs = (
        await app.db
          .select({ seq: messages.seq })
          .from(messages)
          .where(eq(messages.channelId, channel.id))
          .orderBy(asc(messages.seq))
      ).map((r) => r.seq);
      expect(seqs).toEqual(Array.from({ length: before + 40 }, (_, i) => i + 1));
      await vi.waitFor(() => expect(got).toHaveLength(40));
      expect(got.map((m) => m.seq)).toEqual(seqs.slice(before));
    },
    MANY_ROUND_TRIPS_MS,
  );

  it("보관과 겹친 글은 보관 앞에 저장되거나 거절된다 — 보관한 뒤의 글은 없다", async () => {
    const socket = await connect();
    const target = await sendTarget(app.db, channel.id);
    const sends = Array.from({ length: 20 }, (_, i) => async () => {
      const res = await socket.emitWithAck("message.send", {
        channelId: channel.id,
        ...target,
        clientMsgId: uuid(),
        bodyMd: `글 ${i}`,
      });
      return res.ok ? "ok" : res.error.code;
    });
    const archive = () =>
      app.fastify.inject({ method: "POST", url: `/api/v1/channels/${channel.id}/archive`, headers });
    const firstHalf = sends.slice(0, 10).map((send) => send());
    const archived = archive();
    const rest = sends.slice(10).map((send) => send());
    const codes = await Promise.all([...firstHalf, ...rest]);
    expect((await archived).statusCode).toBe(200);
    expect(codes.filter((code) => code !== "ok" && code !== "CHANNEL_ARCHIVED")).toEqual([]);
    const stored = await app.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.channelId, channel.id), eq(messages.kind, "normal")));
    expect(stored).toHaveLength(codes.filter((code) => code === "ok").length);
    expect((await say(socket, "늦은 글")).ok).toBe(false);
  });

  it("같은 clientMsgId 를 겹쳐 보내도 글은 하나, 런도 하나다", async () => {
    const all = await Promise.all([1, 2, 3].map(() => connect()));
    const target = await sendTarget(app.db, channel.id);
    const clientMsgId = uuid();
    const sent = await Promise.all(
      all.map((socket) =>
        socket.emitWithAck("message.send", {
          channelId: channel.id,
          ...target,
          clientMsgId,
          bodyMd: "@dev 하나",
        }),
      ),
    );
    expect(new Set(sent.map((r) => (r.ok ? r.data.message.id : r.error.code))).size).toBe(1);
    await app.db.idle();
    expect(await runRows()).toHaveLength(1);
  });

  it("접속과 로그아웃이 겹치면 살아남는 소켓이 없다", async () => {
    for (let round = 0; round < 5; round++) {
      const { cookie: mine, headers: my } = await login(app);
      const opened = Array.from({ length: 4 }, () =>
        openWire(app, { protocol: WIRE_PROTOCOL }, { cookie: mine }),
      );
      sockets.push(...opened);
      const settled = Promise.all(
        opened.map(
          (s) =>
            new Promise<void>((resolve) => {
              s.once("connect", () => resolve());
              s.once("connect_error", () => resolve());
            }),
        ),
      );
      const out = await app.fastify.inject({ method: "POST", url: "/api/v1/auth/logout", headers: my });
      expect(out.statusCode).toBe(200);
      await settled;
      await vi.waitFor(() => expect(opened.every((s) => !s.connected)).toBe(true));
    }
  });

  it("트랜잭션이 되돌려져도 그사이 온 남의 글은 남는다", async () => {
    const conversationId = await channelConversation(app.db, channel.id);
    const send = (bodyMd: string) =>
      app.db.section(() =>
        sendUserMessage(app.db, app.bus, {
          conversationId,
          authorId: app.ownerUserId,
          clientMsgId: uuid(),
          bodyMd,
        }),
      );
    const failing = app.db.tx(async () => {
      await send("되돌릴 글");
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("boom");
    });
    const kept = send("남을 글");
    await expect(failing).rejects.toThrow("boom");
    await kept;
    const bodies = (await app.db.select({ b: messages.bodyMd }).from(messages)).map((r) => r.b);
    expect(bodies).toContain("남을 글");
    expect(bodies).not.toContain("되돌릴 글");
  });
});
