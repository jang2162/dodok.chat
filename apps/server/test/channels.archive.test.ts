/**
 * 채널 보관·보관 해제(채널 보관·멤버 비활성화 스펙 「채널 보관」 절, 계획 판정 PC1·PC2, Review Focus 1·4). 보관은 기록을 남기고
 * 쓰기만 막는다 — 누구나 읽고, 보관 해제하면 같은 세션으로 이어 답한다.
 */
import { rawSql, inOrg } from "./helpers/db";
import { mapAsync } from "../src/async";
import { AdapterError, type ProviderApproval } from "@dodok/openclaw-adapter";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  type Channel,
  dodokSessionKey,
  type FileList,
  type Message,
  type OutboundMessage,
  type SearchHit,
} from "@dodok/shared";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, AppDeps } from "../src/app";
import { createAgent } from "../src/modules/agents/service";
import {
  addMember,
  assertChannelWritable,
  createChannel,
  toWireChannel,
} from "../src/modules/channels/service";
import {
  createAgentMessage,
  createSystemMessage,
  createUserMessage,
  runErrorMessages,
} from "../src/modules/messages/service";
import { createRunGate } from "../src/modules/ops/budget";
import { CONTINUE_RELAY_ITEM, RETRY_RUN_ITEM } from "../src/modules/router/service";
import { getRun } from "../src/modules/runs/store";
import { orgRooms } from "../src/realtime/rooms";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { connectWire, recordEvents, waitFor } from "./helpers/wire";
import { makePng } from "./helpers/png";
import { channelConversation, seedAgentSession, sendTarget, seedWorkspace } from "./helpers/seed";

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

/** dev·fin 을 둔 채널 하나 + owner 세션 + 멘션·런 도우미 */
async function setup(deps: Pick<AppDeps, "pushSend"> = {}) {
  const adapter = new FakeAdapter();
  const app = await bootTestApp({}, { adapters: [adapter], ...deps });
  apps.push(app);
  const { token, headers } = await login(app);
  const inject = (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: object,
    h: Record<string, string> = headers,
  ) => app.fastify.inject({ method, url, headers: h, ...(payload === undefined ? {} : { payload }) });
  const agent = async (providerAgentId: string) =>
    createAgent(app.db, {
      workspaceId: app.workspaceId,
      providerAgentId,
      handle: providerAgentId,
      name: providerAgentId,
      gatewayId: FAKE_GATEWAY_ID,
    });
  const dev = await agent("dev");
  const fin = await agent("fin");
  const channel = await createChannel(app.db, {
    workspaceId: app.workspaceId,
    createdBy: app.ownerUserId,
    name: "archive",
  });
  for (const a of [dev, fin])
    await addMember(app.db, channel.id, { memberType: "agent", memberId: a.id }, app.logger);
  let n = 0;
  const say = async (bodyMd: string, threadRootId?: string) => {
    const message = await createUserMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      authorId: app.ownerUserId,
      bodyMd,
      clientMsgId: `archive-${++n}`,
      ...(threadRootId === undefined ? {} : { threadRootId }),
    });
    await app.services.router.routeMessage(message);
    return message;
  };
  const runs = async () =>
    mapAsync(
      await rawSql(app.db, "SELECT id FROM runs WHERE channel_id = $1 ORDER BY created_at, id", [channel.id]),
      async (r) => getRun(app.db, (r as { id: string }).id),
    );
  const openRuns = async () =>
    (await runs()).filter((r) => r && !["done", "error", "aborted"].includes(r.status));
  const archive = (id: string = channel.id, h: Record<string, string> = headers) =>
    inject("POST", `/api/v1/channels/${id}/archive`, undefined, h);
  const unarchive = (id: string = channel.id, h: Record<string, string> = headers) =>
    inject("POST", `/api/v1/channels/${id}/unarchive`, undefined, h);
  return { app, adapter, token, headers, inject, dev, fin, channel, say, runs, openRuns, archive, unarchive };
}

const archivedError = { code: "CHANNEL_ARCHIVED" };

describe("보관·보관 해제 REST", () => {
  it("admin 이 보관하면 200·archivedAt 이 시각, 다시 해도 200(멱등), member 403, 없는 id 404", async () => {
    const { app, archive } = await setup();
    const admin = { authorization: `Bearer ${(await userWithRole(app, "ada", "admin")).token}` };
    const member = { authorization: `Bearer ${(await userWithRole(app, "bee", "member")).token}` };

    expect((await archive(undefined, member)).statusCode).toBe(403);
    const first = await archive(undefined, admin);
    expect(first.statusCode).toBe(200);
    const archivedAt = (first.json().channel as Channel).archivedAt;
    expect(archivedAt).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(archivedAt ?? ""))).toBe(false);
    const again = await archive(undefined, admin);
    expect(again.statusCode).toBe(200);
    expect((again.json().channel as Channel).archivedAt).toBe(archivedAt);
    expect((await archive(uuid(), admin)).statusCode).toBe(404);
  });

  it("보관 해제는 200·archivedAt null, 살아 있는 채널도 200(멱등), member 403, 없는 id 404", async () => {
    const { app, archive, unarchive } = await setup();
    const member = { authorization: `Bearer ${(await userWithRole(app, "bee", "member")).token}` };
    await archive();
    expect((await unarchive(undefined, member)).statusCode).toBe(403);
    const back = await unarchive();
    expect(back.statusCode).toBe(200);
    expect((back.json().channel as Channel).archivedAt).toBeNull();
    expect((await unarchive()).statusCode).toBe(200);
    expect((await unarchive(uuid())).statusCode).toBe(404);
  });

  it("다른 워크스페이스의 채널은 보관·보관 해제 모두 404 이고 그 채널은 바뀌지 않는다", async () => {
    const { app, archive, unarchive } = await setup();
    const { workspaceId: otherWorkspace, userId: stranger } = await seedWorkspace(app.db);
    const foreign = await createChannel(inOrg(app.db, otherWorkspace), {
      workspaceId: otherWorkspace,
      createdBy: stranger,
      name: "foreign",
    });
    const archivedAt = async () =>
      (
        (await rawSql(app.db, "SELECT archived_at AS a FROM channels WHERE id = $1", [foreign.id]))[0] as {
          a: number | null;
        }
      ).a;

    expect((await archive(foreign.id)).statusCode).toBe(404);
    expect(await archivedAt()).toBeNull();
    await rawSql(app.db, "UPDATE channels SET archived_at = $1 WHERE id = $2", [new Date(), foreign.id]);
    expect((await unarchive(foreign.id)).statusCode).toBe(404);
    expect(await archivedAt()).not.toBeNull();
  });

  it("목록은 기본이 살아 있는 채널만, ?archived=1 은 보관한 채널만 — member 도 읽는다", async () => {
    const { app, channel, inject, archive } = await setup();
    const live = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "live",
    });
    await archive();
    const member = { authorization: `Bearer ${(await userWithRole(app, "bee", "member")).token}` };
    const ids = async (url: string) =>
      ((await inject("GET", url, undefined, member)).json().channels as Channel[]).map((c) => c.id);
    expect(await ids("/api/v1/channels")).toEqual([live.id]);
    expect(await ids("/api/v1/channels?archived=1")).toEqual([channel.id]);
    // 하나짜리 조회는 보관한 채널도 읽힌다 — 결과로 가기·옛 링크가 읽기 전용 화면으로 간다
    const one = await inject("GET", `/api/v1/channels/${channel.id}`, undefined, member);
    expect(one.statusCode).toBe(200);
    expect((one.json().channel as Channel).archivedAt).toEqual(expect.any(String));
  });

  it("보관·보관 해제마다 workspace 룸에 channel.updated 한 번 — 채널을 구독하지 않은 소켓에도 간다", async () => {
    const { app, token, channel, archive, unarchive } = await setup();
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const seen: Channel[] = [];
    app.bus.on("channel.updated", (p) => seen.push(toWireChannel(p.channel)));
    const socket = await connectWire(app, token);
    try {
      const archived = waitFor(socket, "channel.updated", (p) => p.channel.archivedAt !== null);
      await archive();
      expect((await archived).channel.id).toBe(channel.id);
      const restored = waitFor(socket, "channel.updated", (p) => p.channel.archivedAt === null);
      await unarchive();
      expect((await restored).channel.id).toBe(channel.id);
      expect(seen.map((c) => c.archivedAt === null)).toEqual([false, true]);
    } finally {
      socket.close();
    }
  });
});

describe("보관한 채널의 쓰기 — 409 CHANNEL_ARCHIVED(계획 판정 PC1)", () => {
  it("assertChannelWritable — 없으면 404, 보관이면 409, 살아 있으면 그 채널", async () => {
    const { app, channel, archive } = await setup();
    expect((await assertChannelWritable(app.db, channel.id)).id).toBe(channel.id);
    await expect(async () => assertChannelWritable(app.db, uuid())).rejects.toThrow(
      expect.objectContaining({ status: 404, body: expect.objectContaining({ code: "NOT_FOUND" }) }),
    );
    await archive();
    await expect(async () => assertChannelWritable(app.db, channel.id)).rejects.toThrow(
      expect.objectContaining({ status: 409, body: expect.objectContaining(archivedError) }),
    );
  });

  it("[Review Focus 1] wire message.send — 최상위·스레드 모두 409, 저장되지 않는다", async () => {
    const { app, token, channel, say, archive } = await setup();
    const root = await say("스레드 루트");
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const socket = await connectWire(app, token);
    try {
      expect((await socket.emitWithAck("channel.subscribe", { channelId: channel.id })).ok).toBe(true);
      await archive();
      const top = await socket.emitWithAck("message.send", {
        channelId: channel.id,
        ...(await sendTarget(app.db, channel.id)),
        clientMsgId: "after-archive-top",
        bodyMd: "보내 볼게요",
      });
      expect(top).toMatchObject({ ok: false, error: archivedError });
      const reply = await socket.emitWithAck("message.send", {
        channelId: channel.id,
        ...(await sendTarget(app.db, channel.id, root.id)),
        clientMsgId: "after-archive-thread",
        bodyMd: "답글",
        threadRootId: root.id,
      });
      expect(reply).toMatchObject({ ok: false, error: archivedError });
      const stored = (
        await rawSql(
          app.db,
          "SELECT count(*) AS n FROM messages WHERE channel_id = $1 AND client_msg_id LIKE 'after-archive-%'",
          [channel.id],
        )
      )[0] as { n: number };
      expect(stored.n).toBe(0);
    } finally {
      socket.close();
    }
  });

  it("보관 전에 저장된 메시지를 같은 clientMsgId 로 다시 보내면 409 가 아니라 그 메시지 — ack 를 잃은 탭의 재전송", async () => {
    const { app, token, channel, archive } = await setup();
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const socket = await connectWire(app, token);
    try {
      const send = async () =>
        socket.emitWithAck("message.send", {
          channelId: channel.id,
          ...(await sendTarget(app.db, channel.id)),
          clientMsgId: "before-archive",
          bodyMd: "보관 전에 보낸 글",
        });
      const first = await send();
      expect(first.ok).toBe(true);
      await archive();
      const again = await send();
      expect(again).toMatchObject({
        ok: true,
        data: { message: { id: first.ok ? first.data.message.id : "" } },
      });
    } finally {
      socket.close();
    }
  });

  it("카드 버튼·셀렉트·모달은 409, 상호작용은 저장·소비되지 않고 런도 없다 — 보관 해제 뒤 다시 누를 수 있다", async () => {
    const { app, dev, channel, runs, archive, unarchive } = await setup();
    const card = await createAgentMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      agentId: dev.id,
      externalId: "card-1",
      bodyMd: "골라 주세요",
      components: {
        blocks: [
          { type: "actions", items: [{ type: "button", id: "go", label: "진행" }] },
          {
            type: "actions",
            items: [
              {
                type: "select",
                id: "target",
                placeholder: "대상",
                options: [
                  { value: "web", label: "웹" },
                  { value: "api", label: "API" },
                ],
              },
            ],
          },
        ],
        modal: {
          id: "form",
          title: "양식",
          triggerLabel: "열기",
          fields: [{ type: "text", id: "reason", label: "사유" }],
        },
      },
    });
    const press = (itemId: string, values: Record<string, unknown> = {}) =>
      app.services.runs.interact({
        messageId: card.id,
        componentId: card.components?.id as string,
        itemId,
        values,
        userId: app.ownerUserId,
      });
    await archive();
    for (const [itemId, values] of [
      ["go", {}],
      ["target", { selected: ["web"] }],
      ["form", { fields: { reason: "왜" } }],
    ] as const) {
      await expect(press(itemId, values)).rejects.toMatchObject({ status: 409, body: archivedError });
    }
    const interactions = (
      await rawSql(app.db, "SELECT count(*) AS n FROM component_interactions WHERE message_id = $1", [
        card.id,
      ])
    )[0] as { n: number };
    expect(interactions.n).toBe(0);
    expect(await runs()).toHaveLength(0);

    await unarchive();
    await press("go");
    await vi.waitFor(async () => expect(await runs()).toHaveLength(1));
  });

  it("run_error 「다시 실행」은 409 이고 카드는 소비되지 않는다 — 보관 해제 뒤 같은 카드로 다시 실행", async () => {
    const { app, adapter, channel, say, runs, archive, unarchive } = await setup();
    adapter.script(() => {
      throw new AdapterError("ADAPTER_UNAVAILABLE", "plugin is not connected");
    });
    await say("@dev 안녕");
    await vi.waitFor(async () => expect((await runs())[0]?.status).toBe("error"));
    const [card] = await runErrorMessages(app.db, channel.id, (await runs())[0]?.id ?? "");
    expect(card?.components?.id).toBeDefined();

    await archive();
    const press = () =>
      app.services.runs.interact({
        messageId: card?.id as string,
        componentId: card?.components?.id as string,
        itemId: RETRY_RUN_ITEM,
        values: {},
        userId: app.ownerUserId,
      });
    await expect(press()).rejects.toMatchObject({ status: 409, body: archivedError });
    const consumed = (
      await rawSql(app.db, "SELECT count(*) AS n FROM component_interactions WHERE message_id = $1", [
        card?.id,
      ])
    )[0] as { n: number };
    expect(consumed.n).toBe(0);
    expect(await runs()).toHaveLength(1);

    adapter.script((input) => ({ admission: "dispatch", providerRunId: input.runId }));
    await unarchive();
    await press();
    await vi.waitFor(async () => expect(await runs()).toHaveLength(2));
    expect((await runs())[1]?.parentRunId).toBe((await runs())[0]?.id);
  });

  it("릴레이 한도 카드의 「이어가기」는 409", async () => {
    const { app, dev, fin, channel, runs, archive } = await setup();
    const card = await createSystemMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      kind: "relay_limit",
      bodyMd: "한도",
      systemMeta: {
        relay: { fromAgentId: dev.id, toAgentId: fin.id, sourceRunId: uuid(), rootMessageId: uuid() },
      },
      components: {
        blocks: [
          { type: "actions", items: [{ type: "button", id: CONTINUE_RELAY_ITEM, label: "이어가기" }] },
        ],
      },
    });
    await archive();
    await expect(
      app.services.runs.interact({
        messageId: card.id,
        componentId: card.components?.id as string,
        itemId: CONTINUE_RELAY_ITEM,
        values: {},
        userId: app.ownerUserId,
      }),
    ).rejects.toMatchObject({ status: 409, body: archivedError });
    expect(await runs()).toHaveLength(0);
  });

  it("채널 수정·멤버 넣기·빼기·멤버 설정은 409 — 아무것도 바뀌지 않는다", async () => {
    const { app, dev, fin, channel, inject, archive } = await setup();
    const ops = await createAgent(app.db, {
      workspaceId: app.workspaceId,
      providerAgentId: "ops",
      handle: "ops",
      name: "ops",
      gatewayId: FAKE_GATEWAY_ID,
    });
    const bee = await userWithRole(app, "bee", "member");
    await archive();
    const cases = [
      inject("PATCH", `/api/v1/channels/${channel.id}`, { name: "renamed" }),
      inject("POST", `/api/v1/channels/${channel.id}/members`, { memberType: "agent", memberId: ops.id }),
      inject("POST", `/api/v1/channels/${channel.id}/members`, { memberType: "user", memberId: bee.id }),
      inject("DELETE", `/api/v1/channels/${channel.id}/members/${fin.id}`),
      inject("PATCH", `/api/v1/channels/${channel.id}/members/${dev.id}`, { autoRespond: true }),
    ];
    for (const res of await Promise.all(cases)) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(archivedError);
    }
    const row = (await rawSql(app.db, "SELECT name FROM channels WHERE id = $1", [channel.id]))[0] as {
      name: string;
    };
    expect(row.name).toBe("archive");
    const members = await rawSql(
      app.db,
      "SELECT member_id AS id, auto_respond AS a FROM channel_members WHERE channel_id = $1 ORDER BY joined_at, id",
      [channel.id],
    );
    expect(members).toEqual([
      { id: app.ownerUserId, a: false },
      { id: dev.id, a: false },
      { id: fin.id, a: false },
    ]);
  });

  it("그 채널로 사람이 첨부를 올리면 409 — 다른 채널로는 된다", async () => {
    const { app, headers, channel, archive } = await setup();
    const other = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "other",
    });
    await archive();
    const upload = (channelId: string) =>
      app.fastify.inject({
        method: "POST",
        url: `/api/v1/attachments?channelId=${channelId}`,
        headers: { ...headers, "content-type": "image/png" },
        payload: makePng(4, 4),
      });
    const blocked = await upload(channel.id);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject(archivedError);
    expect((await upload(other.id)).statusCode).toBe(200);
  });
});

describe("[Review Focus 4] 보관한 채널 읽기", () => {
  it("메시지 목록·스레드·검색은 200 이고 검색 결과에 channelArchived: true", async () => {
    const { app, channel, inject, say, archive } = await setup();
    const live = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "live",
    });
    const root = await say("배포 일정 정리");
    await say("배포 답글", root.id);
    await createUserMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, live.id),
      authorId: app.ownerUserId,
      bodyMd: "배포 살아 있는 채널",
      clientMsgId: "live-1",
    });
    await archive();
    const member = { authorization: `Bearer ${(await userWithRole(app, "bee", "member")).token}` };

    const session = `/api/v1/conversations/${root.conversationId}`;
    const list = await inject("GET", `${session}/messages`, undefined, member);
    expect(list.statusCode).toBe(200);
    expect((list.json().messages as Message[]).map((m) => m.id)).toContain(root.id);
    const thread = await inject("GET", `${session}/threads/${root.id}/messages`, undefined, member);
    expect(thread.statusCode).toBe(200);
    expect((thread.json().messages as Message[]).map((m) => m.bodyMd)).toContain("배포 답글");

    // 2글자는 LIKE 경로 — 보관한 채널의 두 메시지와 살아 있는 채널의 하나가 함께 나오고, 보관한 쪽만 표시가 붙는다
    const search = await inject("GET", `/api/v1/search?q=${encodeURIComponent("배포")}`, undefined, member);
    expect(search.statusCode).toBe(200);
    const hits = search.json().hits as SearchHit[];
    expect(hits).toHaveLength(3);
    for (const hit of hits) expect(hit.channelArchived).toBe(hit.channelId === channel.id);
    // 3글자 이상은 FTS 경로 — 같은 표시를 싣는다
    const long = (
      await inject("GET", `/api/v1/search?q=${encodeURIComponent("배포 일정")}`, undefined, member)
    ).json().hits as SearchHit[];
    expect(long.map((h) => [h.channelId, h.channelArchived])).toEqual([[channel.id, true]]);
  });
});

describe("보관과 런(계획 판정 PC2)", () => {
  it("열린 런(진행 하나·대기 하나)이 있는 채로 보관하면 둘 다 닫히고, 대기 런은 보내지 않는다", async () => {
    const { adapter, say, runs, openRuns, archive } = await setup();
    await say("@dev 하나");
    await say("@dev 둘");
    await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(1));
    expect(await openRuns()).toHaveLength(2);
    const [inflight] = await runs();

    expect((await archive()).statusCode).toBe(200);
    await vi.waitFor(async () => expect(await openRuns()).toHaveLength(0));
    expect((await runs()).map((r) => r?.status)).toEqual(["aborted", "aborted"]);
    expect(adapter.calls.abort.map((a) => a.runId)).toEqual([inflight?.id]);
    expect(adapter.calls.send.map((s) => s.runId)).toEqual([inflight?.id]);
  });

  it("걸린 승인이 있는 런을 보관하면 승인은 cancelled 로 닫힌다", async () => {
    const { app, adapter, channel, say, runs, archive } = await setup();
    await say("@dev 파일 써줘");
    await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(1));
    const createdAt = new Date();
    const approval: ProviderApproval = {
      providerApprovalId: `plugin:${uuid()}`,
      kind: "plugin",
      sessionKey: adapter.sessionKeyFor("dev", await channelConversation(app.db, channel.id)),
      providerAgentId: "dev",
      conversationId: await channelConversation(app.db, channel.id),
      toolCallId: "toolu_channel_archive",
      toolName: "Write",
      pluginId: "fs",
      title: "Write 실행",
      description: "{}",
      severity: "warning",
      allowedDecisions: ["allow-once", "deny"],
      status: "pending",
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + 120_000).toISOString(),
    };
    adapter.emitApproval(approval);
    await vi.waitFor(async () => expect((await runs())[0]?.status).toBe("awaiting_approval"));

    await archive();
    await vi.waitFor(async () => expect((await runs())[0]?.status).toBe("aborted"));
    const rows = (await rawSql(app.db, "SELECT status FROM approvals WHERE run_id = $1", [
      (await runs())[0]?.id,
    ])) as Array<{ status: string }>;
    expect(rows).toEqual([{ status: "cancelled" }]);
  });

  it("런 관문이 보관한 채널을 막는다 — 라우터 판정을 지난 계획이 늦게 와도 런 행이 생기지 않는다", async () => {
    const { app, dev, channel, runs, archive } = await setup();
    await archive();
    const gate = createRunGate({
      db: app.db,
      bus: app.bus,
      ops: app.services.ops,
      workspaceId: app.workspaceId,
      enqueue: (plan, trigger) => app.services.orchestrator.enqueueRun(plan, trigger),
    });
    const enqueued = await gate.enqueue(
      {
        agentId: dev.id,
        channelId: channel.id,
        conversationId: await channelConversation(app.db, channel.id),
        triggerKind: "mention",
        rootMessageId: uuid(),
        relayDepth: 0,
      },
      {},
    );
    expect(enqueued).toBeNull();
    expect(await runs()).toHaveLength(0);
  });

  it("보관 쓰기만 하고 훑기 전에 대기 런이 디스패치 차례를 받아도 보내지 않고 「중지」로 닫는다", async () => {
    const { app, adapter, channel, say, runs, openRuns } = await setup();
    await say("@dev 하나");
    await say("@dev 둘");
    await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(1));
    await rawSql(app.db, "UPDATE channels SET archived_at = $1 WHERE id = $2", [new Date(), channel.id]);
    const [inflight] = await runs();
    await app.services.orchestrator.signal(inflight?.id ?? "", {
      kind: "gateway_error",
      code: "X",
      message: "x",
    });
    await vi.waitFor(async () => expect(await openRuns()).toHaveLength(0));
    expect((await runs())[1]?.status).toBe("aborted");
    expect(adapter.calls.send).toHaveLength(1);
  });

  it("보관한 채널의 늦은 정본은 저장만 한다 — 릴레이·푸시 없음, 보관 해제 뒤에 온 정본은 지금처럼 릴레이·푸시", async () => {
    const pushes: unknown[] = [];
    const { app, adapter, headers, inject, channel, say, runs, archive, unarchive } = await setup({
      pushSend: async (sub) => {
        pushes.push(sub);
        return { statusCode: 201 };
      },
    });
    const subscribed = await inject(
      "POST",
      "/api/v1/push/subscriptions",
      {
        endpoint: "https://push.invalid/channel-archive",
        keys: {
          p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
      },
      headers,
    );
    expect(subscribed.statusCode).toBe(204);
    await say("@dev 정리해 줘");
    await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(1));
    const [run] = await runs();
    await archive();
    await vi.waitFor(async () => expect((await runs())[0]?.status).toBe("aborted"));
    const created: Array<{ message: Message; silent?: true }> = [];
    app.bus.on("message.created", (p) => created.push(p));
    const late = async (
      outboundId: string,
      runId: string | undefined = run?.id,
    ): Promise<OutboundMessage> => ({
      outboundId,
      conversationId: await channelConversation(app.db, channel.id),
      agentId: "dev",
      sessionKey: run?.sessionKey ?? "",
      runId: runId ?? "",
      // 릴레이(@fin)와 푸시(@owner)가 날 수 있는 본문
      text: "@fin @owner 늦었지만 정리했습니다",
      attachmentIds: [],
      ts: new Date().toISOString(),
    });

    const ack = await app.orchestrator.onCanonical(await late("late-archived"), "openclaw", FAKE_GATEWAY_ID);
    // 그 채널 세션의 런을 모르는 정본도 보관한 채널이면 조용히 저장만(다른 채널 세션의 새 글은 아래 테스트 — 거절)
    await app.orchestrator.onCanonical(await late("late-no-run", uuid()), "openclaw", FAKE_GATEWAY_ID);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ack.messageId).toBeDefined();
    expect(created).toEqual([
      expect.objectContaining({ silent: true }),
      expect.objectContaining({ silent: true }),
    ]);
    expect(await runs()).toHaveLength(1);
    expect(adapter.calls.send).toHaveLength(1);
    expect(pushes).toEqual([]);

    await unarchive();
    await app.orchestrator.onCanonical(await late("late-unarchived"), "openclaw", FAKE_GATEWAY_ID);
    await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(2));
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
  });

  it("다른 채널 세션의 에이전트가 보관한 채널에 쓰는 런 없는 새 글은 거절한다(대화 밖 전송 — FORBIDDEN) — 같은 채널 세션(스레드 포함)의 런 없는 답은 저장만", async () => {
    const { app, channel, dev, say, archive } = await setup();
    const root = await say("스레드 루트");
    // dev 가 보관 전에 그 스레드에서 불린 적이 있다 — 런 없는 정본은 서버가 만든 세션의 키로만 받는다
    await seedAgentSession(app.db, {
      conversationId: await channelConversation(app.db, channel.id),
      agentId: dev.id,
      threadRootId: root.id,
    });
    const other = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "other",
    });
    await archive();
    const created: Array<{ message: Message; silent?: true }> = [];
    app.bus.on("message.created", (p) => created.push(p));
    const post = async (
      outboundId: string,
      sessionKey: string,
      threadId?: string,
    ): Promise<OutboundMessage> => ({
      outboundId,
      conversationId: await channelConversation(app.db, channel.id),
      ...(threadId === undefined ? {} : { threadId }),
      agentId: "dev",
      sessionKey,
      runId: uuid(),
      text: "#archive 에 올립니다",
      attachmentIds: [],
      ts: new Date().toISOString(),
    });
    const stored = async (outboundId: string) =>
      (
        await rawSql(app.db, "SELECT count(*) AS n FROM messages WHERE external_id = $1", [outboundId])
      )[0] as {
        n: number;
      };

    await expect(
      app.orchestrator.onCanonical(
        await post("cross-channel", dodokSessionKey("dev", await channelConversation(app.db, other.id))),
        "openclaw",
        FAKE_GATEWAY_ID,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await stored("cross-channel")).n).toBe(0);
    // 세션 키를 풀 수 없으면 어느 채널의 답인지 모른다 — 새 글로 보고 거절한다
    await expect(
      app.orchestrator.onCanonical(await post("unparsable", "agent:dev:main"), "openclaw", FAKE_GATEWAY_ID),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await stored("unparsable")).n).toBe(0);
    expect(created).toEqual([]);

    await app.orchestrator.onCanonical(
      await post(
        "same-thread",
        dodokSessionKey("dev", await channelConversation(app.db, channel.id), root.id),
        root.id,
      ),
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    expect((await stored("same-thread")).n).toBe(1);
    expect(created).toEqual([expect.objectContaining({ silent: true })]);
  });

  it("보관한 채널을 겨눈 승인 요청은 푸시하지 않는다", async () => {
    const pushes: unknown[] = [];
    const { app, headers, inject, channel, archive } = await setup({
      pushSend: async (sub) => {
        pushes.push(sub);
        return { statusCode: 201 };
      },
    });
    await inject(
      "POST",
      "/api/v1/push/subscriptions",
      {
        endpoint: "https://push.invalid/channel-archive-approval",
        keys: {
          p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
      },
      headers,
    );
    const request = async () => {
      const now = new Date().toISOString();
      await app.db.section(async () =>
        app.bus.emit("approval.requested", {
          approval: {
            id: uuid(),
            providerApprovalId: `plugin:${uuid()}`,
            runId: uuid(),
            channelId: channel.id,
            conversationId: await channelConversation(app.db, channel.id),
            agentId: uuid(),
            kind: "plugin",
            toolName: "Write",
            title: "Write",
            severity: "warning",
            allowedDecisions: ["allow-once", "deny"],
            status: "pending",
            createdAt: now,
            expiresAt: now,
          },
        }),
      );
    };
    // 살아 있는 채널이면 간다 — 아래 「안 감」이 구독 탓이 아님을 먼저 본다
    await request();
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    await archive();
    await request();
    expect(pushes).toHaveLength(1);
  });

  it("보관 → 보관 해제 → 멘션은 같은 agent_sessions 행·세션 키로 런을 만든다", async () => {
    const { app, adapter, dev, channel, say, runs, archive, unarchive } = await setup();
    await say("@dev 처음");
    await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(1));
    const sessionRows = async () =>
      await rawSql(
        app.db,
        'SELECT id, session_key AS "sessionKey" FROM agent_sessions WHERE channel_id = $1 AND agent_id = $2',
        [channel.id, dev.id],
      );
    const before = await sessionRows();
    expect(before).toHaveLength(1);

    await archive();
    await vi.waitFor(async () => expect((await runs())[0]?.status).toBe("aborted"));
    expect(await sessionRows()).toEqual(before);
    expect((await unarchive()).statusCode).toBe(200);

    await say("@dev 다시");
    await vi.waitFor(() => expect(adapter.calls.send).toHaveLength(2));
    expect(await sessionRows()).toEqual(before);
    const { sessionKey } = (before as Array<{ sessionKey: string }>)[0] ?? { sessionKey: "" };
    expect((await runs())[1]?.sessionKey).toBe(sessionKey);
  });
});

describe("목록에서 지우기(비활성 항목 숨김 스펙 4.3)", () => {
  const hide = (
    inject: Awaited<ReturnType<typeof setup>>["inject"],
    id: string,
    h?: Record<string, string>,
  ) => inject("POST", `/api/v1/channels/${id}/hide`, undefined, h);

  it("보관한 채널만 지운다 — 200·두 목록에서 빠짐, 살아 있으면 409, member 403, 없는 id 404, 다시 지우면 404", async () => {
    const { app, inject, channel, archive } = await setup();
    const member = { authorization: `Bearer ${(await userWithRole(app, "bee", "member")).token}` };
    expect((await hide(inject, channel.id)).statusCode).toBe(409);
    await archive();
    expect((await hide(inject, channel.id, member)).statusCode).toBe(403);
    expect((await hide(inject, uuid())).statusCode).toBe(404);
    const res = await hide(inject, channel.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    const archived = (await inject("GET", "/api/v1/channels?archived=1")).json().channels as Channel[];
    expect(archived.map((c) => c.id)).not.toContain(channel.id);
    expect((await hide(inject, channel.id)).statusCode).toBe(404);
  });

  it("모두 지우기는 그 순간 보관한 일반 채널만 세어 지우고 살아 있는 채널은 그대로 — member 403", async () => {
    const { app, inject, archive } = await setup();
    const member = { authorization: `Bearer ${(await userWithRole(app, "bee", "member")).token}` };
    const second = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "two",
    });
    const live = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "live",
    });
    await archive();
    await archive(second.id);
    expect((await inject("POST", "/api/v1/channels/hide-inactive", undefined, member)).statusCode).toBe(403);
    const res = await inject("POST", "/api/v1/channels/hide-inactive");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ hidden: 2 });
    expect((await inject("POST", "/api/v1/channels/hide-inactive")).json()).toEqual({ hidden: 0 });
    const liveIds = ((await inject("GET", "/api/v1/channels")).json().channels as Channel[]).map((c) => c.id);
    expect(liveIds).toContain(live.id);
    expect((await inject("GET", "/api/v1/channels?archived=1")).json().channels).toEqual([]);
  });

  it("지우면 채널을 구독하지 않은 다른 사람에게도 channel.hidden — 한 건은 그 id, 모두 지우기는 지운 id 전부", async () => {
    const { app, inject, channel, archive } = await setup();
    const second = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "two",
    });
    const third = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "three",
    });
    for (const id of [channel.id, second.id, third.id]) await archive(id);
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const member = await userWithRole(app, "bee", "member");
    const socket = await connectWire(app, member.token);
    try {
      const one = waitFor(socket, "channel.hidden");
      expect((await hide(inject, channel.id)).statusCode).toBe(200);
      expect(await one).toEqual({ channelIds: [channel.id] });
      const all = waitFor(socket, "channel.hidden");
      expect((await inject("POST", "/api/v1/channels/hide-inactive")).json()).toEqual({ hidden: 2 });
      expect([...(await all).channelIds].sort()).toEqual([second.id, third.id].sort());
      // 지운 것이 없으면 내지 않는다 — 같은 연결의 ack 왕복 뒤에 본다
      const seen = recordEvents(socket, ["channel.hidden"]);
      expect((await inject("POST", "/api/v1/channels/hide-inactive")).json()).toEqual({ hidden: 0 });
      await socket.emitWithAck("channel.unsubscribe", { channelId: channel.id });
      expect(seen).toEqual([]);
    } finally {
      socket.close();
    }
  });

  it("지운 채널의 룸에 있던 소켓은 모두 나간다 — 그 채널 이벤트가 더 오지 않고, 다른 채널 구독은 그대로", async () => {
    const { app, token, inject, channel, archive } = await setup();
    const second = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "two",
    });
    const live = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "live",
    });
    await archive();
    await archive(second.id);
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const member = await userWithRole(app, "bee", "member");
    const sockets = [await connectWire(app, token), await connectWire(app, member.token)];
    const roomSize = (id: string) =>
      app.io.sockets.adapter.rooms.get(orgRooms(app.workspaceId).channel(id))?.size ?? 0;
    try {
      for (const socket of sockets)
        for (const id of [channel.id, second.id, live.id])
          expect((await socket.emitWithAck("channel.subscribe", { channelId: id })).ok).toBe(true);
      expect([channel.id, second.id, live.id].map(roomSize)).toEqual([2, 2, 2]);

      expect((await hide(inject, channel.id)).statusCode).toBe(200);
      expect([channel.id, second.id, live.id].map(roomSize)).toEqual([0, 2, 2]);
      const seen = recordEvents(sockets[1]!, ["channel.member.changed"]);
      await app.db.section(async () =>
        app.bus.emit("channel.member.changed", { channelId: channel.id, members: [] }),
      );
      await app.db.section(async () =>
        app.bus.emit("channel.member.changed", { channelId: live.id, members: [] }),
      );
      await waitFor(sockets[1]!, "channel.member.changed", (p) => p.channelId === live.id);
      expect(seen.map((e) => (e.payload as { channelId: string }).channelId)).toEqual([live.id]);

      expect((await inject("POST", "/api/v1/channels/hide-inactive")).json()).toEqual({ hidden: 1 });
      expect([second.id, live.id].map(roomSize)).toEqual([0, 2]);
    } finally {
      for (const socket of sockets) socket.close();
    }
  });

  it("[Review Focus 2] 지운 채널은 누구에게나 없는 채널 — 채널·메시지·첨부·wire·보관 해제 404, 검색·파일함에서 빠진다. 다른 채널은 그대로", async () => {
    const { app, token, headers, inject, channel, archive } = await setup();
    const live = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "live",
    });
    const upload = async (channelId: string) =>
      (
        await app.fastify.inject({
          method: "POST",
          url: `/api/v1/attachments?channelId=${channelId}`,
          headers: { ...headers, "content-type": "image/png" },
          payload: makePng(4, 4),
        })
      ).json() as { id: string };
    const post = async (channelId: string, bodyMd: string, clientMsgId: string) => {
      const attachment = await upload(channelId);
      const message = await createUserMessage(app.db, app.bus, {
        conversationId: await channelConversation(app.db, channelId),
        authorId: app.ownerUserId,
        bodyMd,
        clientMsgId,
        attachments: [attachment.id],
      });
      return { message, attachment };
    };
    const hidden = await post(channel.id, "배포 일정 숨김", "hidden-1");
    const kept = await post(live.id, "배포 일정 남김", "live-1");
    await archive();
    expect((await hide(inject, channel.id)).statusCode).toBe(200);

    expect((await inject("GET", `/api/v1/channels/${channel.id}`)).statusCode).toBe(404);
    expect((await inject("GET", `/api/v1/channels/${channel.id}/members`)).statusCode).toBe(404);
    expect((await inject("GET", `/api/v1/channels/${channel.id}/conversations`)).statusCode).toBe(404);
    const session = `/api/v1/conversations/${hidden.message.conversationId}`;
    expect((await inject("GET", session)).statusCode).toBe(404);
    expect((await inject("GET", `${session}/messages`)).statusCode).toBe(404);
    expect((await inject("GET", `${session}/threads/${hidden.message.id}/messages`)).statusCode).toBe(404);
    expect((await inject("GET", `/api/v1/attachments/${hidden.attachment.id}`)).statusCode).toBe(404);
    expect((await inject("POST", `/api/v1/channels/${channel.id}/unarchive`)).statusCode).toBe(404);
    await expect(async () => assertChannelWritable(app.db, channel.id, app.workspaceId)).rejects.toThrow(
      /channel not found/,
    );

    for (const q of ["배포", "배포 일정"]) {
      const hits = (await inject("GET", `/api/v1/search?q=${encodeURIComponent(q)}`)).json()
        .hits as SearchHit[];
      expect(hits.map((h) => h.channelId)).toEqual([live.id]);
    }
    const files = (await inject("GET", "/api/v1/attachments")).json() as FileList;
    expect(files.items.map((f) => f.attachment.id)).toEqual([kept.attachment.id]);
    expect((await inject("GET", `/api/v1/attachments?channelId=${channel.id}`)).statusCode).toBe(404);

    // 다른 채널은 그대로다
    expect((await inject("GET", `/api/v1/channels/${live.id}`)).statusCode).toBe(200);
    expect(
      (await inject("GET", `/api/v1/conversations/${kept.message.conversationId}/messages`)).statusCode,
    ).toBe(200);
    expect((await inject("GET", `/api/v1/attachments/${kept.attachment.id}`)).statusCode).toBe(200);

    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const socket = await connectWire(app, token);
    try {
      expect(await socket.emitWithAck("channel.subscribe", { channelId: channel.id })).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      expect((await socket.emitWithAck("channel.subscribe", { channelId: live.id })).ok).toBe(true);
      // 반응도 없는 메시지와 같다 — 보관 409(CHANNEL_ARCHIVED)보다 먼저 접근 판정이 막는다
      expect(
        await socket.emitWithAck("reaction.set", { messageId: hidden.message.id, emoji: "👍", on: true }),
      ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    } finally {
      socket.close();
    }
  });
});
