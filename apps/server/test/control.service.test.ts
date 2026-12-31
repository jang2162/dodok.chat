/**
 * 제어 서비스(제어 MCP 스펙 「실행 흐름」 장) — 도구마다 REST 와 같은 결과·버스 이벤트, 역할은 그때 읽은 시킨 사람의 것, 보관한 채널의
 * 미리 거절, 시킨 사람 없는 런은 읽기만, 쓰기 뒤 운영 사건·시스템 메시지, 레이트 둘. 확인 카드의 흐름은 control.confirm.test.ts
 */
import { rawSql } from "./helpers/db";
import { one } from "../src/db/client";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  CONTROL_TOOLS,
  type ControlToolName,
  IssueRunnerTokenResult,
  RUNNER_CONTROL_TOOLS,
} from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { agents, approvals, conversations, messages, opsEvents } from "../src/db/schema";
import { getAgent } from "../src/modules/agents/service";
import { addMember, getChannel } from "../src/modules/channels/service";
import { userHandle } from "../src/modules/control/confirm";
import { HANDLERS, type HandlerContext, RUNNER_HANDLERS } from "../src/modules/control/handlers";
import { type Principal, principalForRunner } from "../src/modules/control/principal";
import { insertRun, updateRun } from "../src/modules/runs/store";
import { type FakeRunner, startFakeRunner } from "./fakes/fake-runner";
import { connectWire, type WireClient } from "./helpers/wire";
import { createAgentMessage, createUserMessage } from "../src/modules/messages/service";
import { LIMITS } from "../src/modules/ops/limits";
import { josa } from "../src/util/josa";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { errorOf, expectOk, newAgent, newChannel, openRun, pat, recordBus } from "./helpers/control";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import {
  channelConversation,
  createRunnerAgentForTest,
  seedChannelWithAgent,
  seedConversation,
} from "./helpers/seed";

describe("제어 서비스", () => {
  let app: App;
  let owner: string;
  let ownerHandle: string;
  let mia: { id: string; token: string };
  let ada: { id: string; token: string };
  let headers: { authorization: string };
  /** 레이트 시계 — 테스트마다 1분씩 넘겨 앞 테스트의 호출이 상한을 채우지 않게 */
  let clock = 0;

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], limitClock: () => clock });
    owner = app.ownerUserId;
    ownerHandle = (await userHandle(app.db, owner)) ?? "";
    mia = await userWithRole(app, "mia", "member");
    ada = await userWithRole(app, "ada", "admin");
    ({ headers } = await login(app));
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    clock += 60_000;
  });

  const call = (principal: Parameters<App["control"]["call"]>[0], tool: string, args: unknown = {}) =>
    app.control.call(principal, tool, args);
  const controlRows = async () => app.db.select().from(approvals).where(eq(approvals.kind, "dodok_control"));

  it("처리기가 CONTROL_TOOLS 전부에 하나씩 있다", () => {
    expect(Object.keys(HANDLERS).sort()).toEqual(CONTROL_TOOLS.map((t) => t.name).sort());
    expect(Object.keys(RUNNER_HANDLERS).sort()).toEqual(RUNNER_CONTROL_TOOLS.map((t) => t.name).sort());
  });

  describe("읽기 — owner 개인 토큰", () => {
    it("list_channels·get_channel·list_agents·list_people", async () => {
      const { channel, agent } = await openRun(app, owner);
      const listed = expectOk(await call(pat(owner), "list_channels")) as { channels: Array<{ id: string }> };
      expect(listed.channels.map((c) => c.id)).toContain(channel.id);
      const got = expectOk(await call(pat(owner), "get_channel", { channelId: channel.id })) as {
        channel: { id: string };
        members: Array<{ memberId: string; handle?: string }>;
      };
      expect(got.channel.id).toBe(channel.id);
      expect(got.members.find((m) => m.memberId === agent.id)?.handle).toBe(agent.handle);
      const agents = expectOk(await call(pat(owner), "list_agents")) as { agents: Array<{ id: string }> };
      expect(agents.agents.map((a) => a.id)).toContain(agent.id);
      const people = expectOk(await call(pat(owner), "list_people")) as { people: Array<{ handle: string }> };
      expect(people.people.map((p) => p.handle)).toEqual(expect.arrayContaining(["mia", "ada"]));
    });

    it("read_messages — 멘션은 @핸들, 작성자도 핸들, 스레드는 루트 + 답글", async () => {
      const { channel, agent } = await openRun(app, owner);
      await addMember(app.db, channel.id, { memberType: "user", memberId: mia.id }, app.logger);
      const root = await createUserMessage(app.db, app.bus, {
        conversationId: await channelConversation(app.db, channel.id),
        authorId: mia.id,
        bodyMd: `@${agent.handle} 안녕 **굵게**`,
        clientMsgId: `c-${channel.id}`,
      });
      await createAgentMessage(app.db, app.bus, {
        externalId: `o-${channel.id}`,
        conversationId: await channelConversation(app.db, channel.id),
        agentId: agent.id,
        bodyMd: "답글",
        threadRootId: root.id,
      });
      const conversationId = root.conversationId;
      const page = expectOk(await call(pat(owner), "read_messages", { conversationId })) as {
        messages: Array<{ id: string; author: string; text: string; replyCount?: number }>;
      };
      const first = page.messages.find((m) => m.id === root.id);
      expect(first).toMatchObject({ author: "@mia", text: `@${agent.handle} 안녕 **굵게**`, replyCount: 1 });
      expect(root.bodyMd).toContain("<@a:"); // 저장 본문은 토큰이다 — 도구가 푼 것이다
      const thread = expectOk(
        await call(pat(owner), "read_messages", { conversationId, threadRootId: root.id }),
      ) as { messages: Array<{ author: string; text: string }> };
      expect(thread.messages.map((m) => [m.author, m.text])).toEqual([
        ["@mia", `@${agent.handle} 안녕 **굵게**`],
        [`@${agent.handle}`, "답글"],
      ]);
    });

    it("read_messages — 지운 글은 본문 자리에 「(삭제된 메시지)」 한 줄", async () => {
      const { channel } = await openRun(app, owner);
      const conversationId = await channelConversation(app.db, channel.id);
      const gone = await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: owner,
        bodyMd: "지울 비밀 글",
        clientMsgId: `del-${channel.id}`,
      });
      const res = await app.fastify.inject({ method: "DELETE", url: `/api/v1/messages/${gone.id}`, headers });
      expect(res.statusCode, res.body).toBe(200);
      const page = expectOk(await call(pat(owner), "read_messages", { conversationId })) as {
        messages: Array<{ id: string; text: string }>;
      };
      expect(page.messages.find((m) => m.id === gone.id)?.text).toBe("(삭제된 메시지)");
      expect(JSON.stringify(page)).not.toContain("지울 비밀 글");
    });

    it("read_messages — 채널에도 보낸 스레드 답글은 루트 목록에 섞지 않는다(에이전트 문맥 불변)", async () => {
      const { channel } = await openRun(app, owner);
      const conversationId = await channelConversation(app.db, channel.id);
      const root = await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: owner,
        bodyMd: "루트",
        clientMsgId: `also-root-${channel.id}`,
      });
      const also = await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: owner,
        bodyMd: "채널에도",
        clientMsgId: `also-reply-${channel.id}`,
        threadRootId: root.id,
        alsoInChannel: true,
      });
      expect(also.alsoInChannel).toBe(true);
      const page = expectOk(await call(pat(owner), "read_messages", { conversationId })) as {
        messages: Array<{ id: string }>;
      };
      expect(page.messages.map((m) => m.id)).toEqual([root.id]);
    });

    it("read_messages — 그 세션의 글만, 같은 채널의 다른 세션 글·그 세션 밖 스레드는 섞지 않는다", async () => {
      const { channel } = await openRun(app, owner);
      const here = await channelConversation(app.db, channel.id);
      const side = await seedConversation(app.db, channel.id, { title: "곁 세션" });
      const say = async (conversationId: string, bodyMd: string) =>
        createUserMessage(app.db, app.bus, {
          conversationId,
          authorId: owner,
          bodyMd,
          clientMsgId: `${conversationId}-${bodyMd}`,
        });
      const a1 = await say(here, "여기 하나");
      const b1 = await say(side, "저기 하나");
      const a2 = await say(here, "여기 둘");
      const page = expectOk(await call(pat(owner), "read_messages", { conversationId: here })) as {
        messages: Array<{ id: string }>;
      };
      expect(page.messages.map((m) => m.id)).toEqual([a1.id, a2.id]);
      const sidePage = expectOk(await call(pat(owner), "read_messages", { conversationId: side })) as {
        messages: Array<{ id: string }>;
      };
      expect(sidePage.messages.map((m) => m.id)).toEqual([b1.id]);
      // 다른 세션의 루트로 스레드를 읽으면 없는 스레드다
      expect(
        errorOf(await call(pat(owner), "read_messages", { conversationId: here, threadRootId: b1.id })),
      ).toMatchObject({ code: "NOT_FOUND" });
      // 없는 세션
      expect(
        errorOf(
          await call(pat(owner), "read_messages", { conversationId: "0199a000-0000-7000-8000-00000000dead" }),
        ),
      ).toMatchObject({ code: "NOT_FOUND" });
    });

    it("list_conversations — 그 채널의 세션만 최근 활동순, status 기본 open·closed, q 는 제목, REST 와 같은 쪽", async () => {
      const channel = await newChannel(app);
      const other = await newChannel(app);
      const at = (ms: number) => new Date(Date.UTC(2026, 9, 1) + ms);
      const old = await seedConversation(app.db, channel.id, { title: "옛 기획", createdAt: at(1_000) });
      const recent = await seedConversation(app.db, channel.id, { title: "새 기획", createdAt: at(2_000) });
      const closed = await seedConversation(app.db, channel.id, { title: "닫은 회의", createdAt: at(3_000) });
      await seedConversation(app.db, other.id, { title: "다른 채널", createdAt: at(4_000) });
      await rawSql(app.db, "UPDATE conversations SET closed_at = $1, closed_by = $2 WHERE id = $3", [
        new Date(),
        owner,
        closed,
      ]);
      const ids = async (args: object) =>
        (
          expectOk(await call(pat(owner), "list_conversations", { channelId: channel.id, ...args })) as {
            conversations: Array<{ id: string }>;
          }
        ).conversations.map((c) => c.id);
      expect(await ids({})).toEqual([recent, old]);
      expect(await ids({ status: "closed" })).toEqual([closed]);
      expect(await ids({ q: "기획" })).toEqual([recent, old]);
      expect(await ids({ q: "옛" })).toEqual([old]);
      // REST 와 같은 결과 — 같은 함수·같은 쪽
      const rest = await app.fastify.inject({
        method: "GET",
        url: `/api/v1/channels/${channel.id}/conversations`,
        headers,
      });
      expect(expectOk(await call(pat(owner), "list_conversations", { channelId: channel.id }))).toEqual(
        rest.json(),
      );
      // read_messages 가 그 id 를 받는다
      expectOk(await call(pat(owner), "read_messages", { conversationId: recent }));
    });

    it("목록에서 지운 채널은 제어 도구에도 없는 채널 — list_conversations·get_channel·list_channels 모두(비활성 항목 숨김 스펙 4.3)", async () => {
      const channel = await newChannel(app);
      expectOk(await call(pat(owner), "list_conversations", { channelId: channel.id }));
      await rawSql(app.db, "UPDATE channels SET archived_at = $1, hidden_at = $2 WHERE id = $3", [
        new Date(),
        new Date(),
        channel.id,
      ]);
      expect(errorOf(await call(pat(owner), "list_conversations", { channelId: channel.id })).code).toBe(
        "NOT_FOUND",
      );
      expect(errorOf(await call(pat(owner), "get_channel", { channelId: channel.id })).code).toBe(
        "NOT_FOUND",
      );
      const listed = expectOk(await call(pat(owner), "list_channels", { archived: true })) as {
        channels: Array<{ id: string }>;
      };
      expect(listed.channels.map((c) => c.id)).not.toContain(channel.id);
    });

    it("list_conversations — 다른 워크스페이스·없는 채널은 NOT_FOUND, 비활성 멤버는 FORBIDDEN, 시킨 사람 없는 런은 읽는다", async () => {
      const foreign = await seedChannelWithAgent(app.db, { agentHandle: "ext", channelName: "밖" });
      expect(
        errorOf(await call(pat(owner), "list_conversations", { channelId: foreign.channelId })).code,
      ).toBe("NOT_FOUND");
      expect(
        errorOf(
          await call(pat(owner), "list_conversations", { channelId: "0199a000-0000-7000-8000-00000000dead" }),
        ).code,
      ).toBe("NOT_FOUND");
      const channel = await newChannel(app);
      const gone = await userWithRole(app, "gone-conv", "member");
      expectOk(await call(pat(gone.id), "list_conversations", { channelId: channel.id }));
      await rawSql(app.db, "UPDATE memberships SET deactivated_at = $1 WHERE user_id = $2", [
        new Date(),
        gone.id,
      ]);
      expect(errorOf(await call(pat(gone.id), "list_conversations", { channelId: channel.id })).code).toBe(
        "FORBIDDEN",
      );
      const { channel: runChannel, principal } = await openRun(app, null);
      const listed = expectOk(await call(principal, "list_conversations", { channelId: runChannel.id })) as {
        conversations: Array<{ id: string }>;
      };
      expect(listed.conversations.map((c) => c.id)).toEqual([
        await channelConversation(app.db, runChannel.id),
      ]);
    });

    it("search_messages·get_run·ops_status·discover_agents", async () => {
      const { channel, run } = await openRun(app, owner);
      await createUserMessage(app.db, app.bus, {
        conversationId: await channelConversation(app.db, channel.id),
        authorId: owner,
        bodyMd: "제어검색어 하나",
        clientMsgId: `s-${channel.id}`,
      });
      const found = expectOk(await call(pat(owner), "search_messages", { q: "제어검색어" })) as {
        hits: unknown[];
      };
      expect(found.hits).toHaveLength(1);
      expect(expectOk(await call(pat(owner), "get_run", { runId: run.id }))).toMatchObject({
        run: { id: run.id, status: "tool" },
      });
      expect(expectOk(await call(pat(owner), "ops_status"))).toMatchObject({ workspaceId: app.workspaceId });
      expect(
        expectOk(
          await call(pat(owner), "discover_agents", { provider: "openclaw", gatewayId: FAKE_GATEWAY_ID }),
        ),
      ).toEqual({ agents: [{ providerAgentId: "dev", name: "dev" }, { providerAgentId: "fin" }] });
    });

    it("admin 읽기(ops_status·discover_agents)는 member 에게 FORBIDDEN — access 는 read 여도 역할은 정책 함수가 정한다(PC5)", async () => {
      expect(errorOf(await call(pat(mia.id), "ops_status"))).toEqual({
        code: "FORBIDDEN",
        message: "이 일은 admin 이상만 할 수 있습니다(현재 역할: member)",
      });
      expect(errorOf(await call(pat(mia.id), "discover_agents", { gatewayId: FAKE_GATEWAY_ID })).code).toBe(
        "FORBIDDEN",
      );
    });
  });

  describe("쓰기 — owner 개인 토큰은 카드 없이 REST 와 같은 결과·같은 버스 이벤트", () => {
    /** 같은 일을 도구와 REST 로 한 번씩 — 두 쪽의 버스 이벤트(도구만 내는 시스템 메시지·운영 사건 빼고)와 응답 키가 같아야 한다 */
    type Case = {
      tool: ControlToolName;
      setup?: () => void;
      args: () => Record<string, unknown>;
      rest: () => { method: "POST" | "PATCH" | "DELETE"; url: string; payload?: Record<string, unknown> };
    };
    const BUS: Parameters<typeof recordBus>[1] = [
      "channel.created",
      "channel.updated",
      "channel.member.changed",
      "agents.changed",
      "message.created",
      "ops.event",
    ];

    async function compare(
      c: { tool: ControlToolName; args: Record<string, unknown> },
      rest: ReturnType<Case["rest"]>,
    ) {
      const viaTool = recordBus(app, BUS);
      const result = await call(pat(owner), c.tool, c.args);
      viaTool.stop();
      const data = expectOk(result) as Record<string, unknown>;
      const viaRest = recordBus(app, BUS);
      const res = await app.fastify.inject({ ...rest, headers });
      viaRest.stop();
      expect(res.statusCode).toBeLessThan(300);
      const toolOnly = new Set(["message.created", "ops.event"]);
      expect(viaTool.seen.filter((e) => !toolOnly.has(e))).toEqual(
        viaRest.seen.filter((e) => !toolOnly.has(e)),
      );
      expect(Object.keys(data).sort()).toEqual(Object.keys(res.json() as object).sort());
      return data;
    }

    it("create_channel", async () => {
      const data = await compare(
        { tool: "create_channel", args: { name: "tool-made" } },
        { method: "POST", url: "/api/v1/channels", payload: { name: "rest-made" } },
      );
      expect(data).toMatchObject({ channel: { name: "tool-made", createdBy: owner } });
    });

    it("update_channel·set_channel_prompt·set_relay_policy·set_channel_run_limit", async () => {
      const a = await newChannel(app);
      const b = await newChannel(app);
      await compare(
        { tool: "update_channel", args: { channelId: a.id, name: "a2", topic: "t" } },
        { method: "PATCH", url: `/api/v1/channels/${b.id}`, payload: { name: "b2", topic: "t" } },
      );
      await compare(
        { tool: "set_channel_prompt", args: { channelId: a.id, prompt: "규칙" } },
        { method: "PATCH", url: `/api/v1/channels/${b.id}`, payload: { prompt: "규칙" } },
      );
      await compare(
        { tool: "set_channel_run_limit", args: { channelId: a.id, dailyRunLimit: 7 } },
        {
          method: "PATCH",
          url: `/api/v1/channels/${b.id}`,
          payload: { relayPolicy: { maxRelayTurns: 4, allowPairs: "all", dailyRunLimit: 7 } },
        },
      );
      // 릴레이 정책을 바꿔도 일일 한도는 남는다 — REST 는 통째로 바꾸므로 지금 값과 합쳐 보낸다
      await compare(
        {
          tool: "set_relay_policy",
          args: { channelId: a.id, relayPolicy: { maxRelayTurns: 2, allowPairs: "all" } },
        },
        {
          method: "PATCH",
          url: `/api/v1/channels/${b.id}`,
          payload: { relayPolicy: { maxRelayTurns: 2, allowPairs: "all", dailyRunLimit: 7 } },
        },
      );
      const after = await getChannel(app.db, a.id);
      expect(after).toMatchObject({ name: "a2", topic: "t", prompt: "규칙" });
      expect(after?.relayPolicy).toEqual({ maxRelayTurns: 2, allowPairs: "all", dailyRunLimit: 7 });
      expect(after?.relayPolicy).toEqual((await getChannel(app.db, b.id))?.relayPolicy);
      expectOk(await call(pat(owner), "set_channel_run_limit", { channelId: a.id, dailyRunLimit: null }));
      expect((await getChannel(app.db, a.id))?.relayPolicy).toEqual({ maxRelayTurns: 2, allowPairs: "all" });
    });

    it("add_channel_agent·update_channel_agent·remove_channel_agent", async () => {
      const a = await newChannel(app);
      const b = await newChannel(app);
      const agent = await newAgent(app);
      await compare(
        { tool: "add_channel_agent", args: { channelId: a.id, agentId: agent.id, aliases: ["opsx"] } },
        {
          method: "POST",
          url: `/api/v1/channels/${b.id}/members`,
          payload: { memberType: "agent", memberId: agent.id, aliases: ["opsx"] },
        },
      );
      await compare(
        { tool: "update_channel_agent", args: { channelId: a.id, agentId: agent.id, autoRespond: true } },
        {
          method: "PATCH",
          url: `/api/v1/channels/${b.id}/members/${agent.id}`,
          payload: { autoRespond: true },
        },
      );
      await compare(
        { tool: "remove_channel_agent", args: { channelId: a.id, agentId: agent.id } },
        { method: "DELETE", url: `/api/v1/channels/${b.id}/members/${agent.id}` },
      );
    });

    it("remove_channel_agent 에 사람 id 를 주면 NOT_FOUND — 사람 멤버를 빼지 않는다", async () => {
      const a = await newChannel(app, { members: [mia.id] });
      expect(
        errorOf(await call(pat(owner), "remove_channel_agent", { channelId: a.id, agentId: mia.id })).code,
      ).toBe("NOT_FOUND");
    });

    it("archive_channel·unarchive_channel", async () => {
      const a = await newChannel(app);
      const b = await newChannel(app);
      await compare(
        { tool: "archive_channel", args: { channelId: a.id } },
        { method: "POST", url: `/api/v1/channels/${b.id}/archive` },
      );
      await compare(
        { tool: "unarchive_channel", args: { channelId: a.id } },
        { method: "POST", url: `/api/v1/channels/${b.id}/unarchive` },
      );
      expect((await getChannel(app.db, a.id))?.archivedAt).toBeNull();
    });

    it("register_agent·update_agent·set_agent_enabled·archive_agent", async () => {
      const data = (await compare(
        {
          tool: "register_agent",
          args: { providerAgentId: "regtool", handle: "regtool", name: "R", gatewayId: FAKE_GATEWAY_ID },
        },
        {
          method: "POST",
          url: "/api/v1/agents",
          payload: { providerAgentId: "regrest", handle: "regrest", name: "R", gatewayId: FAKE_GATEWAY_ID },
        },
      )) as { agent: { id: string } };
      const other = await newAgent(app);
      await compare(
        { tool: "update_agent", args: { agentId: data.agent.id, name: "R2" } },
        { method: "PATCH", url: `/api/v1/agents/${other.id}`, payload: { name: "R2" } },
      );
      await compare(
        { tool: "set_agent_enabled", args: { agentId: data.agent.id, enabled: false } },
        { method: "PATCH", url: `/api/v1/agents/${other.id}`, payload: { enabled: false } },
      );
      await compare(
        { tool: "archive_agent", args: { agentId: data.agent.id } },
        { method: "DELETE", url: `/api/v1/agents/${other.id}` },
      );
    });

    it("register_agent·REST 등록은 만든 사람을 createdBy 로 남긴다 — 바깥 MCP 는 토큰 주인", async () => {
      const viaTool = expectOk(
        await call(pat(ada.id), "register_agent", {
          providerAgentId: "ownedtool",
          handle: "ownedtool",
          name: "O",
          gatewayId: FAKE_GATEWAY_ID,
        }),
      ) as { agent: { id: string; createdBy: string | null } };
      expect(viaTool.agent.createdBy).toBe(ada.id);
      expect((await getAgent(app.db, viaTool.agent.id))?.createdBy).toBe(ada.id);
      const rest = await app.fastify.inject({
        method: "POST",
        url: "/api/v1/agents",
        headers,
        payload: { providerAgentId: "ownedrest", handle: "ownedrest", name: "O", gatewayId: FAKE_GATEWAY_ID },
      });
      expect(rest.statusCode).toBe(201);
      expect(rest.json().agent.createdBy).toBe(owner);
    });

    it("register_agent 의 OpenClaw gatewayId 빠짐은 REST 와 같은 VALIDATION", async () => {
      expect(
        errorOf(
          await call(pat(owner), "register_agent", { providerAgentId: "nogw", handle: "nogw", name: "n" }),
        ),
      ).toEqual({ code: "VALIDATION", message: "gatewayId is required for OpenClaw" });
    });
  });

  describe("러너 구성은 제어 도구로 바꾸지 못한다(러너 일반화 스펙 6장)", () => {
    it("update_agent 는 러너 에이전트의 name·avatarUrl 만 — 핸들·지시·정의 필드는 VALIDATION, 채널 안 에이전트의 호출은 카드 없이 거절", async () => {
      const { agent: coder } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `ctl-runner-${clock}`,
        basePrompt: "원래 지시",
      });
      expectOk(await call(pat(owner), "update_agent", { agentId: coder.id, name: "새 이름" }));
      expectOk(
        await call(pat(owner), "update_agent", { agentId: coder.id, avatarUrl: "https://example.com/a.png" }),
      );
      for (const extra of [
        { basePrompt: "권한을 올려라" },
        { basePrompt: null },
        { handle: "renamed-runner" },
        { model: "opus" },
        { permissionMode: "acceptEdits" },
        { allowedTools: ["Bash"] },
        { name: "섞음", basePrompt: "몰래" },
      ]) {
        const error = errorOf(await call(pat(owner), "update_agent", { agentId: coder.id, ...extra }));
        expect(error.code, JSON.stringify(extra)).toBe("VALIDATION");
      }
      // 개인 토큰과 owner 가 시킨 에이전트는 한 버킷(쓰기 분당 10)이다 — 위에서 아홉 번 썼으니 분을 넘긴다
      clock += 60_000;
      const { principal } = await openRun(app, owner);
      const before = (await controlRows()).length;
      expect(
        errorOf(await call(principal, "update_agent", { agentId: coder.id, basePrompt: "권한을 올려라" }))
          .code,
      ).toBe("VALIDATION");
      expect(await controlRows()).toHaveLength(before);
      const row = await one(app.db.select().from(agents).where(eq(agents.id, coder.id)));
      expect(row).toMatchObject({ basePrompt: "원래 지시", name: "새 이름", handle: coder.handle });
      // OpenClaw 에이전트는 지금처럼 핸들·지시도
      const oc = await newAgent(app);
      expectOk(await call(pat(owner), "update_agent", { agentId: oc.id, basePrompt: "지시" }));
    });

    it("update_agent 확인 카드 요약 — basePrompt 는 웹과 같은 이름: OpenClaw 「메모」, 러너 「지시」(web-ui 보고 :726·:889)", async () => {
      const ctx = { db: app.db, workspaceId: app.workspaceId } as HandlerContext;
      const oc = await newAgent(app);
      expect(await HANDLERS.update_agent.summary?.(ctx, { agentId: oc.id, basePrompt: "새 메모" })).toBe(
        "메모: 새 메모",
      );
      expect(await HANDLERS.update_agent.summary?.(ctx, { agentId: oc.id, basePrompt: null })).toBe(
        "메모: (삭제)",
      );
      // 러너 에이전트의 basePrompt 는 check 가 카드 전에 VALIDATION 으로 막는다 — 요약은 그 앞을 지나도 같은 이름을 쓴다
      const { agent: coder } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `ctl-runner-sum-${clock}`,
      });
      expect(await HANDLERS.update_agent.summary?.(ctx, { agentId: coder.id, basePrompt: "새 지시" })).toBe(
        "지시: 새 지시",
      );
    });

    it("discover_agents 에 gatewayId 가 없으면 무엇이 필요하고 어디서 보는지 말한다", async () => {
      const { code, message } = errorOf(await call(pat(owner), "discover_agents", {}));
      expect(code).toBe("VALIDATION");
      expect(message).toContain("gatewayId");
      expect(message).toContain("list_agents");
    });

    it("register_agent·discover_agents 는 OpenClaw 만 — provider runner 는 VALIDATION", async () => {
      const { projectId } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `ctl-proj-${clock}`,
      });
      for (const args of [
        { provider: "runner", providerAgentId: "sneak", handle: "sneak", name: "S" },
        { provider: "runner", runnerProjectId: projectId, program: "claude", handle: "sneak2", name: "S" },
      ])
        expect(errorOf(await call(pat(owner), "register_agent", args)).code).toBe("VALIDATION");
      expect(errorOf(await call(pat(owner), "discover_agents", { provider: "runner" })).code).toBe(
        "VALIDATION",
      );
      expect(await one(app.db.select().from(agents).where(eq(agents.handle, "sneak2")))).toBeUndefined();
    });

    it("list_agents 의 러너 에이전트 정의(runnerAgent)는 주체의 역할이 admin 이상일 때만 — 채널 안 에이전트는 시킨 사람의 역할, 시킨 사람 없는 런은 빠진다 [태스크 4 리뷰 L2]", async () => {
      const { agent: coder } = await createRunnerAgentForTest(app.db, {
        workspaceId: app.workspaceId,
        handle: `ctl-def-${clock}`,
        disallowedTools: ["Bash"],
      });
      const definitionFor = async (principal: Parameters<typeof call>[0]) => {
        const listed = expectOk(await call(principal, "list_agents")) as {
          agents: Array<{ id: string; runnerAgent?: { disallowedTools: string[] } }>;
        };
        const found = listed.agents.find((a) => a.id === coder.id);
        expect(found).toBeDefined();
        return found?.runnerAgent;
      };
      expect(await definitionFor(pat(ada.id))).toMatchObject({ disallowedTools: ["Bash"] });
      expect(await definitionFor(pat(owner))).toMatchObject({ disallowedTools: ["Bash"] });
      expect(await definitionFor(pat(mia.id))).toBeUndefined();
      expect(await definitionFor((await openRun(app, ada.id)).principal)).toMatchObject({
        disallowedTools: ["Bash"],
      });
      expect(await definitionFor((await openRun(app, mia.id)).principal)).toBeUndefined();
      expect(await definitionFor((await openRun(app, null)).principal)).toBeUndefined();
    });
  });

  describe("역할 — 같은 REST 정책 함수로 그때 읽는다", () => {
    it("member 개인 토큰: set_channel_prompt FORBIDDEN, update_channel(이름) 성공", async () => {
      const channel = await newChannel(app);
      expect(
        errorOf(await call(pat(mia.id), "set_channel_prompt", { channelId: channel.id, prompt: "x" })),
      ).toEqual({
        code: "FORBIDDEN",
        message: "이 일은 admin 이상만 할 수 있습니다(현재 역할: member)",
      });
      expectOk(await call(pat(mia.id), "update_channel", { channelId: channel.id, name: "mia-renamed" }));
      expect((await getChannel(app.db, channel.id))?.name).toBe("mia-renamed");
      expect((await getChannel(app.db, channel.id))?.prompt).toBeUndefined();
    });

    it("member 는 에이전트를 별칭만으로 넣을 수 있다 — 파싱이 채운 기본값(autoRespond)을 세지 않는다", async () => {
      const channel = await newChannel(app);
      const agent = await newAgent(app);
      expectOk(
        await call(pat(mia.id), "add_channel_agent", {
          channelId: channel.id,
          agentId: agent.id,
          aliases: ["al"],
        }),
      );
      const other = await newAgent(app);
      expect(
        errorOf(
          await call(pat(mia.id), "add_channel_agent", {
            channelId: channel.id,
            agentId: other.id,
            autoRespond: true,
          }),
        ).code,
      ).toBe("FORBIDDEN");
    });

    it("비활성 멤버의 개인 토큰 — 어떤 도구도 FORBIDDEN", async () => {
      const gone = await userWithRole(app, "gone", "member");
      await rawSql(app.db, "UPDATE memberships SET deactivated_at = $1 WHERE user_id = $2", [
        new Date(),
        gone.id,
      ]);
      expect(errorOf(await call(pat(gone.id), "list_channels")).code).toBe("FORBIDDEN");
    });
  });

  describe("보관한 채널 — 확인 카드 전에 미리 거절", () => {
    it("update_channel 은 CHANNEL_ARCHIVED(에이전트 주체도 카드 없이), unarchive_channel 은 받는다", async () => {
      const { channel, principal } = await openRun(app, owner);
      expectOk(await call(pat(owner), "archive_channel", { channelId: channel.id }));
      const before = (await controlRows()).length;
      expect(
        errorOf(await call(principal, "update_channel", { channelId: channel.id, name: "x" })).code,
      ).toBe("CHANNEL_ARCHIVED");
      expect(
        errorOf(await call(pat(owner), "update_channel", { channelId: channel.id, name: "x" })).code,
      ).toBe("CHANNEL_ARCHIVED");
      expect(errorOf(await call(pat(owner), "archive_channel", { channelId: channel.id })).code).toBe(
        "CHANNEL_ARCHIVED",
      );
      expect(await controlRows()).toHaveLength(before);
      expectOk(await call(pat(owner), "unarchive_channel", { channelId: channel.id }));
      expect((await getChannel(app.db, channel.id))?.archivedAt).toBeNull();
    });

    it("member 의 archive_channel 은 FORBIDDEN", async () => {
      const channel = await newChannel(app);
      expect(errorOf(await call(pat(mia.id), "archive_channel", { channelId: channel.id })).code).toBe(
        "FORBIDDEN",
      );
    });
  });

  describe("보관한 에이전트 — update_agent 는 확인 카드 전에 미리 거절", () => {
    it("update_agent 는 AGENT_ARCHIVED(에이전트 주체도 카드 없이), 바뀌지 않는다", async () => {
      const target = await newAgent(app);
      expectOk(await call(pat(owner), "archive_agent", { agentId: target.id }));
      const { principal } = await openRun(app, owner);
      const before = (await controlRows()).length;
      expect(errorOf(await call(pat(owner), "update_agent", { agentId: target.id, name: "되살림" }))).toEqual(
        {
          code: "AGENT_ARCHIVED",
          message: "삭제된 에이전트입니다",
        },
      );
      expect(
        errorOf(await call(principal, "update_agent", { agentId: target.id, name: "되살림" })).code,
      ).toBe("AGENT_ARCHIVED");
      expect(await controlRows()).toHaveLength(before);
      expect((await one(app.db.select().from(agents).where(eq(agents.id, target.id))))?.name).toBe(
        target.name,
      );
    });
  });

  describe("그 런을 시킨 사람", () => {
    it("시킨 사람 없음(자동화 사슬) — 쓰기 FORBIDDEN 「사람이 요청한 실행에서만…」, 읽기는 된다", async () => {
      const { channel, principal } = await openRun(app, null);
      expect(errorOf(await call(principal, "update_channel", { channelId: channel.id, name: "x" }))).toEqual({
        code: "FORBIDDEN",
        message: "사람이 요청한 실행에서만 변경할 수 있습니다",
      });
      expectOk(await call(principal, "get_channel", { channelId: channel.id }));
      expect((await controlRows()).filter((r) => r.runId === principal.runId)).toHaveLength(0);
    });

    it("Review Focus 1 — mia(member)가 시킨 런의 set_channel_prompt 는 카드 없이 FORBIDDEN, 시킨 사람을 밝힌다", async () => {
      const { channel, principal } = await openRun(app, mia.id);
      const result = await call(principal, "set_channel_prompt", { channelId: channel.id, prompt: "몰래" });
      expect(errorOf(result)).toEqual({
        code: "FORBIDDEN",
        message: "이 일은 admin 이상만 할 수 있습니다(요청한 사람: @mia, member)",
      });
      expect((await controlRows()).filter((r) => r.runId === principal.runId)).toHaveLength(0);
      expect((await getChannel(app.db, channel.id))?.prompt).toBeUndefined();
    });
  });

  describe("쓰기 뒤 — 운영 사건 control_change·시스템 메시지", () => {
    it("개인 토큰: 「@owner 가 MCP 로 …」, 사건 detail 에 바꾼 값(프롬프트 원문)이 없다", async () => {
      const channel = await newChannel(app);
      // 대화가 정해지지 않은 제어 메시지는 그 채널의 열린 세션에 남는다(채널 세션 계획 판정 PS3) — 세션 하나를 연다
      await channelConversation(app.db, channel.id);
      const secret = "아주-비밀스러운-프롬프트-원문";
      expectOk(await call(pat(owner), "set_channel_prompt", { channelId: channel.id, prompt: secret }));
      const notice = (
        await app.db
          .select()
          .from(messages)
          .where(and(eq(messages.channelId, channel.id), eq(messages.kind, "system")))
      ).at(-1);
      expect(notice?.bodyMd).toBe(
        `@${ownerHandle} ${josa(ownerHandle, "이", "가")} MCP 로 채널 프롬프트를 변경했습니다`,
      );
      const event = await one(
        app.db
          .select()
          .from(opsEvents)
          .where(
            and(
              eq(opsEvents.kind, "control_change"),
              eq(opsEvents.key, `control:set_channel_prompt:${owner}`),
            ),
          ),
      );
      expect(event?.detail).toEqual({
        userId: owner,
        via: "pat",
        agentId: null,
        tool: "set_channel_prompt",
        channelId: channel.id,
        targetAgentId: null,
      });
      expect(JSON.stringify(event)).not.toContain(secret);
    });

    it("개인 토큰(바깥 /mcp — 런 없음): 그 채널의 최근 열린 세션에 남고, 열린 세션이 없으면 메시지 없이 운영 사건만", async () => {
      const notices = async (conversationId: string) =>
        app.db
          .select()
          .from(messages)
          .where(and(eq(messages.conversationId, conversationId), eq(messages.kind, "system")));
      const channel = await newChannel(app);
      const older = await seedConversation(app.db, channel.id, { createdAt: new Date(Date.now() - 60_000) });
      const recent = await seedConversation(app.db, channel.id);
      expectOk(await call(pat(owner), "update_channel", { channelId: channel.id, name: "mcp-새" }));
      expect(await notices(recent)).toHaveLength(1);
      expect(await notices(older)).toHaveLength(0);

      const empty = await newChannel(app);
      expectOk(await call(pat(owner), "update_channel", { channelId: empty.id, name: "mcp-빈" }));
      expect(await app.db.select().from(messages).where(eq(messages.channelId, empty.id))).toEqual([]);
      expect(
        (
          await one(
            app.db
              .select()
              .from(opsEvents)
              .where(
                and(
                  eq(opsEvents.kind, "control_change"),
                  eq(opsEvents.key, `control:update_channel:${owner}`),
                ),
              ),
          )
        )?.detail,
      ).toMatchObject({ channelId: empty.id });
    });

    it("에이전트 쓰기의 사건 detail 에 agentId·targetAgentId, 채널이 없는 도구는 시스템 메시지 없음", async () => {
      const target = await newAgent(app);
      expectOk(
        await call(pat(owner), "update_agent", { agentId: target.id, basePrompt: "비밀-기본-프롬프트" }),
      );
      const event = await one(
        app.db
          .select()
          .from(opsEvents)
          .where(
            and(eq(opsEvents.kind, "control_change"), eq(opsEvents.key, `control:update_agent:${owner}`)),
          ),
      );
      expect(event?.detail).toEqual({
        userId: owner,
        via: "pat",
        agentId: null,
        tool: "update_agent",
        channelId: null,
        targetAgentId: target.id,
      });
      expect(JSON.stringify(event)).not.toContain("비밀-기본-프롬프트");
    });

    it("읽기는 사건을 남기지 않는다", async () => {
      const before = await app.db.select().from(opsEvents).where(eq(opsEvents.kind, "control_change"));
      expectOk(await call(pat(owner), "list_agents"));
      expect(await app.db.select().from(opsEvents).where(eq(opsEvents.kind, "control_change"))).toEqual(
        before,
      );
    });
  });

  describe("입력·도구 이름", () => {
    it("입력 틀림은 VALIDATION(모르는 키 포함), 모르는 도구는 NOT_FOUND", async () => {
      const channel = await newChannel(app);
      expect(errorOf(await call(pat(owner), "update_channel", { channelId: "nope" })).code).toBe(
        "VALIDATION",
      );
      expect(
        errorOf(await call(pat(owner), "update_channel", { channelId: channel.id, prompt: "섞어 보냄" }))
          .code,
      ).toBe("VALIDATION");
      expect(errorOf(await call(pat(owner), "post_message", {}))).toEqual({
        code: "NOT_FOUND",
        message: "unknown tool: post_message",
      });
    });
  });

  describe("레이트 — 사람마다", () => {
    it(`분당 ${LIMITS.controlPerMin + 1}번째 호출은 RATE_LIMITED`, async () => {
      const rate = await userWithRole(app, "rater", "member");
      for (let i = 0; i < LIMITS.controlPerMin; i++) expectOk(await call(pat(rate.id), "list_agents"));
      expect(errorOf(await call(pat(rate.id), "list_agents")).code).toBe("RATE_LIMITED");
      // 다른 주체는 따로 센다
      expectOk(await call(pat(ada.id), "list_agents"));
    });

    it("같은 사람의 개인 토큰과 그 사람이 시킨 에이전트들은 한 버킷 — 시킨 사람 없는 사슬은 에이전트마다 따로", async () => {
      const rate = await userWithRole(app, "rater2", "member");
      const first = (await openRun(app, rate.id)).principal;
      const second = (await openRun(app, rate.id)).principal;
      const half = Math.floor(LIMITS.controlPerMin / 2);
      for (let i = 0; i < half; i++) expectOk(await call(pat(rate.id), "list_agents"));
      for (let i = half; i < LIMITS.controlPerMin; i++) expectOk(await call(first, "list_agents"));
      expect(errorOf(await call(second, "list_agents")).code).toBe("RATE_LIMITED");
      expect(errorOf(await call(pat(rate.id), "list_agents")).code).toBe("RATE_LIMITED");
      // 자동화 사슬(시킨 사람 없음)은 사람 버킷에 들지 않는다
      expectOk(await call((await openRun(app, null)).principal, "list_agents"));
    });

    it(`쓰기 ${LIMITS.controlWritePerMin + 1}번째는 RATE_LIMITED`, async () => {
      const writer = await userWithRole(app, "writer", "member");
      const channel = await newChannel(app);
      for (let i = 0; i < LIMITS.controlWritePerMin; i++)
        expectOk(await call(pat(writer.id), "update_channel", { channelId: channel.id, name: `w${i}` }));
      expect(
        errorOf(await call(pat(writer.id), "update_channel", { channelId: channel.id, name: "over" })).code,
      ).toBe("RATE_LIMITED");
      expectOk(await call(pat(writer.id), "list_agents"));
    });
  });
});

/**
 * 서브세션 도구(서브세션 계획 Task 6) — access agent: 채널 안 에이전트 런만, 확인 카드 없음. 바깥 주체에는 모르는 도구와 같다(입력 파싱·
 * 레이트보다 먼저)
 */
describe("서브세션 도구", () => {
  let app: App;
  let owner: string;
  let clock = 2_000_000_000;

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], limitClock: () => clock });
    owner = app.ownerUserId;
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    clock += 60_000;
  });

  const call = (principal: Principal, tool: string, args: unknown = {}) =>
    app.control.call(principal, tool, args);
  const controlRows = async () => app.db.select().from(approvals).where(eq(approvals.kind, "dodok_control"));

  /** 위임자 런 하나와 같은 채널의 다른 에이전트 하나 */
  async function delegator(requestedBy: string | null = owner) {
    const opened = await openRun(app, requestedBy);
    const target = await newAgent(app);
    await addMember(app.db, opened.channel.id, { memberType: "agent", memberId: target.id }, app.logger);
    return { ...opened, target };
  }

  it("open_subsessions from an agent run opens without a confirmation card", async () => {
    const { run, principal, target } = await delegator();
    const before = (await controlRows()).length;
    const data = expectOk(
      await call(principal, "open_subsessions", {
        targets: [{ handle: target.handle, brief: "검토해 줘", title: "검토" }],
      }),
    ) as {
      anchorMessageId: string;
      subsessions: Array<{ handle: string; conversationId: string; title: string }>;
      blocked: Array<{ handle: string; reason: string }>;
    };
    expect(await controlRows()).toHaveLength(before);
    expect(data.subsessions).toEqual([
      { handle: target.handle, conversationId: expect.any(String), title: "검토" },
    ]);
    expect(data.blocked).toEqual([]);
    expect(Object.keys(data).sort()).toEqual(["anchorMessageId", "blocked", "subsessions"]);
    const child = await one(
      app.db
        .select()
        .from(conversations)
        .where(eq(conversations.id, data.subsessions[0]?.conversationId ?? "")),
    );
    expect(child).toMatchObject({
      parentConversationId: run.conversationId,
      originMessageId: data.anchorMessageId,
    });
  });

  it("blocked targets come back by handle and reason", async () => {
    const { principal, target } = await delegator();
    const data = expectOk(
      await call(principal, "open_subsessions", {
        targets: [
          { handle: target.handle, brief: "하나" },
          { handle: "nobody-here", brief: "둘" },
        ],
      }),
    ) as { blocked: Array<{ handle: string; reason: string }> };
    expect(data.blocked).toEqual([{ handle: "nobody-here", reason: "not_member" }]);
  });

  it("a personal token sees the agent tools as unknown — before input parsing and rate limits", async () => {
    expect(errorOf(await call(pat(owner), "open_subsessions", {}))).toMatchObject({ code: "NOT_FOUND" });
    expect(errorOf(await call(pat(owner), "close_subsession", { result: "끝" }))).toMatchObject({
      code: "NOT_FOUND",
    });
    // 레이트 버킷을 세지 않는다 — 상한을 넘게 불러도 다음 읽기는 통과한다
    for (let i = 0; i < LIMITS.controlPerMin + 5; i++) await call(pat(owner), "open_subsessions", {});
    expectOk(await call(pat(owner), "list_people"));
  });

  it("an agent run without a requester cannot open", async () => {
    const { principal, target } = await delegator(null);
    expect(
      errorOf(
        await call(principal, "open_subsessions", { targets: [{ handle: target.handle, brief: "x" }] }),
      ),
    ).toMatchObject({ code: "FORBIDDEN" });
  });

  it("close_subsession outside a subsession is VALIDATION, inside reserves the close", async () => {
    const { principal, target, channel } = await delegator();
    expect(errorOf(await call(principal, "close_subsession", { result: "끝" }))).toMatchObject({
      code: "VALIDATION",
    });

    const opened = expectOk(
      await call(principal, "open_subsessions", { targets: [{ handle: target.handle, brief: "검토해 줘" }] }),
    ) as { subsessions: Array<{ conversationId: string }> };
    const sub = opened.subsessions[0]?.conversationId as string;
    const inside = await openRun(app, owner, { channel, agent: target, conversationId: sub });
    const before = (await controlRows()).length;
    expect(expectOk(await call(inside.principal, "close_subsession", { result: "다 봤어요" }))).toEqual({
      closing: true,
      conversationId: sub,
      openDescendants: 0,
    });
    expect(await controlRows()).toHaveLength(before);
    const row = await one(app.db.select().from(conversations).where(eq(conversations.id, sub)));
    expect(row).toMatchObject({ closePendingRunId: inside.run.id, resultText: "다 봤어요" });
  });
});

/**
 * 「이 러너 설정 제어」(러너 봇 2부 스펙 T7~T10·T14·T16, Review Focus 3·4) — 실제 러너 어댑터 + 가짜 러너 둘. 러너 경로의 주체만, 켠 봇만,
 * 그 런의 러너만. 쓰기는 확인 카드
 */
describe("러너 제어 도구", () => {
  let app: App;
  let owner: string;
  let ownerToken: string;
  let clock = 1_000_000_000;
  const runners: FakeRunner[] = [];
  const sockets: WireClient[] = [];
  const CAPS = [
    "threads",
    "interrupt",
    "approvals",
    "attachments",
    "worktrees",
    "bots",
    "botMcp",
    "runnerControl",
    "remoteUpdate",
  ];
  const DEF = { purpose: "러너 돌보미", watches: "", does: "", reports: "" };
  let latest = "9.9.9";

  beforeAll(async () => {
    app = await bootTestApp(
      {},
      {
        adapters: [new FakeAdapter()],
        runnerAdapter: true,
        limitClock: () => clock,
        latestRunner: { get: async () => latest, peek: () => ({ value: latest, fresh: true }) },
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = app.ownerUserId;
    ({ token: ownerToken } = await login(app));
  });
  beforeEach(() => {
    clock += 60_000;
  });
  afterEach(() => {
    for (const s of sockets.splice(0)) s.close();
  });
  afterAll(async () => {
    for (const r of runners.splice(0)) r.close();
    await app.close();
  });

  const inject = (method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
    app.fastify.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      ...(payload === undefined ? {} : { payload }),
    });
  /** 러너 하나 — 토큰 발급(REST) + 가짜 러너 접속 */
  const runnerWith = async (label: string, caps = CAPS) => {
    const res = await inject("POST", "/setup/runner-tokens", { label });
    const issued = IssueRunnerTokenResult.parse(res.json());
    const fake = await startFakeRunner({ url: app.url, token: issued.token, hello: { capabilities: caps } });
    runners.push(fake);
    await vi.waitFor(async () => {
      const res = await inject("GET", "/runners");
      const row = (res.json() as { runners: Array<{ id: string; connected: boolean }> }).runners.find(
        (r) => r.id === issued.record.id,
      );
      expect(row?.connected).toBe(true);
    });
    return { id: issued.record.id, fake };
  };
  /** 그 러너의 봇과 그 봇의 열린 런(러너 연결) — 주체는 실제 러너 경로(principalForRunner)와 같다 */
  const botRun = async (tokenId: string, opts: { builtin?: boolean; requestedBy?: string | null } = {}) => {
    const { agent } = await createRunnerAgentForTest(app.db, {
      workspaceId: app.workspaceId,
      handle: `rb${++seq}`,
      runnerTokenId: tokenId,
      bot: { ...DEF, ...(opts.builtin === false ? {} : { builtinTools: ["runnerControl"] }) },
    });
    return runOn(tokenId, agent, opts.requestedBy === undefined ? owner : opts.requestedBy);
  };
  const runOn = async (
    tokenId: string,
    agent: { id: string; providerAgentId: string },
    requestedBy: string | null,
  ) => {
    const channel = await newChannel(app);
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const conversationId = await channelConversation(app.db, channel.id);
    const queued = await insertRun(app.db, {
      channelId: channel.id,
      conversationId,
      agentId: agent.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `agent:${agent.providerAgentId}:dodok:channel:${conversationId}`,
      connectionId: tokenId,
      requestedBy,
      createdAt: new Date(),
    });
    const run = await updateRun(app.db, queued.id, { status: "tool", startedAt: new Date() });
    const principal = await principalForRunner(app.db, tokenId, run.id);
    if (!principal) throw new Error("no principal");
    return { agent, run, principal, channel };
  };
  let seq = 0;
  const pendingCard = async (runId: string) => {
    let id: string | undefined;
    await vi.waitFor(async () => {
      id = (
        await one(
          app.db
            .select({ id: approvals.id, status: approvals.status })
            .from(approvals)
            .where(
              and(
                eq(approvals.runId, runId),
                eq(approvals.kind, "dodok_control"),
                eq(approvals.status, "pending"),
              ),
            ),
        )
      )?.id;
      expect(id).toBeDefined();
    });
    return id!;
  };
  const allow = async (runId: string) => {
    const socket = await connectWire(app, ownerToken);
    sockets.push(socket);
    await socket.emitWithAck("approval.resolve", {
      approvalId: await pendingCard(runId),
      decision: "allow-once",
    } as never);
  };
  const cards = async (runId: string) =>
    app.db
      .select()
      .from(approvals)
      .where(and(eq(approvals.runId, runId), eq(approvals.kind, "dodok_control")));
  /** 쓰기 — 카드를 허용하고 결과를 받는다 */
  const write = async (p: Principal, runId: string, tool: string, args: object) => {
    const result = app.control.call(p, tool, args);
    await allow(runId);
    return result;
  };
  const project = async (tokenId: string, relPath: string) => {
    const res = await inject("POST", `/runners/${tokenId}/projects`, { rootId: "src", relPath });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { project: { id: string } }).project;
  };

  it("켠 봇의 러너 경로에서만 — `/mcp`·켜지 않은 봇·프로젝트 에이전트·브리지에는 모르는 도구", async () => {
    const a = await runnerWith("ctl-a");
    const on = await botRun(a.id);
    expect(expectOk(await app.control.call(on.principal, "runner_status", {}))).toMatchObject({
      runner: { id: a.id, label: "ctl-a", connected: true },
    });
    const off = await botRun(a.id, { builtin: false });
    expect(errorOf(await app.control.call(off.principal, "runner_status", {}))).toMatchObject({
      code: "NOT_FOUND",
    });
    expect(errorOf(await app.control.call(pat(owner), "runner_status", {}))).toMatchObject({
      code: "NOT_FOUND",
    });
    const { agent: plain } = await createRunnerAgentForTest(app.db, {
      workspaceId: app.workspaceId,
      handle: `rp${++seq}`,
      runnerTokenId: a.id,
    });
    expect(
      errorOf(await app.control.call((await runOn(a.id, plain, owner)).principal, "runner_status", {})),
    ).toMatchObject({
      code: "NOT_FOUND",
    });
    // 러너 토큰 없는 같은 봇 주체(브리지 흉내)
    const { runnerTokenId: _, ...bridgeLike } = on.principal;
    expect(errorOf(await app.control.call(bridgeLike, "runner_status", {}))).toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("목록은 그 러너 것만, 다른 러너의 프로젝트·에이전트 id 는 NOT_FOUND(카드 없이), 자기 자신 고치기는 거절 [Review Focus 3]", async () => {
    const a = await runnerWith("ctl-a2");
    const b = await runnerWith("ctl-b2");
    const mine = await project(a.id, "mine");
    const theirs = await project(b.id, "theirs");
    const on = await botRun(a.id);
    const listed = expectOk(await app.control.call(on.principal, "list_runner_projects", {})) as {
      projects: Array<{ id: string }>;
    };
    expect(listed.projects.map((p) => p.id)).toEqual([mine.id]);
    expect(
      errorOf(
        await app.control.call(on.principal, "update_runner_project", { projectId: theirs.id, label: "x" }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
    expect(
      errorOf(await app.control.call(on.principal, "archive_runner_project", { projectId: theirs.id })),
    ).toMatchObject({ code: "NOT_FOUND" });
    expect(
      errorOf(
        await app.control.call(on.principal, "add_runner_worktree", { projectId: theirs.id, label: "w" }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
    const other = await botRun(b.id);
    expect(
      errorOf(
        await app.control.call(on.principal, "set_agent_session_defaults", {
          agentId: other.agent.id,
          sessionDefaults: { model: "opus" },
        }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
    expect(
      errorOf(
        await app.control.call(on.principal, "create_runner_agent", {
          handle: `x${++seq}`,
          name: "x",
          program: "claude",
          runnerProjectId: theirs.id,
        }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
    expect(
      errorOf(
        await app.control.call(on.principal, "set_agent_session_defaults", {
          agentId: on.agent.id,
          sessionDefaults: { model: "opus" },
        }),
      ),
    ).toMatchObject({ code: "FORBIDDEN" });
    expect(await cards(on.run.id)).toEqual([]);
    // 그 러너의 에이전트 목록에는 다른 러너의 봇이 없다
    const agentsListed = expectOk(await app.control.call(on.principal, "list_runner_agents", {})) as {
      agents: Array<{ id: string }>;
    };
    expect(agentsListed.agents.map((x) => x.id)).toContain(on.agent.id);
    expect(agentsListed.agents.map((x) => x.id)).not.toContain(other.agent.id);
  });

  it("쓰기는 확인 카드 뒤 — 프로젝트 더하기·이름 바꾸기·다른 에이전트 시작값·봇 만들기", async () => {
    const a = await runnerWith("ctl-a3");
    const on = await botRun(a.id);
    const added = expectOk(
      await write(on.principal, on.run.id, "create_runner_project", { rootId: "src", relPath: "via-bot" }),
    ) as { project: { id: string; runnerId: string; relPath: string } };
    expect(added.project).toMatchObject({ runnerId: a.id, relPath: "via-bot" });
    expect((await cards(on.run.id)).at(-1)).toMatchObject({
      status: "allowed",
      toolName: "create_runner_project",
    });
    expect((await cards(on.run.id)).at(-1)?.title).toContain("러너 프로젝트(src/via-bot)를 추가하려 합니다");
    const renamed = expectOk(
      await write(on.principal, on.run.id, "update_runner_project", {
        projectId: added.project.id,
        label: "새 이름",
      }),
    ) as { project: { label: string } };
    expect(renamed.project.label).toBe("새 이름");
    const sibling = await botRun(a.id, { builtin: false });
    const patched = expectOk(
      await write(on.principal, on.run.id, "set_agent_session_defaults", {
        agentId: sibling.agent.id,
        sessionDefaults: { model: "opus", effort: "high" },
      }),
    ) as { agent: { sessionDefaults?: unknown } };
    expect(patched.agent.sessionDefaults).toMatchObject({ model: "opus", effort: "high" });
    const created = expectOk(
      await write(on.principal, on.run.id, "create_runner_agent", {
        handle: `nb${++seq}`,
        name: "새 봇",
        program: "claude",
        bot: { purpose: "새 봇", watches: "", does: "", reports: "" },
      }),
    ) as {
      agent: { id: string; runner?: { tokenId: string; bot?: boolean }; runnerAgent?: { bot?: object } };
    };
    expect(created.agent.runner).toMatchObject({ tokenId: a.id, bot: true });
    expect(created.agent.runnerAgent?.bot).toEqual({ purpose: "새 봇", watches: "", does: "", reports: "" });
  });

  it("확인 카드가 떠 있는 사이 「이 러너 설정 제어」를 끄면 허용해도 FORBIDDEN — 쓰기는 나가지 않는다(T7)", async () => {
    const a = await runnerWith("ctl-off");
    const mine = await project(a.id, "stay");
    const on = await botRun(a.id);
    const pending = app.control.call(on.principal, "update_runner_project", {
      projectId: mine.id,
      label: "바뀌면 안 됨",
    });
    await pendingCard(on.run.id);
    await app.db.update(agents).set({ runnerBot: DEF }).where(eq(agents.id, on.agent.id));
    await allow(on.run.id);
    expect(errorOf(await pending)).toMatchObject({ code: "FORBIDDEN" });
    const listed = (await inject("GET", `/runners/${a.id}/projects`)).json() as {
      projects: Array<{ id: string; label: string }>;
    };
    const kept = listed.projects.find((p) => p.id === mine.id);
    expect(kept).toBeDefined();
    expect(kept?.label).not.toBe("바뀌면 안 됨");
  });

  it("자동화 사슬(requested_by null)은 쓰기 거절 — 카드도 없다", async () => {
    const a = await runnerWith("ctl-a4");
    const auto = await botRun(a.id, { requestedBy: null });
    expect(
      errorOf(
        await app.control.call(auto.principal, "create_runner_project", { rootId: "src", relPath: "auto" }),
      ),
    ).toMatchObject({ code: "FORBIDDEN" });
    expect(errorOf(await app.control.call(auto.principal, "request_runner_update", {}))).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await cards(auto.run.id)).toEqual([]);
  });

  it("list_runner_agents 에 MCP 헤더 값 원문이 없다 [Review Focus 2]", async () => {
    const a = await runnerWith("ctl-a5");
    const on = await botRun(a.id);
    await createRunnerAgentForTest(app.db, {
      workspaceId: app.workspaceId,
      handle: `mcp${++seq}`,
      runnerTokenId: a.id,
      bot: {
        ...DEF,
        mcpServers: { gh: { type: "http", url: "https://x.example/mcp", headers: { A: "RAW_SECRET" } } },
      },
    });
    const listed = await app.control.call(on.principal, "list_runner_agents", {});
    expect(JSON.stringify(expectOk(listed))).not.toContain("RAW_SECRET");
    expect(JSON.stringify(expectOk(await app.control.call(pat(owner), "list_agents", {})))).not.toContain(
      "RAW_SECRET",
    );
  });

  it("request_runner_update — 카드 → 「예약됨」, 런이 남으면 안 나가고 마지막 런이 끝나면 한 번, 웹 단추도 같은 줄이라 끊지 않는다 [Review Focus 4]", async () => {
    const a = await runnerWith("ctl-a6");
    const on = await botRun(a.id);
    const other = await botRun(a.id, { builtin: false });
    const result = expectOk(await write(on.principal, on.run.id, "request_runner_update", {}));
    expect(result).toEqual({
      message: "예약됨 — 이 러너의 런이 모두 끝나면 업데이트합니다",
      targetVersion: "9.9.9",
    });
    const summary = async () =>
      (
        (await inject("GET", "/runners")).json() as { runners: Array<{ id: string; updateQueued?: unknown }> }
      ).runners.find((r) => r.id === a.id);
    expect((await summary())?.updateQueued).toEqual({ requestedAt: expect.any(String) });
    // 실행이 도는 동안에는 웹에서 눌러도 보내지 않는다
    const web = await inject("POST", `/runners/${a.id}/update`);
    expect([web.statusCode, web.json()]).toEqual([202, { update: null }]);
    expect(a.fake.updateRequests).toHaveLength(0);
    expect((await summary())?.updateQueued).not.toBeNull();

    // 오케스트레이터 순서 그대로 — onRunEnded 뒤 같은 틱에 종료 쓰기
    const end = async (runId: string) => {
      await app.db.section(async () => {
        await app.control.onRunEnded(runId);
        await updateRun(app.db, runId, { status: "done", endedAt: new Date() });
      });
    };
    await end(on.run.id);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(a.fake.updateRequests).toHaveLength(0);
    await end(other.run.id);
    await vi.waitFor(() => expect(a.fake.updateRequests).toHaveLength(1));
    expect(a.fake.updateRequests[0]).toEqual({ version: "9.9.9" });
    expect((await summary())?.updateQueued).toBeNull();
  });

  it("업데이트 대기 취소 — DELETE 뒤에는 런이 끝나도 나가지 않는다, 없으면 404", async () => {
    const a = await runnerWith("ctl-a7");
    const on = await botRun(a.id);
    expectOk(await write(on.principal, on.run.id, "request_runner_update", {}));
    expect((await inject("DELETE", `/runners/${a.id}/update-queue`)).statusCode).toBe(204);
    expect((await inject("DELETE", `/runners/${a.id}/update-queue`)).statusCode).toBe(404);
    await app.db.section(async () => {
      await app.control.onRunEnded(on.run.id);
      await updateRun(app.db, on.run.id, { status: "done", endedAt: new Date() });
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(a.fake.updateRequests).toEqual([]);
  });

  it("request_runner_update — 원격 업데이트가 없는 러너·이미 최신이면 거절", async () => {
    const old = await runnerWith(
      "ctl-old",
      CAPS.filter((c) => c !== "remoteUpdate"),
    );
    const onOld = await botRun(old.id);
    expect(errorOf(await app.control.call(onOld.principal, "request_runner_update", {}))).toMatchObject({
      code: "CONFLICT",
    });
    expect(await cards(onOld.run.id)).toEqual([]);
    const fresh = await runnerWith("ctl-fresh");
    const onFresh = await botRun(fresh.id);
    latest = "0.0.0-fake";
    try {
      expect(
        errorOf(await write(onFresh.principal, onFresh.run.id, "request_runner_update", {})),
      ).toMatchObject({
        code: "CONFLICT",
      });
    } finally {
      latest = "9.9.9";
    }
  });
});
