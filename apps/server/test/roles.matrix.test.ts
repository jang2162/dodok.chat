import { one } from "../src/db/client";
import { mapAsync } from "../src/async";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderApproval } from "@dodok/openclaw-adapter";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  apiErrorOfProblem,
  type Agent,
  type Channel,
  type ControlResult,
  DEFAULT_RUNNER_SETTINGS,
  type Message,
  READ_MESSAGES_LINKED_NOTICE,
  type SearchResult,
  type TeamRole,
  type UnreadSnapshot,
  WIRE_PROTOCOL,
} from "@dodok/shared";
import { and, eq, sql } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { getRunnerSettings } from "../src/modules/runners/settings";
import type { Principal } from "../src/modules/control/principal";
import {
  agents,
  boardItems,
  boardProjects,
  channelMembers,
  channels,
  componentInteractions,
  conversations,
  memberships,
  messageReactions,
  messages,
  runnerProjects,
  runnerTokens,
  runs,
  users,
} from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { insertAutomation } from "../src/modules/automations/store";
import { insertDelegation } from "../src/modules/delegations/store";
import { issueWebhookToken } from "../src/modules/automations/tokens";
import * as approvalStore from "../src/modules/approvals/store";
import {
  addMember,
  type ChannelRecord,
  createChannel,
  setSessionManager,
} from "../src/modules/channels/service";
import { insertInvite } from "../src/modules/conversations/invited-agents";
import { insertSubsession } from "../src/modules/subsessions/store";
import { createGateway } from "../src/modules/gateways/service";
import { createProject } from "../src/modules/runners/projects";
import { issueRunnerToken, revokeRunnerToken } from "../src/modules/runners/tokens";
import { createAgentMessage, createUserMessage } from "../src/modules/messages/service";
import { createTriggerLookups } from "../src/modules/push/service";
import { insertRun } from "../src/modules/runs/store";
import { targetsForApproval } from "../src/modules/push/triggers";
import { issueBridgeToken, revokeBridgeToken } from "../src/modules/setup/tokens";
import { newSurface } from "../src/modules/surfaces/service";
import { issuePersonalToken, verifyPersonalToken } from "../src/modules/tokens/service";
import { avatarsDirOf, bootTestApp, login, noExternalTransport, userWithRole } from "./helpers/app";
import { expectOk, openRun as openControlRun, pat } from "./helpers/control";
import { FAKE_CLAUDE_PROGRAM, type FakeRunner, startFakeRunner } from "./fakes/fake-runner";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { makePng } from "./helpers/png";
import { DEPLOY } from "./helpers/surfaces";
import { connectWire, openWire, recordEvents, waitFor, type WireClient } from "./helpers/wire";
import {
  channelConversation,
  createDirectChannelForTest,
  createDmChannelForTest,
  createRunnerAgentForTest,
  seedConversation,
} from "./helpers/seed";

// 역할 매트릭스(팀 스펙 2장 표) — owner·admin·member 세 세션으로 경로마다 허용·거부를 본다.
// 거부는 REST 403 FORBIDDEN·wire ack FORBIDDEN, membership 이 없는 세션은 어디서나 401

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Case = {
  name: string;
  min: TeamRole;
  /** 허용일 때의 상태 코드 */
  ok: number;
  /** 역할마다 새 대상을 만든다 — 허용된 요청이 상태를 바꿔도 다음 역할의 요청이 같은 조건에서 돈다 */
  request: () => Promise<{ method: Method; url: string; payload?: object }>;
};

const ROLES: TeamRole[] = ["member", "admin", "owner"];
const RANK: Record<TeamRole, number> = { member: 0, admin: 1, owner: 2 };

describe("역할 매트릭스(스펙 2장)", () => {
  let app: App;
  let adapter: FakeAdapter;
  const tokens = {} as Record<TeamRole, string>;
  const ids = {} as Record<TeamRole, string>;
  const sockets: WireClient[] = [];
  const fakeRunners: FakeRunner[] = [];
  /** 붙은 가짜 러너 둘의 토큰 id — [0] 에 프로젝트를 만들고 [1] 로 옮긴다 */
  const runnerIds: string[] = [];
  let wideRunnerId = "";
  let n = 0;

  beforeAll(async () => {
    adapter = new FakeAdapter();
    app = await bootTestApp(
      {},
      {
        adapters: [adapter],
        runnerAdapter: true,
        pushTransports: { apns: noExternalTransport("apns"), fcm: noExternalTransport("fcm") },
        // 제어 레이트는 사람마다 한 버킷이다 — 매트릭스는 한 사람이 개인 토큰·여러 에이전트로 한 분 안에 많이 부른다(레이트는
        // control.service.test 가 잰다)
        limits: { controlPerMin: 10_000, controlWritePerMin: 10_000, uploadPerMin: 10_000 },
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    // 「러너」 탭 경로가 붙은 러너에 묻는다 — 프로젝트는 runnerA 에 만들고 옮기기는 runnerB 로
    for (const label of ["matrix-a", "matrix-b"] as const) {
      const issued = await issueRunnerToken(app.db, app.workspaceId, label, null);
      fakeRunners.push(
        await startFakeRunner({
          url: app.url,
          token: issued.token,
          // 워크트리 만들기가 묻는 능력(워크트리 스펙 5.2) — 나무가 없으면 worktree.* 는 언제나 ok
          hello: { capabilities: ["threads", "interrupt", "approvals", "attachments", "worktrees", "bots"] },
        }),
      );
      runnerIds.push(issued.record.id);
    }
    // 권한 상한을 bypassPermissions 까지 연 러너 — auto·bypassPermissions 를 고르는 줄이 쓴다
    const wide = await issueRunnerToken(app.db, app.workspaceId, "matrix-wide", null);
    fakeRunners.push(
      await startFakeRunner({
        url: app.url,
        token: wide.token,
        hello: {
          programs: [
            {
              ...FAKE_CLAUDE_PROGRAM,
              ceiling: { maxPermissionMode: "bypassPermissions", allowedToolsCeiling: null },
            },
          ],
        },
      }),
    );
    wideRunnerId = wide.record.id;
    tokens.owner = (await login(app)).token;
    ids.owner = app.ownerUserId;
    for (const role of ["admin", "member"] as const) {
      const user = await userWithRole(app, `role-${role}`, role);
      tokens[role] = user.token;
      ids[role] = user.id;
    }
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });
  afterAll(async () => {
    for (const runner of fakeRunners.splice(0)) runner.close();
    await app.close();
  });

  const call = (token: string | undefined, req: { method: Method; url: string; payload?: object }) =>
    app.fastify.inject({
      method: req.method,
      url: req.url,
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      ...(req.payload === undefined ? {} : { payload: req.payload }),
    });

  const newAgent = async (): Promise<Agent> =>
    createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: `ag${++n}`,
      handle: `ag${n}`,
      name: `ag${n}`,
    });
  const runnerA = () => runnerIds[0] ?? "";
  const newRunnerProject = async (
    extra: { isGit?: boolean; parentProjectId?: string; branch?: string } = {},
  ) =>
    createProject(app.db, {
      workspaceId: app.workspaceId,
      runnerTokenId: runnerA(),
      rootId: "src",
      relPath: `matrix-${++n}`,
      ...extra,
    });
  /** 붙지 않은 새 러너 토큰 — 폐기·다시 발급이 붙은 러너를 끊지 않게 */
  const newRunnerToken = async () =>
    (await issueRunnerToken(app.db, app.workspaceId, `t${++n}`, null)).record.id;
  const newGateway = async (): Promise<string> =>
    (
      await createGateway(
        app.db,
        app.workspaceId,
        { name: `gw${++n}`, url: "ws://127.0.0.1:1", token: "t" },
        { userId: app.ownerUserId, role: "owner" },
      )
    ).id;
  const newChannel = async (): Promise<ChannelRecord> =>
    createChannel(app.db, { workspaceId: app.workspaceId, createdBy: app.ownerUserId, name: `role-${++n}` });
  /** 에이전트가 들어간 채널 */
  const channelWithAgent = async () => {
    const channel = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    return { channel, agent };
  };
  /** member 역할의 사람 — request() 가 동기라 Better Auth 사용자 없이 우리 행만 넣는다(세션 지우기는 없는 사용자에도 된다) */
  const newMember = async (deactivatedAt: Date | null): Promise<string> => {
    const id = uuid();
    await app.db.insert(users).values({
      id,
      workspaceId: app.workspaceId,
      handle: `mem${++n}`,
      displayName: `mem${n}`,
      authProvider: "local",
      createdAt: new Date(),
    });
    await app.db
      .insert(memberships)
      .values({ id: uuid(), workspaceId: app.workspaceId, userId: id, role: "member", deactivatedAt });
    return id;
  };
  /** 새 채널을 겨눈 자동화 — 웹훅이면 토큰 해시도 넣는다 */
  const newAutomation = async (kind: "schedule" | "webhook"): Promise<string> => {
    const token = issueWebhookToken();
    return (
      await insertAutomation(app.db, {
        id: uuid(),
        workspaceId: app.workspaceId,
        name: `auto${++n}`,
        channelId: (await newChannel()).id,
        kind,
        bodyMd: "점검",
        enabled: true,
        ...(kind === "schedule"
          ? { scheduleJson: { repeat: "daily" as const, time: "09:00" } }
          : { tokenHash: token.hash, tokenPrefix: token.prefix }),
        createdBy: app.ownerUserId,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    ).id;
  };
  /** owner 가 만든 세션과 그 루트 메시지 */
  const ownerConversation = async () => {
    const channel = await newChannel();
    const conversationId = await seedConversation(app.db, channel.id);
    const root = await createUserMessage(app.db, app.bus, {
      conversationId,
      authorId: app.ownerUserId,
      bodyMd: "루트",
      clientMsgId: `root-${++n}`,
    });
    return { channel, conversationId, root };
  };
  /** owner 세션에 모으는 중 위임 하나(마감 없음) — 위임 글 id. 「지금까지로 정리」 경로 */
  const newDelegation = async () => {
    const { channel, conversationId } = await ownerConversation();
    const agent = await newAgent();
    const run = async (relayDepth: number, rootMessageId: string) =>
      insertRun(app.db, {
        channelId: channel.id,
        conversationId,
        agentId: agent.id,
        triggerKind: relayDepth === 0 ? "mention" : "relay",
        rootMessageId,
        relayDepth,
        sessionKey: `k:${++n}`,
        createdAt: new Date(),
      });
    const delegator = await run(0, uuid());
    const m = await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId: agent.id,
      runId: delegator.id,
      externalId: uuid(),
      bodyMd: "맡김",
    });
    await insertDelegation(
      app.db,
      {
        id: m.id,
        channelId: channel.id,
        conversationId,
        threadRootId: null,
        delegatorAgentId: agent.id,
        delegatorRunId: delegator.id,
        deadlineAt: null,
        createdAt: new Date(),
      },
      [{ position: 0, agentId: agent.id, runId: (await run(1, m.id)).id, blockedReason: null }],
    );
    return m.id;
  };
  /** 러너 에이전트가 든 채널의 대화 — 세션 설정 경로(러너 runnerA 는 주인이 없다 — 누구도 그 연결의 주인이 아니다) */
  const runnerConversation = async (runnerTokenId = runnerA()) => {
    const channel = await newChannel();
    const { agent } = await createRunnerAgentForTest(app.db, {
      workspaceId: app.workspaceId,
      handle: `rn${++n}`,
      runnerTokenId,
    });
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    return { conversationId: await seedConversation(app.db, channel.id), agentId: agent.id };
  };
  const channelRow = async (id: string) => one(app.db.select().from(channels).where(eq(channels.id, id)));
  /** 에이전트가 들어간 새 채널의 에이전트 답 하나 */
  const agentAnswer = async () => {
    const { channel, agent } = await channelWithAgent();
    return createAgentMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      agentId: agent.id,
      bodyMd: "답",
      externalId: `answer-${++n}`,
    });
  };
  const reactionsOf = async (messageId: string) =>
    app.db
      .select({ userId: messageReactions.userId, emoji: messageReactions.emoji })
      .from(messageReactions)
      .where(eq(messageReactions.messageId, messageId));
  const agentMemberRow = async (channelId: string, agentId: string) =>
    one(
      app.db
        .select()
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberId, agentId))),
    );
  const setRole = async (userId: string, role: TeamRole | "guest") =>
    app.db
      .update(memberships)
      .set({ role })
      .where(and(eq(memberships.workspaceId, app.workspaceId), eq(memberships.userId, userId)));

  const CASES: Case[] = [
    {
      name: "GET /agents",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/agents" }),
    },
    {
      name: "POST /agents",
      min: "admin",
      ok: 201,
      request: async () => {
        const handle = `new${++n}`;
        return {
          method: "POST",
          url: "/api/v1/agents",
          payload: { providerAgentId: handle, handle, name: handle, gatewayId: FAKE_GATEWAY_ID },
        };
      },
    },
    {
      name: "PATCH /agents/:id",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PATCH",
        url: `/api/v1/agents/${(await newAgent()).id}`,
        payload: { name: "바뀐 이름" },
      }),
    },
    // 에이전트 아바타(프로필 스펙 3.6) — 에이전트 수정과 같은 판정
    {
      name: "PUT /agents/:id/avatar",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PUT",
        url: `/api/v1/agents/${(await newAgent()).id}/avatar`,
        payload: makePng(64, 64),
      }),
    },
    {
      name: "DELETE /agents/:id/avatar",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "DELETE", url: `/api/v1/agents/${(await newAgent()).id}/avatar` }),
    },
    {
      name: "DELETE /agents/:id",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "DELETE", url: `/api/v1/agents/${(await newAgent()).id}` }),
    },
    {
      name: "POST /agents/:id/restore",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "POST", url: `/api/v1/agents/${(await newAgent()).id}/restore` }),
    },
    {
      name: "GET /agents/discover",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: `/api/v1/agents/discover?gatewayId=${FAKE_GATEWAY_ID}` }),
    },
    {
      name: "POST /agents {provider: runner}",
      min: "admin",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: "/api/v1/agents",
        payload: {
          provider: "runner",
          runnerProjectId: (await newRunnerProject()).id,
          program: "claude",
          handle: `run${++n}`,
          name: "러너 에이전트",
          permissionMode: "acceptEdits",
        },
      }),
    },
    {
      name: "POST /agents {provider: runner, bot} (러너 봇)",
      min: "admin",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: "/api/v1/agents",
        payload: {
          provider: "runner",
          runnerTokenId: runnerA(),
          bot: { purpose: "리뷰", watches: "", does: "", reports: "" },
          program: "claude",
          handle: `bot${++n}`,
          name: "봇",
        },
      }),
    },
    {
      name: "PATCH /agents/:id {bot} (러너 봇)",
      min: "admin",
      ok: 200,
      request: async () => {
        const agent = await createAgent(app.db, {
          workspaceId: app.workspaceId,
          provider: "runner",
          runnerTokenId: runnerA(),
          bot: { purpose: "리뷰", watches: "", does: "", reports: "" },
          program: "claude",
          handle: `bpa${++n}`,
          name: "봇",
        });
        return {
          method: "PATCH",
          url: `/api/v1/agents/${agent.id}`,
          payload: { bot: { purpose: "릴리스", watches: "", does: "", reports: "" } },
        };
      },
    },
    {
      name: "PATCH /agents/:id {permissionMode} (러너 에이전트)",
      min: "admin",
      ok: 200,
      request: async () => {
        const project = await newRunnerProject();
        const agent = await createAgent(app.db, {
          workspaceId: app.workspaceId,
          provider: "runner",
          runnerProjectId: project.id,
          program: "claude",
          handle: `rpa${++n}`,
          name: "러너",
        });
        return { method: "PATCH", url: `/api/v1/agents/${agent.id}`, payload: { permissionMode: "plan" } };
      },
    },
    {
      name: "GET /runners",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/runners" }),
    },
    {
      name: "GET /runners/:id/fs",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: `/api/v1/runners/${runnerA()}/fs?rootId=src` }),
    },
    // 앱의 러너 설정(러너 설정 앱 스펙 「권한」) — 그 러너의 주인·admin 이상. PUT 은 지금 버전을 baseVersion 으로 실어 판정을 지나면 200
    {
      name: "GET /runners/:id/settings",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: `/api/v1/runners/${runnerA()}/settings` }),
    },
    {
      name: "PUT /runners/:id/settings",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PUT",
        url: `/api/v1/runners/${runnerA()}/settings`,
        payload: {
          settings: DEFAULT_RUNNER_SETTINGS,
          baseVersion: (await getRunnerSettings(app.db, runnerA()))?.version ?? 0,
        },
      }),
    },
    // 루트 경로 확인 — 같은 판정, 매트릭스 러너는 붙지 않아 판정을 지나면 { ok: null } 200
    {
      name: "POST /runners/:id/path-check",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/runners/${runnerA()}/path-check`,
        payload: { path: "~/work" },
      }),
    },
    // 원격 업데이트(원격 업데이트 스펙 U7) — 그 러너의 주인·admin 이상. 매트릭스 러너는 능력 remoteUpdate 가 없어 판정을 지나면 409
    {
      name: "POST /runners/:id/update",
      min: "admin",
      ok: 409,
      request: async () => ({ method: "POST", url: `/api/v1/runners/${runnerA()}/update` }),
    },
    // 원격 다시 시작(러너 다시 시작 스펙 4.3) — 같은 정책. 매트릭스 러너는 능력 remoteRestart 가 없어 판정을 지나면 409
    {
      name: "POST /runners/:id/restart",
      min: "admin",
      ok: 409,
      request: async () => ({ method: "POST", url: `/api/v1/runners/${runnerA()}/restart` }),
    },
    // 모델 목록 새로고침 — 매트릭스 러너는 능력 modelsRefresh 가 없어 판정을 지나면 409
    {
      name: "POST /runners/:id/models/refresh",
      min: "admin",
      ok: 409,
      request: async () => ({
        method: "POST",
        url: `/api/v1/orgs/default/runners/${runnerA()}/models/refresh`,
      }),
    },
    {
      name: "POST /agents/:id/models/refresh",
      min: "member",
      ok: 409,
      request: async () => ({
        method: "POST",
        url: `/api/v1/orgs/default/agents/${(await runnerConversation()).agentId}/models/refresh`,
      }),
    },
    // 업데이트 대기 취소(러너 봇 2부 스펙 T16) — 같은 정책. 대기가 없으면 판정을 지나 404
    {
      name: "DELETE /runners/:id/update-queue",
      min: "admin",
      ok: 404,
      request: async () => ({ method: "DELETE", url: `/api/v1/runners/${runnerA()}/update-queue` }),
    },
    {
      name: "GET /runners/:id/projects",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: `/api/v1/runners/${runnerA()}/projects` }),
    },
    {
      name: "POST /runners/:id/projects",
      min: "admin",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: `/api/v1/runners/${runnerA()}/projects`,
        payload: { rootId: "src", relPath: `added-${++n}` },
      }),
    },
    {
      name: "PATCH /runner-projects/:id",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PATCH",
        url: `/api/v1/runner-projects/${(await newRunnerProject()).id}`,
        payload: { label: "새 라벨" },
      }),
    },
    {
      name: "POST /runner-projects/:id/archive",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/runner-projects/${(await newRunnerProject()).id}/archive`,
      }),
    },
    {
      name: "POST /runner-projects/:id/worktrees",
      min: "admin",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: `/api/v1/runner-projects/${(await newRunnerProject({ isGit: true })).id}/worktrees`,
        payload: { label: `wt-${++n}` },
      }),
    },
    {
      name: "POST /runner-projects/:id/archive {keepFolder} (워크트리)",
      min: "admin",
      ok: 200,
      request: async () => {
        const parent = await newRunnerProject({ isGit: true });
        const wt = await newRunnerProject({ parentProjectId: parent.id, branch: `dodok/m${n}` });
        return {
          method: "POST",
          url: `/api/v1/runner-projects/${wt.id}/archive`,
          payload: { keepFolder: true },
        };
      },
    },
    {
      name: "POST /runner-projects/:id/check",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/runner-projects/${(await newRunnerProject()).id}/check`,
      }),
    },
    {
      name: "POST /runner-projects/:id/move",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/runner-projects/${(await newRunnerProject()).id}/move`,
        payload: { runnerId: runnerIds[1] },
      }),
    },
    {
      name: "GET /setup/runner-tokens",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/setup/runner-tokens" }),
    },
    {
      name: "POST /setup/runner-tokens",
      min: "member",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: "/api/v1/setup/runner-tokens",
        payload: { label: `m${++n}` },
      }),
    },
    {
      name: "POST /setup/runner-tokens/:id/reissue",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/setup/runner-tokens/${await newRunnerToken()}/reissue`,
      }),
    },
    {
      name: "DELETE /setup/runner-tokens/:id",
      min: "admin",
      ok: 204,
      request: async () => ({
        method: "DELETE",
        url: `/api/v1/setup/runner-tokens/${await newRunnerToken()}`,
      }),
    },
    {
      name: "PUT /agents/:id/gateway",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PUT",
        url: `/api/v1/agents/${(await newAgent()).id}/gateway`,
        payload: { gatewayId: await newGateway() },
      }),
    },
    ...(
      [
        ["{name}", "member", {}],
        ["{name, topic}", "member", { topic: "설명" }],
        ["{name, prompt}", "admin", { prompt: "새 프롬프트" }],
        ["{name, relayPolicy}", "admin", { relayPolicy: { maxRelayTurns: 2, allowPairs: "all" } }],
        ["{name, visibility}", "member", { visibility: "public" }],
      ] as const
    ).map(([label, min, extra]): Case => ({
      name: `POST /channels ${label}`,
      min,
      ok: 201,
      request: async () => ({
        method: "POST",
        url: "/api/v1/channels",
        payload: { name: `c${++n}`, ...extra },
      }),
    })),
    ...(
      [
        ["{name}", "member", { name: "새 이름" }],
        ["{topic}", "member", { topic: "새 설명" }],
        ["{name, topic}", "member", { name: "새 이름", topic: null }],
        ["{prompt}", "admin", { prompt: "새 프롬프트" }],
        ["{relayPolicy}", "admin", { relayPolicy: { maxRelayTurns: 2, allowPairs: "all" } }],
        ["{visibility}", "admin", { visibility: "public" }],
        ["{sessionPolicy}", "admin", { sessionPolicy: { create: "managers" } }],
      ] as const
    ).map(([label, min, payload]): Case => ({
      name: `PATCH /channels/:id ${label}`,
      min,
      ok: 200,
      request: async () => ({ method: "PATCH", url: `/api/v1/channels/${(await newChannel()).id}`, payload }),
    })),
    ...(
      [
        ["{aliases}", "member", { aliases: ["bot"] }],
        ["{promptOverride}", "admin", { promptOverride: "따로" }],
        ["{autoRespond}", "admin", { autoRespond: true }],
      ] as const
    ).map(([label, min, extra]): Case => ({
      name: `POST /channels/:id/members agent ${label}`,
      min,
      ok: 201,
      request: async () => ({
        method: "POST",
        url: `/api/v1/channels/${(await newChannel()).id}/members`,
        payload: { memberType: "agent", memberId: (await newAgent()).id, ...extra },
      }),
    })),
    // 사람 멤버는 누구나 넣는다(authorizeChannelMemberAdd 의 사람 갈래) — 채널은 owner 가 만든 새 것이라 admin 은 아직 멤버가 아니다
    {
      name: "POST /channels/:id/members user",
      min: "member",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: `/api/v1/channels/${(await newChannel()).id}/members`,
        payload: { memberType: "user", memberId: ids.admin },
      }),
    },
    {
      name: "POST /channels/:id/members agent (필드 없음)",
      min: "member",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: `/api/v1/channels/${(await newChannel()).id}/members`,
        payload: { memberType: "agent", memberId: (await newAgent()).id },
      }),
    },
    ...(
      [
        ["{aliases}", "member", { aliases: ["bot"] }],
        ["{promptOverride}", "admin", { promptOverride: "따로" }],
        ["{autoRespond}", "admin", { autoRespond: true }],
      ] as const
    ).map(([label, min, payload]): Case => ({
      name: `PATCH /channels/:id/members/:memberId ${label}`,
      min,
      ok: 200,
      request: async () => {
        const { channel, agent } = await channelWithAgent();
        return { method: "PATCH", url: `/api/v1/channels/${channel.id}/members/${agent.id}`, payload };
      },
    })),
    {
      name: "DELETE /channels/:id/members/:memberId",
      min: "member",
      ok: 200,
      request: async () => {
        const { channel, agent } = await channelWithAgent();
        return { method: "DELETE", url: `/api/v1/channels/${channel.id}/members/${agent.id}` };
      },
    },
    {
      name: "GET /channels?archived=1",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/channels?archived=1" }),
    },
    {
      name: "POST /channels/:id/archive",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "POST", url: `/api/v1/channels/${(await newChannel()).id}/archive` }),
    },
    {
      name: "POST /channels/:id/unarchive",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "POST", url: `/api/v1/channels/${(await newChannel()).id}/unarchive` }),
    },
    {
      name: "GET /channels/:id/conversations",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/channels/${(await ownerConversation()).channel.id}/conversations`,
      }),
    },
    // 세션 고정과 그룹(세션 그룹 스펙 G2) — 그 채널을 읽을 수 있는 누구나, 자기 배치만
    {
      name: "GET /channels/:id/session-layout",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/channels/${(await ownerConversation()).channel.id}/session-layout`,
      }),
    },
    {
      name: "PUT /channels/:id/session-layout",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "PUT",
        url: `/api/v1/channels/${(await ownerConversation()).channel.id}/session-layout`,
        payload: { pinned: [], groups: [] },
      }),
    },
    {
      name: "GET /conversations/:id",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/conversations/${(await ownerConversation()).conversationId}`,
      }),
    },
    // 서브세션(서브세션 계획 Task 7) — 열기는 세션 정책(기본 누구나), 닫기는 만든 사람·세션 관리자·admin 이상(사람이 owner 로 연 것)
    {
      name: "POST /conversations/:id/subsessions",
      min: "member",
      ok: 201,
      request: async () => {
        const { channel, agent } = await channelWithAgent();
        return {
          method: "POST",
          url: `/api/v1/conversations/${await seedConversation(app.db, channel.id)}/subsessions`,
          payload: { targets: [{ agentId: agent.id, brief: "봐 줘" }] },
        };
      },
    },
    {
      name: "POST /conversations/:id/close-subsession",
      min: "admin",
      ok: 200,
      request: async () => {
        const { channel, agent } = await channelWithAgent();
        const sub = uuid();
        await insertSubsession(app.db, {
          id: sub,
          channelId: channel.id,
          parentConversationId: await seedConversation(app.db, channel.id),
          originMessageId: uuid(),
          depth: 1,
          brief: "봐 줘",
          title: "검토",
          createdBy: { type: "user", id: app.ownerUserId },
          agents: [{ agentId: agent.id, role: "delegatee" }],
          createdAt: new Date(),
        });
        return {
          method: "POST",
          url: `/api/v1/conversations/${sub}/close-subsession`,
          payload: { result: "끝" },
        };
      },
    },
    {
      name: "GET /conversations/:id/messages",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/conversations/${(await ownerConversation()).conversationId}/messages`,
      }),
    },
    {
      name: "GET /conversations/:id/threads/:rootId/messages",
      min: "member",
      ok: 200,
      request: async () => {
        const { conversationId, root } = await ownerConversation();
        return { method: "GET", url: `/api/v1/conversations/${conversationId}/threads/${root.id}/messages` };
      },
    },
    {
      name: "GET /messages/:id",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/messages/${(await ownerConversation()).root.id}`,
      }),
    },
    // 「지금까지로 정리」(서브세션 스펙) — 그 위임 대화에 쓸 수 있는 사람
    {
      name: "POST /delegations/:id/gather-now",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/delegations/${await newDelegation()}/gather-now`,
      }),
    },
    // 러너 에이전트의 세션 설정(세션 설정 스펙 S2) — default 이하는 누구나, acceptEdits 는 러너 주인·admin 이상
    {
      name: "GET /conversations/:id/agent-settings",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/conversations/${(await runnerConversation()).conversationId}/agent-settings`,
      }),
    },
    {
      name: "GET /channels/:id/agent-ceilings",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/channels/${(await newChannel()).id}/agent-ceilings`,
      }),
    },
    // 에이전트 명령 목록(에이전트 명령 스펙 5.2) — 그 대화(채널)를 읽을 수 있는 누구나
    {
      name: "GET /conversations/:id/agent-commands",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/conversations/${(await runnerConversation()).conversationId}/agent-commands`,
      }),
    },
    {
      name: "GET /channels/:id/agent-commands",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/channels/${(await newChannel()).id}/agent-commands`,
      }),
    },
    {
      name: "PATCH /conversations/:id/agent-settings/:agentId {model,effort,permissionMode default}",
      min: "member",
      ok: 200,
      request: async () => {
        const { conversationId, agentId } = await runnerConversation();
        return {
          method: "PATCH",
          url: `/api/v1/conversations/${conversationId}/agent-settings/${agentId}`,
          payload: { model: "opus", effort: "high", permissionMode: "default" },
        };
      },
    },
    {
      name: "PATCH /conversations/:id/agent-settings/:agentId {permissionMode acceptEdits}",
      min: "admin",
      ok: 200,
      request: async () => {
        const { conversationId, agentId } = await runnerConversation();
        return {
          method: "PATCH",
          url: `/api/v1/conversations/${conversationId}/agent-settings/${agentId}`,
          payload: { permissionMode: "acceptEdits" },
        };
      },
    },
    // 상한이 연 auto·bypassPermissions 도 acceptEdits 와 같은 규칙(채널 UI·권한 모드 스펙 1장)
    ...(["auto", "bypassPermissions"] as const).map((permissionMode): Case => ({
      name: `PATCH /conversations/:id/agent-settings/:agentId {permissionMode ${permissionMode}}`,
      min: "admin",
      ok: 200,
      request: async () => {
        const { conversationId, agentId } = await runnerConversation(wideRunnerId);
        return {
          method: "PATCH" as const,
          url: `/api/v1/conversations/${conversationId}/agent-settings/${agentId}`,
          payload: { permissionMode },
        };
      },
    })),
    // 세션에 에이전트 초대(세션 에이전트 초대 스펙 I3) — 채널에 에이전트를 넣고 빼는 판정과 같다(지금은 누구나)
    {
      name: "GET /conversations/:id/agents",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "GET",
        url: `/api/v1/conversations/${(await ownerConversation()).conversationId}/agents`,
      }),
    },
    {
      name: "POST /conversations/:id/agents",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/conversations/${(await ownerConversation()).conversationId}/agents`,
        payload: { agentId: (await newAgent()).id },
      }),
    },
    {
      name: "DELETE /conversations/:id/agents/:agentId",
      min: "member",
      ok: 200,
      request: async () => {
        const { conversationId } = await ownerConversation();
        const agent = await newAgent();
        await insertInvite(app.db, { conversationId, agentId: agent.id, invitedBy: app.ownerUserId });
        return { method: "DELETE", url: `/api/v1/conversations/${conversationId}/agents/${agent.id}` };
      },
    },
    // 남(owner)이 만든 세션 — member 는 만든 사람·세션 관리자가 아니라 거절, 자기 세션은 conversations.routes.test.ts
    ...(
      [
        ["{title} (남의 세션)", { title: "바뀐 제목" }],
        ["{closed} (남의 세션)", { closed: true }],
      ] as const
    ).map(([label, payload]): Case => ({
      name: `PATCH /conversations/:id ${label}`,
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PATCH",
        url: `/api/v1/conversations/${(await ownerConversation()).conversationId}`,
        payload,
      }),
    })),
    {
      name: "PUT /channels/:id/session-managers/:userId",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PUT",
        url: `/api/v1/channels/${(await newChannel()).id}/session-managers/${await newMember(null)}`,
      }),
    },
    {
      name: "DELETE /channels/:id/session-managers/:userId",
      min: "admin",
      ok: 200,
      request: async () => {
        const channel = await newChannel();
        const userId = await newMember(null);
        await setSessionManager(app.db, channel.id, userId, true);
        return { method: "DELETE", url: `/api/v1/channels/${channel.id}/session-managers/${userId}` };
      },
    },
    {
      name: "GET /ops/status",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/ops/status" }),
    },
    {
      name: "GET /ops/events",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/ops/events" }),
    },
    {
      name: "PATCH /ops/settings",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PATCH",
        url: "/api/v1/ops/settings",
        payload: { dailyRunLimit: 300 },
      }),
    },
    {
      name: "GET /connections",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/connections" }),
    },
    {
      name: "GET /setup/status",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/setup/status" }),
    },
    // Gateway·브리지 토큰 — 만들기는 member, 관리는 주인·admin, 승인은 admin(연결 탭 통합 스펙 5.2·5.4). 아래 관리 줄의 대상은
    // owner 의 Gateway 라 member 에게는 남의 것이다
    {
      name: "GET /gateways",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/gateways" }),
    },
    {
      name: "POST /gateways",
      min: "member",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: "/api/v1/gateways",
        payload: { name: `gw${++n}`, url: "ws://127.0.0.1:1", token: "t" },
      }),
    },
    {
      name: "POST /gateways/:id/approve",
      min: "admin",
      ok: 200,
      request: async () => {
        // member 가 만든 승인 대기 Gateway — 본문에 지금 주소
        const pending = await createGateway(
          app.db,
          app.workspaceId,
          { name: `gw${++n}`, url: "ws://127.0.0.1:1", token: "t" },
          { userId: await newMember(null), role: "member" },
        );
        return {
          method: "POST",
          url: `/api/v1/gateways/${pending.id}/approve`,
          payload: { url: pending.url },
        };
      },
    },
    {
      name: "PATCH /gateways/:id",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PATCH",
        url: `/api/v1/gateways/${await newGateway()}`,
        payload: { name: `gw${++n}` },
      }),
    },
    {
      name: "DELETE /gateways/:id",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "DELETE", url: `/api/v1/gateways/${await newGateway()}` }),
    },
    // 플러그인 원격 업데이트(U6·U7) — 그 Gateway 의 주인·admin 이상. 새 Gateway 에는 플러그인이 없어 판정을 지나면 503
    {
      name: "GET /gateways/:id/update",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: `/api/v1/gateways/${await newGateway()}/update` }),
    },
    {
      name: "POST /gateways/:id/update",
      min: "admin",
      ok: 503,
      request: async () => ({ method: "POST", url: `/api/v1/gateways/${await newGateway()}/update` }),
    },
    // 업데이트 한꺼번에 — 관리하는 연결만. 목록은 멤버면 누구나 부르고 자기 것만 받는다(updates.routes.test)
    {
      name: "GET /updates",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/orgs/default/updates" }),
    },
    {
      name: "POST /updates",
      min: "admin",
      ok: 202,
      request: async () => ({
        method: "POST",
        url: "/api/v1/orgs/default/updates",
        payload: { items: [{ kind: "runner", id: runnerA() }] },
      }),
    },
    {
      name: "POST /updates/resume",
      min: "admin",
      ok: 204,
      request: async () => ({
        method: "POST",
        url: "/api/v1/orgs/default/updates/resume",
        payload: { items: [{ kind: "gateway", id: await newGateway() }] },
      }),
    },
    {
      name: "DELETE /updates/:kind/:id",
      min: "admin",
      ok: 404,
      request: async () => ({
        method: "DELETE",
        url: `/api/v1/orgs/default/updates/gateway/${await newGateway()}`,
      }),
    },
    {
      name: "GET /gateways/:id/bridge-tokens",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: `/api/v1/gateways/${await newGateway()}/bridge-tokens` }),
    },
    {
      name: "POST /gateways/:id/bridge-tokens",
      min: "admin",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: `/api/v1/gateways/${await newGateway()}/bridge-tokens`,
        payload: { label: "x" },
      }),
    },
    {
      name: "DELETE /gateways/:id/bridge-tokens/:tokenId",
      min: "admin",
      ok: 204,
      request: async () => {
        const gatewayId = await newGateway();
        const { record } = await issueBridgeToken(app.db, app.workspaceId, gatewayId, "x");
        return { method: "DELETE", url: `/api/v1/gateways/${gatewayId}/bridge-tokens/${record.id}` };
      },
    },
    // 읽지 않음(읽지 않음 스펙 「권한」 장) — 누구나, 자기 것만. wire conversation.read 는 reads 통합 테스트가 본다
    {
      name: "GET /me/unread",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/me/unread" }),
    },
    // 사람 DM·그룹 DM(사람 간 DM 스펙 5장) — 활성 멤버 누구나 연다. 묶음마다 direct 는 하나라 요청마다 새 상대(활성 member)
    {
      name: "GET /directs",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/directs" }),
    },
    {
      name: "POST /directs",
      min: "member",
      ok: 200,
      request: async () => {
        const peer = uuid();
        await app.db.insert(users).values({
          id: peer,
          workspaceId: app.workspaceId,
          handle: `dpeer${++n}`,
          displayName: `dpeer${n}`,
          authProvider: "local",
          createdAt: new Date(),
        });
        await app.db
          .insert(memberships)
          .values({ id: uuid(), workspaceId: app.workspaceId, userId: peer, role: "member" });
        return { method: "POST", url: "/api/v1/directs", payload: { userIds: [peer] } };
      },
    },
    // 상태·아바타(프로필 스펙 3.2·3.6) — 누구나, 자기 것만. 내려받기는 로그인한 누구나
    {
      name: "PUT /me/avatar",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "PUT",
        url: "/api/v1/me/avatar",
        payload: makePng(64, 64, [++n % 256, 0, 0]),
      }),
    },
    {
      name: "DELETE /me/avatar",
      min: "member",
      ok: 200,
      request: async () => ({ method: "DELETE", url: "/api/v1/me/avatar" }),
    },
    {
      name: "GET /avatars/:file",
      min: "member",
      ok: 200,
      request: async () => {
        const file = `${"c".repeat(64)}.png`;
        const dir = avatarsDirOf(app);
        if (!dir) throw new Error("아바타 디렉터리가 없다");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, file), makePng(64, 64));
        return { method: "GET", url: `/api/v1/avatars/${file}` };
      },
    },
    {
      name: "PUT /me/status",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "PUT",
        url: "/api/v1/me/status",
        payload: { mode: "busy", modeUntil: null },
      }),
    },
    // 사이드바 개인 섹션(사이드바 섹션 스펙 B4) — 누구나, 자기 것만
    {
      name: "GET /me/sidebar",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/me/sidebar" }),
    },
    {
      name: "PUT /me/sidebar",
      min: "member",
      ok: 200,
      request: async () => ({ method: "PUT", url: "/api/v1/me/sidebar", payload: { sections: [] } }),
    },
    // 개인 토큰(제어 MCP 스펙 「권한」 장) — 누구나, 자기 것만. DELETE 는 아래 「개인 토큰」 묶음이 주인별로 본다
    {
      name: "GET /me/tokens",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/me/tokens" }),
    },
    {
      name: "POST /me/tokens",
      min: "member",
      ok: 201,
      request: async () => ({ method: "POST", url: "/api/v1/me/tokens", payload: { label: `m${++n}` } }),
    },
    // 0.21 까지의 로컬 토큰 — 소유자만. DELETE 는 토큰으로 받은 세션을 받지 않아 second-factor.test.ts 가 본다
    {
      name: "GET /orgs/default/local-token",
      min: "owner",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/orgs/default/local-token" }),
    },
    // 네이티브 푸시 기기(네이티브 푸시 스펙 5장) — 누구나, 자기 세션
    {
      name: "GET /push/capabilities",
      min: "member",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/push/capabilities" }),
    },
    {
      name: "POST /push/devices",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: "/api/v1/push/devices",
        payload: { platform: "android", token: `matrix-${++n}`, appId: "chat.dodok.android" },
      }),
    },
    {
      name: "DELETE /push/devices",
      min: "member",
      ok: 204,
      request: async () => ({
        method: "DELETE",
        url: "/api/v1/push/devices",
        payload: { token: "matrix-none" },
      }),
    },
    // 목록에서 지우기(비활성 항목 숨김 스펙 4.3) — 그 항목을 되살리거나 폐기할 수 있는 사람. member 는 남의 연결 403(Review Focus 5)
    {
      name: "POST /members/:userId/hide",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "POST", url: `/api/v1/members/${await newMember(new Date())}/hide` }),
    },
    {
      name: "POST /members/hide-inactive",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "POST", url: "/api/v1/members/hide-inactive" }),
    },
    {
      name: "POST /channels/:id/hide",
      min: "admin",
      ok: 200,
      request: async () => {
        const { id } = await newChannel();
        await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, id));
        return { method: "POST", url: `/api/v1/channels/${id}/hide` };
      },
    },
    {
      name: "POST /channels/hide-inactive",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "POST", url: "/api/v1/channels/hide-inactive" }),
    },
    {
      name: "POST /agents/:id/hide",
      min: "admin",
      ok: 200,
      request: async () => {
        const { id } = await newAgent();
        await app.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, id));
        return { method: "POST", url: `/api/v1/agents/${id}/hide` };
      },
    },
    {
      name: "POST /agents/hide-inactive",
      min: "member",
      ok: 200,
      request: async () => ({ method: "POST", url: "/api/v1/agents/hide-inactive" }),
    },
    {
      name: "POST /runner-projects/:id/hide",
      min: "admin",
      ok: 200,
      request: async () => {
        const { id } = await newRunnerProject();
        await app.db.update(runnerProjects).set({ archivedAt: new Date() }).where(eq(runnerProjects.id, id));
        return { method: "POST", url: `/api/v1/runner-projects/${id}/hide` };
      },
    },
    {
      name: "POST /runners/:id/projects/hide-inactive",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "POST", url: `/api/v1/runners/${runnerA()}/projects/hide-inactive` }),
    },
    {
      name: "POST /setup/runner-tokens/:id/hide",
      min: "admin",
      ok: 200,
      request: async () => {
        const id = await newRunnerToken();
        await revokeRunnerToken(app.db, app.workspaceId, id);
        return { method: "POST", url: `/api/v1/setup/runner-tokens/${id}/hide` };
      },
    },
    {
      name: "POST /setup/runner-tokens/hide-inactive",
      min: "member",
      ok: 200,
      request: async () => ({ method: "POST", url: "/api/v1/setup/runner-tokens/hide-inactive" }),
    },
    {
      name: "POST /gateways/:id/bridge-tokens/:tokenId/hide",
      min: "admin",
      ok: 200,
      request: async () => {
        const gatewayId = await newGateway();
        const { record } = await issueBridgeToken(app.db, app.workspaceId, gatewayId, "x");
        await revokeBridgeToken(app.db, app.workspaceId, gatewayId, record.id);
        return { method: "POST", url: `/api/v1/gateways/${gatewayId}/bridge-tokens/${record.id}/hide` };
      },
    },
    {
      name: "POST /gateways/:id/bridge-tokens/hide-inactive",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/gateways/${await newGateway()}/bridge-tokens/hide-inactive`,
      }),
    },
    {
      name: "POST /conversations/:id/hide",
      min: "admin",
      ok: 200,
      request: async () => {
        const { conversationId } = await ownerConversation();
        await app.db
          .update(conversations)
          .set({ closedAt: new Date(), closedBy: app.ownerUserId })
          .where(eq(conversations.id, conversationId));
        return { method: "POST", url: `/api/v1/conversations/${conversationId}/hide` };
      },
    },
    {
      name: "POST /channels/:id/conversations/hide-inactive",
      min: "member",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/channels/${(await newChannel()).id}/conversations/hide-inactive`,
      }),
    },
    // 멤버 비활성화·다시 활성화(채널 보관·멤버 비활성화 스펙 「멤버 비활성화」 절) — member 대상은 admin 이상
    {
      name: "POST /members/:userId/deactivate",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "POST", url: `/api/v1/members/${await newMember(null)}/deactivate` }),
    },
    {
      name: "POST /members/:userId/reactivate",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/members/${await newMember(new Date())}/reactivate`,
      }),
    },
    // 자동화(자동화 스펙 「권한」 장) — 관리 API 여섯은 admin 이상. POST /hooks/<token> 은 세션이 아니라 토큰만 본다(automations.webhook.test.ts)
    {
      name: "GET /automations",
      min: "admin",
      ok: 200,
      request: async () => ({ method: "GET", url: "/api/v1/automations" }),
    },
    {
      name: "POST /automations",
      min: "admin",
      ok: 201,
      request: async () => ({
        method: "POST",
        url: "/api/v1/automations",
        payload: {
          kind: "schedule",
          name: `auto${++n}`,
          channelId: (await newChannel()).id,
          bodyMd: "점검",
          schedule: { repeat: "daily", time: "09:00" },
        },
      }),
    },
    {
      name: "PATCH /automations/:id",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "PATCH",
        url: `/api/v1/automations/${await newAutomation("schedule")}`,
        payload: { enabled: false },
      }),
    },
    {
      name: "DELETE /automations/:id",
      min: "admin",
      ok: 204,
      request: async () => ({
        method: "DELETE",
        url: `/api/v1/automations/${await newAutomation("schedule")}`,
      }),
    },
    {
      name: "POST /automations/:id/token",
      min: "admin",
      ok: 200,
      request: async () => ({
        method: "POST",
        url: `/api/v1/automations/${await newAutomation("webhook")}/token`,
      }),
    },
    {
      name: "POST /automations/:id/run",
      min: "admin",
      ok: 202,
      request: async () => ({
        method: "POST",
        url: `/api/v1/automations/${await newAutomation("schedule")}/run`,
      }),
    },
  ];

  /** 조직 주소에만 있는 라우트의 오류는 problem+json 이다 — 웹과 같은 함수로 옛 이름을 푼다 */
  const errorOf = (res: { json(): unknown }) => apiErrorOfProblem(res.json()) ?? res.json();

  it.each(CASES.flatMap((c) => ROLES.map((role) => [c.name, role, c] as const)))(
    "%s — %s",
    async (_name, role, c) => {
      const res = await call(tokens[role], await c.request());
      if (RANK[role] >= RANK[c.min]) {
        expect(res.statusCode, res.body).toBe(c.ok);
      } else {
        expect(res.statusCode, res.body).toBe(403);
        expect(errorOf(res)).toMatchObject({ code: "FORBIDDEN" });
      }
    },
  );

  /** 조직 주소에만 여는 것 — 현황판의 새 워크트리와 여러 채널의 현황, 프로젝트의 위치 변경 */
  describe("조직 주소에만 여는 경로", () => {
    const ORG = "/api/v1/orgs/default";
    const made = async (url: string, payload: object) => {
      const res = await call(tokens.owner, { method: "POST", url: `${ORG}${url}`, payload });
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.json() as { id: string; board: { id: string } };
    };
    const newBoard = async () => (await made(`/channels/${(await newChannel()).id}/board`, {})).board.id;
    const newItem = async () => (await made(`/boards/${await newBoard()}/items`, { title: "항목" })).id;
    /** 닫은 항목에 남은 워크트리. 맡긴 사람과 러너의 소유자가 없다 */
    const itemWithTree = async () => {
      const id = await newItem();
      const parent = await newRunnerProject({ isGit: true });
      const tree = await newRunnerProject({ parentProjectId: parent.id, branch: `dodok/t${n}` });
      await app.db
        .update(runnerProjects)
        .set({ origin: "board", boardItemId: id, treeReady: true, worktreeCleanup: "ignored" })
        .where(eq(runnerProjects.id, tree.id));
      await app.db.update(boardItems).set({ status: "done" }).where(eq(boardItems.id, id));
      return id;
    };
    const relocate = async (projectId: string) => ({
      method: "POST" as const,
      url: `${ORG}/runner-projects/${projectId}/relocate`,
      payload: { rootId: "src", relPath: `moved-${++n}` },
    });
    const get = (url: string) => async () => ({ method: "GET" as const, url: `${ORG}${url}` });
    const ONLY_ORG: { name: string; min: TeamRole; request: Case["request"] }[] = [
      { name: "GET /board-items/overview", min: "member", request: get("/board-items/overview") },
      { name: "GET /board-items/my-turn", min: "member", request: get("/board-items/my-turn") },
      { name: "GET /home/approvals", min: "member", request: get("/home/approvals") },
      { name: "GET /home/conversations", min: "member", request: get("/home/conversations") },
      { name: "GET /search/titles", min: "member", request: get("/search/titles?q=x") },
      { name: "GET /board-items/overview/:group", min: "member", request: get("/board-items/overview/mine") },
      {
        name: "POST /board-items/:id/tree/refresh",
        min: "member",
        request: async () => ({
          method: "POST",
          url: `${ORG}/board-items/${await itemWithTree()}/tree/refresh`,
        }),
      },
      {
        name: "POST /board-items/:id/tree/remove",
        min: "admin",
        request: async () => ({
          method: "POST",
          url: `${ORG}/board-items/${await itemWithTree()}/tree/remove`,
          payload: { ignoredKey: null },
        }),
      },
      {
        name: "POST /runner-projects/:id/relocate",
        min: "admin",
        request: async () => relocate((await newRunnerProject()).id),
      },
    ];
    it.each(ONLY_ORG.flatMap((c) => ROLES.map((role) => [c.name, role, c] as const)))(
      "%s — %s",
      async (_name, role, c) => {
        const req = await c.request();
        const res = await call(tokens[role], req);
        expect(res.statusCode, res.body).toBe(RANK[role] >= RANK[c.min] ? 200 : 403);
        const old = await call(tokens[role], { ...req, url: req.url.replace("/orgs/default", "") });
        expect(old.statusCode, "옛 주소").toBe(404);
        expect((await call(undefined, req)).statusCode, "세션 없음").toBe(401);
      },
    );

    it("위치 변경 — 러너의 소유자는 member 여도 된다. 현황판에 연결한 프로젝트는 소유자만이고 관리자도 안 된다", async () => {
      const runner = runnerA();
      const own = async (ownerUserId: string | null) =>
        app.db.update(runnerTokens).set({ ownerUserId }).where(eq(runnerTokens.id, runner));
      await own(ids.member);
      try {
        const { id } = await newRunnerProject();
        const go = async (role: TeamRole) => (await call(tokens[role], await relocate(id))).statusCode;
        for (const role of ROLES) expect(await go(role), role).toBe(200);
        const connect = await call(tokens.member, {
          method: "POST",
          url: `${ORG}/boards/${await newBoard()}/projects`,
          payload: { projectId: id, includePrs: false },
        });
        expect(connect.statusCode, connect.body).toBeLessThan(300);
        expect(await app.db.select().from(boardProjects).where(eq(boardProjects.projectId, id))).toHaveLength(
          1,
        );
        expect([await go("owner"), await go("admin"), await go("member")]).toEqual([403, 403, 200]);
      } finally {
        await own(null);
      }
    });
  });

  it.each(ROLES)("POST /channels/:id/agents/:agentId/reset 은 없다 — %s 도 404", async (role) => {
    const { channel, agent } = await channelWithAgent();
    const res = await call(tokens[role], {
      method: "POST",
      url: `/api/v1/channels/${channel.id}/agents/${agent.id}/reset`,
    });
    expect(res.statusCode, res.body).toBe(404);
  });

  it("세션이 없으면 역할 경로도 401", async () => {
    for (const c of CASES) expect((await call(undefined, await c.request())).statusCode, c.name).toBe(401);
  });

  it("member 의 PATCH /channels/:id {name, prompt} 는 통째로 403 — 이름도 바뀌지 않는다 [Review Focus 4]", async () => {
    const channel = await newChannel();
    const res = await call(tokens.member, {
      method: "PATCH",
      url: `/api/v1/channels/${channel.id}`,
      payload: { name: "바꿔치기", prompt: "몰래" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
    expect(await channelRow(channel.id)).toMatchObject({
      name: channel.name,
      prompt: null,
      promptRevision: 1,
    });
  });

  it("member 의 POST /channels {name, prompt} 는 403 — 채널이 생기지 않는다", async () => {
    const name = `sneaky${++n}`;
    const res = await call(tokens.member, {
      method: "POST",
      url: "/api/v1/channels",
      payload: { name, prompt: "관리자 몰래" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
    expect(await one(app.db.select().from(channels).where(eq(channels.name, name)))).toBeUndefined();
  });

  it("member 의 PATCH /channels/:id 에 모르는 필드가 섞이면 admin 몫이다 — 목록에 없는 필드는 admin", async () => {
    const channel = await newChannel();
    const res = await call(tokens.member, {
      method: "PATCH",
      url: `/api/v1/channels/${channel.id}`,
      payload: { name: "바꿔치기", dailyRunLimit: 3 },
    });
    expect(res.statusCode).toBe(403);
    expect((await channelRow(channel.id))?.name).toBe(channel.name);
  });

  it("member 의 PATCH 멤버 {aliases, autoRespond} 는 통째로 403 — aliases 도 그대로", async () => {
    const { channel, agent } = await channelWithAgent();
    const res = await call(tokens.member, {
      method: "PATCH",
      url: `/api/v1/channels/${channel.id}/members/${agent.id}`,
      payload: { aliases: ["bot"], autoRespond: true },
    });
    expect(res.statusCode).toBe(403);
    expect(await agentMemberRow(channel.id, agent.id)).toMatchObject({ aliases: [], autoRespond: false });
  });

  it("member 의 POST 멤버 {promptOverride} 는 403 — 멤버가 생기지 않는다", async () => {
    const channel = await newChannel();
    const agent = await newAgent();
    const res = await call(tokens.member, {
      method: "POST",
      url: `/api/v1/channels/${channel.id}/members`,
      payload: { memberType: "agent", memberId: agent.id, aliases: ["bot"], promptOverride: "따로" },
    });
    expect(res.statusCode).toBe(403);
    expect(await agentMemberRow(channel.id, agent.id)).toBeUndefined();
  });

  it("역할을 member 로 내린 직후 같은 세션의 admin 경로는 403, 다시 올리면 통과 [Review Focus 5]", async () => {
    const bee = await userWithRole(app, `demoted${++n}`, "admin");
    const patch = async () =>
      call(bee.token, {
        method: "PATCH",
        url: `/api/v1/agents/${(await newAgent()).id}`,
        payload: { name: "x" },
      });
    expect((await patch()).statusCode).toBe(200);
    await setRole(bee.id, "member");
    const res = await patch();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
    await setRole(bee.id, "admin");
    expect((await patch()).statusCode).toBe(200);
    // 승인 푸시 수신자(아래)를 흐리지 않게 되돌린다
    await setRole(bee.id, "member");
  });

  it("GET /agents 의 기본 프롬프트(basePrompt)는 admin 이상에게만 — member 응답에는 키가 없다(프로필 스펙 결정 3)", async () => {
    const handle = `prompted${++n}`;
    const agent = await createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: handle,
      handle,
      name: handle,
      basePrompt: "SECRET-PROMPT",
    });
    const shown = async (role: TeamRole) => {
      const res = await call(tokens[role], { method: "GET", url: "/api/v1/agents" });
      expect(res.statusCode).toBe(200);
      return (res.json() as { agents: Agent[] }).agents.find((a) => a.id === agent.id);
    };
    const forMember = await shown("member");
    expect(forMember).toBeDefined();
    expect(forMember).not.toHaveProperty("basePrompt");
    expect((await shown("admin"))?.basePrompt).toBe("SECRET-PROMPT");
    expect((await shown("owner"))?.basePrompt).toBe("SECRET-PROMPT");
  });

  describe("membership 이 없는 세션", () => {
    let gone: { id: string; token: string };
    beforeAll(async () => {
      gone = await userWithRole(app, "gone", "member");
      await app.db
        .delete(memberships)
        .where(and(eq(memberships.workspaceId, app.workspaceId), eq(memberships.userId, gone.id)));
    });

    it("/auth/me 401", async () => {
      const res = await call(gone.token, { method: "GET", url: "/api/v1/auth/me" });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("membership role 이 guest 면 /auth/me 401 — 모르는 역할은 membership 이 없는 것과 같다", async () => {
      const guest = await userWithRole(app, `guest${++n}`, "member");
      await setRole(guest.id, "guest");
      const res = await call(guest.token, { method: "GET", url: "/api/v1/auth/me" });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: "UNAUTHORIZED" });
    });

    it.each(CASES.map((c) => [c.name, c] as const))("%s — 401", async (_name, c) => {
      const res = await call(gone.token, await c.request());
      expect(res.statusCode).toBe(401);
      expect(errorOf(res)).toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("wire 핸드셰이크 거절(UNAUTHORIZED)", async () => {
      const socket = openWire(app, { token: gone.token, protocol: WIRE_PROTOCOL });
      sockets.push(socket);
      const err = await new Promise<Error & { data?: unknown }>((resolve, reject) => {
        socket.once("connect", () => reject(new Error("접속이 거부되지 않았다")));
        socket.once("connect_error", (e) => resolve(e as Error & { data?: unknown }));
      });
      expect(err.data).toMatchObject({ code: "UNAUTHORIZED" });
    });

    // wire 이벤트는 membership 을 핸드셰이크·connection 에서 본다 — 그 문을 못 지나면 reaction.set 처리기에 닿지 않는다
    it("reaction.set — 핸드셰이크에서 막혀 반응이 생기지 않는다", async () => {
      const answer = await agentAnswer();
      const socket = openWire(app, { token: gone.token, protocol: WIRE_PROTOCOL });
      sockets.push(socket);
      const err = await new Promise<Error & { data?: unknown }>((resolve, reject) => {
        socket.once("connect", () => reject(new Error("접속이 거부되지 않았다")));
        socket.once("connect_error", (e) => resolve(e as Error & { data?: unknown }));
      });
      expect(err.data).toMatchObject({ code: "UNAUTHORIZED" });
      expect(await reactionsOf(answer.id)).toEqual([]);
    });
  });

  // 반응(리액션 스펙 docs/superpowers/specs/2026-10-05-reactions-design.md 「권한」 절) — 누구나, 사용자 id 는 세션에서만
  describe("반응(wire reaction.set)", () => {
    it.each(ROLES)("%s 는 켜고 끌 수 있다 — 단 사람은 그 세션의 사용자", async (role) => {
      const answer = await agentAnswer();
      const socket = await connectWire(app, tokens[role]);
      sockets.push(socket);
      const set = (on: boolean) =>
        socket.emitWithAck("reaction.set", { messageId: answer.id, emoji: "👍", on });

      expect(await set(true)).toEqual({ ok: true, data: null });
      expect(await reactionsOf(answer.id)).toEqual([{ userId: ids[role], emoji: "👍" }]);
      expect(await set(false)).toEqual({ ok: true, data: null });
      expect(await reactionsOf(answer.id)).toEqual([]);
    });
  });

  // 메시지 고치기(메시지 수정·삭제 스펙 결정 2·5.3) — 역할과 무관하게 작성자 본인만. owner 도 남의 글은 403
  describe("메시지 고치기(PATCH /messages/:id)", () => {
    const authoredBy = async (authorId: string) => {
      const { conversationId } = await ownerConversation();
      return createUserMessage(app.db, app.bus, {
        conversationId,
        authorId,
        bodyMd: "원래 글",
        clientMsgId: `edit-matrix-${++n}`,
      });
    };
    const editCall = (role: TeamRole, id: string) =>
      call(tokens[role], { method: "PATCH", url: `/api/v1/messages/${id}`, payload: { bodyMd: "고친 글" } });

    it.each(ROLES)("%s 는 자기 글을 고친다(200)", async (role) => {
      const m = await authoredBy(ids[role]);
      const res = await editCall(role, m.id);
      expect(res.statusCode, res.body).toBe(200);
      expect((await one(app.db.select().from(messages).where(eq(messages.id, m.id))))?.bodyMd).toBe(
        "고친 글",
      );
    });

    it.each(ROLES)("%s 는 남의 글을 못 고친다(403)", async (role) => {
      const author = role === "member" ? ids.admin : ids.member;
      const m = await authoredBy(author);
      const res = await editCall(role, m.id);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
      expect((await one(app.db.select().from(messages).where(eq(messages.id, m.id))))?.bodyMd).toBe(
        "원래 글",
      );
    });
  });

  // 메시지 지우기(메시지 수정·삭제 스펙 결정 2) — 일반 채널은 작성자 + owner·admin. 대화 종류별 표는 messages.delete.test 가 잰다
  describe("메시지 지우기(DELETE /messages/:id) — 일반 채널", () => {
    const authoredBy = async (authorId: string) => {
      const { conversationId } = await ownerConversation();
      return createUserMessage(app.db, app.bus, {
        conversationId,
        authorId,
        bodyMd: "지울 글",
        clientMsgId: `delete-matrix-${++n}`,
      });
    };
    const deleteCall = (role: TeamRole, id: string) =>
      call(tokens[role], { method: "DELETE", url: `/api/v1/messages/${id}` });
    const deletedAt = async (id: string) =>
      (await one(app.db.select().from(messages).where(eq(messages.id, id))))?.deletedAt ?? null;

    it.each(ROLES)("%s 는 자기 글을 지운다(200)", async (role) => {
      const m = await authoredBy(ids[role]);
      const res = await deleteCall(role, m.id);
      expect(res.statusCode, res.body).toBe(200);
      expect(await deletedAt(m.id)).toBeInstanceOf(Date);
    });

    it.each(ROLES)("%s — 남의 글은 admin 이상만 지운다(admin·owner 200, member 403)", async (role) => {
      const author = role === "member" ? ids.admin : ids.member;
      const m = await authoredBy(author);
      const res = await deleteCall(role, m.id);
      if (RANK[role] >= RANK.admin) {
        expect(res.statusCode, res.body).toBe(200);
        expect(await deletedAt(m.id)).toBeInstanceOf(Date);
      } else {
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
        expect(await deletedAt(m.id)).toBeNull();
      }
    });
  });

  // 폼으로 보낸 내용 삭제(A2UI 스펙 5부) — 보낸 사람 + owner·admin. 새 주소라 조직 주소로만 연다
  describe("보낸 내용 삭제(DELETE /messages/:id/interactions/:interactionId)", () => {
    const sentBy = async (userId: string) => {
      const { conversationId } = await ownerConversation();
      const agent = await createAgent(app.db, {
        gatewayId: FAKE_GATEWAY_ID,
        workspaceId: app.workspaceId,
        providerAgentId: `erase-${++n}`,
        handle: `erase-${n}`,
        name: `erase-${n}`,
      });
      const card = newSurface({ code: DEPLOY } as never);
      const m = await createAgentMessage(app.db, app.bus, {
        conversationId,
        agentId: agent.id,
        bodyMd: "폼",
        externalId: `erase-${n}`,
        surface: card,
      });
      const id = uuid();
      await app.db.insert(componentInteractions).values({
        id,
        messageId: m.id,
        componentId: card.card.surfaceId,
        userId,
        itemId: "stop",
        values: { name: "go", context: { a: "비밀" }, fields: [{ id: "a", label: "값", text: "비밀" }] },
        createdAt: new Date(),
      });
      return { id, path: `/messages/${m.id}/interactions/${id}` };
    };
    const erase = (role: TeamRole, path: string, prefix = "/api/v1/orgs/default") =>
      call(tokens[role], { method: "DELETE", url: `${prefix}${path}` });
    const valuesOf = async (id: string) =>
      (await one(app.db.select().from(componentInteractions).where(eq(componentInteractions.id, id))))
        ?.values;

    it.each(ROLES)("%s 는 자기가 보낸 것을 지운다(200)", async (role) => {
      const sent = await sentBy(ids[role]);
      const res = await erase(role, sent.path);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain("비밀");
      expect(await valuesOf(sent.id)).toEqual({ name: "go", context: {}, erased: true });
    });

    it.each(ROLES)("%s — 남이 보낸 것은 admin 이상만(admin·owner 200, member 403)", async (role) => {
      const sent = await sentBy(role === "member" ? ids.admin : ids.member);
      const res = await erase(role, sent.path);
      expect(res.statusCode, res.body).toBe(RANK[role] >= RANK.admin ? 200 : 403);
      expect(JSON.stringify(await valuesOf(sent.id)).includes("비밀")).toBe(RANK[role] < RANK.admin);
    });

    it("옛 주소로는 열리지 않는다", async () => {
      const sent = await sentBy(ids.owner);
      expect((await erase("owner", sent.path, "/api/v1")).statusCode).toBe(404);
      expect(JSON.stringify(await valuesOf(sent.id))).toContain("비밀");
    });
  });

  // 비활성 membership 은 없는 것과 같다(채널 보관·멤버 비활성화 계획 판정 PC3) — owner 역할이어도 막히는지 보려고 admin 이 아니라 owner 로 둔다
  describe("비활성 membership 의 세션", () => {
    let inactive: { id: string; token: string };
    beforeAll(async () => {
      inactive = await userWithRole(app, "inactive", "owner");
      await app.db
        .update(memberships)
        .set({ deactivatedAt: new Date() })
        .where(and(eq(memberships.workspaceId, app.workspaceId), eq(memberships.userId, inactive.id)));
    });

    it.each(CASES.map((c) => [c.name, c] as const))("%s — 401", async (_name, c) => {
      const res = await call(inactive.token, await c.request());
      expect(res.statusCode).toBe(401);
      expect(errorOf(res)).toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("/auth/me 401·wire 핸드셰이크 거절(UNAUTHORIZED)", async () => {
      expect((await call(inactive.token, { method: "GET", url: "/api/v1/auth/me" })).statusCode).toBe(401);
      const socket = openWire(app, { token: inactive.token, protocol: WIRE_PROTOCOL });
      sockets.push(socket);
      const err = await new Promise<Error & { data?: unknown }>((resolve, reject) => {
        socket.once("connect", () => reject(new Error("접속이 거부되지 않았다")));
        socket.once("connect_error", (e) => resolve(e as Error & { data?: unknown }));
      });
      expect(err.data).toMatchObject({ code: "UNAUTHORIZED" });
    });
  });

  describe("개인 토큰 — DELETE /me/tokens/:id 는 주인만", () => {
    it.each(ROLES)("%s 는 자기 토큰을 폐기하고(204) 남의 토큰은 404 — 남의 것은 산다", async (role) => {
      const own = await issuePersonalToken(app.db, ids[role], "mine");
      const others = await mapAsync(
        ROLES.filter((r) => r !== role),
        async (r) => issuePersonalToken(app.db, ids[r], "theirs"),
      );
      for (const other of others) {
        const res = await call(tokens[role], {
          method: "DELETE",
          url: `/api/v1/me/tokens/${other.token.id}`,
        });
        expect(res.statusCode, res.body).toBe(404);
        expect(res.json()).toMatchObject({ code: "NOT_FOUND" });
        expect(await verifyPersonalToken(app.db, other.raw)).toBeDefined();
      }
      const res = await call(tokens[role], { method: "DELETE", url: `/api/v1/me/tokens/${own.token.id}` });
      expect(res.statusCode, res.body).toBe(204);
      expect(await verifyPersonalToken(app.db, own.raw)).toBeUndefined();
    });

    it("세션이 없으면 401", async () => {
      const own = await issuePersonalToken(app.db, ids.member, "mine");
      expect(
        (await call(undefined, { method: "DELETE", url: `/api/v1/me/tokens/${own.token.id}` })).statusCode,
      ).toBe(401);
      expect(await verifyPersonalToken(app.db, own.raw)).toBeDefined();
    });
  });

  describe("승인", () => {
    const MINUTE = 60_000;
    const pendingApproval = async () => {
      const { channel, agent } = await channelWithAgent();
      const frame: ProviderApproval = {
        providerApprovalId: `plugin:${uuid()}`,
        kind: "plugin",
        sessionKey: adapter.sessionKeyFor(
          agent.providerAgentId,
          await channelConversation(app.db, channel.id),
        ),
        providerAgentId: agent.providerAgentId,
        conversationId: await channelConversation(app.db, channel.id),
        toolCallId: `toolu_${++n}`,
        toolName: "Write",
        pluginId: "fs",
        title: "Write 실행",
        severity: "warning",
        allowedDecisions: ["allow-once", "deny"],
        status: "pending",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 2 * MINUTE).toISOString(),
      };
      adapter.emitApproval(frame);
      await vi.waitFor(async () =>
        expect((await approvalStore.getApprovalByProviderId(app.db, frame.providerApprovalId))?.status).toBe(
          "pending",
        ),
      );
      const approval = await approvalStore.getApprovalByProviderId(app.db, frame.providerApprovalId);
      if (!approval) throw new Error("승인이 저장되지 않았다");
      return { approval, channel };
    };

    it("member 의 approval.resolve 는 ack FORBIDDEN — Gateway 로 안 가고 승인은 pending 그대로", async () => {
      const { approval } = await pendingApproval();
      const socket = await connectWire(app, tokens.member);
      sockets.push(socket);
      const sent = adapter.calls.resolveApproval.length;
      const res = await socket.emitWithAck("approval.resolve", {
        approvalId: approval.id,
        decision: "allow-once",
      });
      expect(res).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
      expect(adapter.calls.resolveApproval.length).toBe(sent);
      expect((await approvalStore.getApproval(app.db, approval.id))?.status).toBe("pending");
    });

    it.each(["admin", "owner"] as const)("%s 의 approval.resolve 는 Gateway 로 간다", async (role) => {
      const { approval } = await pendingApproval();
      const socket = await connectWire(app, tokens[role]);
      sockets.push(socket);
      const res = await socket.emitWithAck("approval.resolve", { approvalId: approval.id, decision: "deny" });
      expect(res).toMatchObject({ ok: true });
      expect(adapter.calls.resolveApproval.at(-1)).toMatchObject({ decision: "deny" });
    });

    it("승인 푸시는 워크스페이스의 owner·admin 에게만 — member 가 채널 참여자여도 안 간다", async () => {
      const { approval, channel } = await pendingApproval();
      await addMember(app.db, channel.id, { memberType: "user", memberId: ids.member }, app.logger);
      const targets = await targetsForApproval(approval, createTriggerLookups(app.db, app.workspaceId));
      expect(targets.map((t) => t.userId).sort()).toEqual([ids.owner, ids.admin].sort());
    });
  });

  // 남의 DM(에이전트 DM 스펙 4장) — member mia 가 주인인 DM 을 주인이 아닌 owner·admin·member 가 치면 모든 경로가 없는 것과 같은 404
  // (wire 는 ack NOT_FOUND). 역할 판정(403)보다 먼저다 — admin 만 되는 경로에 member 도 403 이 아니라 404 다. 주인 mia 는 케이스마다
  // 적은 결과(owner)를 정확히 받는다 — 채널 관리 경로는 DM 에 VALIDATION(400), DM 의 PATCH {prompt} 는 역할과 무관하게 주인만(계획 판정 PD9)
  describe("남의 DM — DM_CASES", () => {
    let mia: { id: string; token: string };
    beforeAll(async () => {
      mia = await userWithRole(app, `dm-mia${++n}`, "member");
    });

    type DmFixture = {
      channelId: string;
      agent: Agent;
      conversationId: string;
      rootId: string;
      answer: Message;
      runId: string;
    };
    /** 경로마다·사람마다 새 DM — 주인의 쓰기(보관·멤버 빼기)가 다음 사람의 조건을 바꾸지 않게 */
    const dmFixture = async (): Promise<DmFixture> => {
      // mia(member)가 쓰기까지 하도록 dmAccess everyone — 기본 admins 면 주인의 쓰기가 409 DM_READ_ONLY 다(dms.test.ts)
      const agent = await newAgent();
      await app.db.update(agents).set({ dmAccess: "everyone" }).where(eq(agents.id, agent.id));
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId: agent.id,
      });
      const conversationId = await seedConversation(app.db, dm.id, { createdBy: mia.id });
      const root = await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: mia.id,
        bodyMd: "DM 루트",
        clientMsgId: `dm-root-${++n}`,
      });
      const run = await insertRun(app.db, {
        channelId: dm.id,
        conversationId,
        agentId: agent.id,
        triggerKind: "auto_respond",
        triggerMessageId: root.id,
        rootMessageId: root.id,
        relayDepth: 0,
        sessionKey: adapter.sessionKeyFor(agent.providerAgentId, conversationId),
        connectionId: FAKE_GATEWAY_ID,
        requestedBy: mia.id,
        createdAt: new Date(),
      });
      const answer = await createAgentMessage(app.db, app.bus, {
        conversationId,
        agentId: agent.id,
        runId: run.id,
        bodyMd: "골라 주세요",
        externalId: `dm-answer-${++n}`,
        components: {
          blocks: [{ type: "actions", id: "row", items: [{ type: "button", id: "go", label: "진행" }] }],
        },
      });
      return { channelId: dm.id, agent, conversationId, rootId: root.id, answer, runId: run.id };
    };
    /** mia 가 DM 에 올리고 자기 글에 묶은 첨부 */
    const dmAttachment = async (fx: DmFixture, name?: string): Promise<string> => {
      const up = await app.fastify.inject({
        method: "POST",
        url: `/api/v1/attachments?channelId=${fx.channelId}`,
        headers: {
          authorization: `Bearer ${mia.token}`,
          "content-type": "image/png",
          ...(name === undefined ? {} : { "x-dodok-file-name": name }),
        },
        payload: name === undefined ? makePng(2, 2) : Buffer.from("# 문서"),
      });
      expect(up.statusCode, up.body).toBe(200);
      const id = (up.json() as { id: string }).id;
      await createUserMessage(app.db, app.bus, {
        conversationId: fx.conversationId,
        authorId: mia.id,
        bodyMd: "그림",
        clientMsgId: `dm-att-${++n}`,
        attachments: [id],
      });
      return id;
    };

    /** 그 DM 의 문서 하나 — 주소를 돌려준다 */
    const dmDocument = async (fx: DmFixture): Promise<string> => {
      const made = await app.fastify.inject({
        method: "POST",
        url: "/api/v1/orgs/default/documents/from-attachment",
        headers: { authorization: `Bearer ${mia.token}` },
        payload: { attachmentId: await dmAttachment(fx, "a.md") },
      });
      expect(made.statusCode, made.body).toBe(200);
      return `/api/v1/orgs/default/documents/${(made.json() as { documentId: string }).documentId}`;
    };

    type DmRequest = {
      method: Method;
      url: string;
      payload?: object | Buffer;
      headers?: Record<string, string>;
    };
    type DmCase = {
      name: string;
      /**
       * 주인 mia(member)의 상태 코드 — 400 은 DM 에 맞지 않는 채널 관리 경로의 VALIDATION(역할 정책보다 먼저, 계획 판정 PD9). 201 은
       * 만드는 경로(서브세션 열기)
       */
      owner: 200 | 201 | 204 | 400;
      request: (fx: DmFixture) => DmRequest | Promise<DmRequest>;
    };
    const DM_CASES: DmCase[] = [
      {
        name: "GET /channels/:id",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/channels/${fx.channelId}` }),
      },
      {
        name: "PATCH /channels/:id {name}",
        owner: 400,
        request: (fx) => ({
          method: "PATCH",
          url: `/api/v1/channels/${fx.channelId}`,
          payload: { name: "엿보기" },
        }),
      },
      {
        name: "PATCH /channels/:id {prompt} — 일반 채널은 admin 정책, DM 은 주인",
        owner: 200,
        request: (fx) => ({
          method: "PATCH",
          url: `/api/v1/channels/${fx.channelId}`,
          payload: { prompt: "몰래" },
        }),
      },
      {
        name: "GET /channels/:id/members",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/channels/${fx.channelId}/members` }),
      },
      {
        name: "POST /channels/:id/members",
        owner: 400,
        request: (fx) => ({
          method: "POST",
          url: `/api/v1/channels/${fx.channelId}/members`,
          payload: { memberType: "user", memberId: ids.member },
        }),
      },
      {
        name: "PATCH /channels/:id/members/:memberId {autoRespond} — admin 정책 경로",
        owner: 400,
        request: (fx) => ({
          method: "PATCH",
          url: `/api/v1/channels/${fx.channelId}/members/${fx.agent.id}`,
          payload: { autoRespond: false },
        }),
      },
      {
        name: "DELETE /channels/:id/members/:memberId",
        owner: 400,
        request: (fx) => ({
          method: "DELETE",
          url: `/api/v1/channels/${fx.channelId}/members/${fx.agent.id}`,
        }),
      },
      {
        name: "POST /channels/:id/archive",
        owner: 400,
        request: (fx) => ({ method: "POST", url: `/api/v1/channels/${fx.channelId}/archive` }),
      },
      {
        name: "POST /channels/:id/unarchive",
        owner: 400,
        request: (fx) => ({ method: "POST", url: `/api/v1/channels/${fx.channelId}/unarchive` }),
      },
      {
        name: "PUT /channels/:id/session-managers/:userId",
        owner: 400,
        request: (fx) => ({
          method: "PUT",
          url: `/api/v1/channels/${fx.channelId}/session-managers/${mia.id}`,
        }),
      },
      {
        name: "DELETE /channels/:id/session-managers/:userId",
        owner: 400,
        request: (fx) => ({
          method: "DELETE",
          url: `/api/v1/channels/${fx.channelId}/session-managers/${mia.id}`,
        }),
      },
      {
        name: "GET /channels/:id/conversations",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/channels/${fx.channelId}/conversations` }),
      },
      {
        name: "GET /conversations/:id",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/conversations/${fx.conversationId}` }),
      },
      {
        name: "PATCH /conversations/:id {title}",
        owner: 200,
        request: (fx) => ({
          method: "PATCH",
          url: `/api/v1/conversations/${fx.conversationId}`,
          payload: { title: "엿보기" },
        }),
      },
      {
        name: "PATCH /conversations/:id {closed}",
        owner: 200,
        request: (fx) => ({
          method: "PATCH",
          url: `/api/v1/conversations/${fx.conversationId}`,
          payload: { closed: true },
        }),
      },
      {
        name: "POST /conversations/:id/subsessions",
        owner: 201,
        request: (fx) => ({
          method: "POST",
          url: `/api/v1/conversations/${fx.conversationId}/subsessions`,
          payload: { targets: [{ agentId: fx.agent.id, brief: "봐 줘" }] },
        }),
      },
      // 서브세션이 아닌 대화 — 주인은 VALIDATION, 남은 그보다 먼저 404
      {
        name: "POST /conversations/:id/close-subsession",
        owner: 400,
        request: (fx) => ({
          method: "POST",
          url: `/api/v1/conversations/${fx.conversationId}/close-subsession`,
          payload: {},
        }),
      },
      {
        name: "GET /conversations/:id/messages",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/conversations/${fx.conversationId}/messages` }),
      },
      {
        name: "GET /conversations/:id/agent-settings",
        owner: 200,
        request: (fx) => ({
          method: "GET",
          url: `/api/v1/conversations/${fx.conversationId}/agent-settings`,
        }),
      },
      {
        name: "GET /channels/:id/agent-ceilings",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/channels/${fx.channelId}/agent-ceilings` }),
      },
      {
        name: "GET /conversations/:id/agent-commands",
        owner: 200,
        request: (fx) => ({
          method: "GET",
          url: `/api/v1/conversations/${fx.conversationId}/agent-commands`,
        }),
      },
      {
        name: "GET /channels/:id/agent-commands",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/channels/${fx.channelId}/agent-commands` }),
      },
      {
        name: "GET /conversations/:id/messages?around",
        owner: 200,
        request: (fx) => ({
          method: "GET",
          url: `/api/v1/conversations/${fx.conversationId}/messages?around=1`,
        }),
      },
      {
        name: "GET /conversations/:id/threads/:rootId/messages",
        owner: 200,
        request: (fx) => ({
          method: "GET",
          url: `/api/v1/conversations/${fx.conversationId}/threads/${fx.rootId}/messages`,
        }),
      },
      {
        name: "GET /messages/:id",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/messages/${fx.rootId}` }),
      },
      {
        name: "GET /channels/:id/runs",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/channels/${fx.channelId}/runs` }),
      },
      {
        name: "GET /runs/:id",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/runs/${fx.runId}` }),
      },
      {
        name: "GET /runs/:id/events",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/runs/${fx.runId}/events` }),
      },
      {
        name: "POST /attachments?channelId=",
        owner: 200,
        request: (fx) => ({
          method: "POST",
          url: `/api/v1/attachments?channelId=${fx.channelId}`,
          headers: { "content-type": "image/png" },
          payload: makePng(2, 2),
        }),
      },
      {
        name: "GET /attachments/:id(DM 메시지에 묶인 첨부)",
        owner: 200,
        request: async (fx) => ({ method: "GET", url: `/api/v1/attachments/${await dmAttachment(fx)}` }),
      },
      {
        name: "GET /attachments?channelId=(파일함 목록)",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/attachments?channelId=${fx.channelId}` }),
      },
      {
        name: "GET /documents?channelId=",
        owner: 200,
        request: (fx) => ({ method: "GET", url: `/api/v1/orgs/default/documents?channelId=${fx.channelId}` }),
      },
      {
        name: "GET /documents/:id",
        owner: 200,
        request: async (fx) => ({ method: "GET", url: await dmDocument(fx) }),
      },
      {
        name: "GET /documents/:id/versions/:version/content",
        owner: 200,
        request: async (fx) => ({ method: "GET", url: `${await dmDocument(fx)}/versions/1/content` }),
      },
      {
        name: "DELETE /documents/:id",
        owner: 204,
        request: async (fx) => ({ method: "DELETE", url: await dmDocument(fx) }),
      },
      {
        name: "POST /documents/from-attachment",
        owner: 200,
        request: async (fx) => ({
          method: "POST",
          url: "/api/v1/orgs/default/documents/from-attachment",
          payload: { attachmentId: await dmAttachment(fx, "a.md") },
        }),
      },
      {
        name: "POST /documents/from-message",
        owner: 200,
        request: (fx) => ({
          method: "POST",
          url: "/api/v1/orgs/default/documents/from-message",
          payload: { messageId: fx.rootId },
        }),
      },
    ];
    const dmCall = (token: string, req: DmRequest) =>
      app.fastify.inject({
        method: req.method,
        url: req.url,
        headers: { authorization: `Bearer ${token}`, ...req.headers },
        ...(req.payload === undefined ? {} : { payload: req.payload }),
      });

    it.each(DM_CASES.flatMap((c) => ROLES.map((role) => [c.name, role, c] as const)))(
      "%s — 주인 아닌 %s 는 404",
      async (_name, role, c) => {
        const res = await dmCall(tokens[role], await c.request(await dmFixture()));
        expect(res.statusCode, res.body).toBe(404);
        // 조직 주소의 오류는 코드가 소문자다(problem+json)
        expect(res.json()).toMatchObject({ code: expect.stringMatching(/^not_found$/i) });
      },
    );

    it.each(DM_CASES.map((c) => [c.name, c.owner, c] as const))(
      "%s — 주인 mia 는 %d",
      async (_name, _owner, c) => {
        const res = await dmCall(mia.token, await c.request(await dmFixture()));
        expect(res.statusCode, res.body).toBe(c.owner);
        if (c.owner === 400) expect(res.json()).toMatchObject({ code: "VALIDATION" });
      },
    );

    // wire — 주인이 아니면 ack NOT_FOUND, 주인은 owner 결과(ok 또는 오류 코드)
    type WireCase = {
      name: string;
      owner: "ok" | "VALIDATION";
      emit: (socket: WireClient, fx: DmFixture) => Promise<unknown>;
    };
    const WIRE_CASES: WireCase[] = [
      {
        name: "channel.subscribe",
        owner: "ok",
        emit: (socket, fx) => socket.emitWithAck("channel.subscribe", { channelId: fx.channelId }),
      },
      {
        name: "message.send",
        owner: "ok",
        emit: (socket, fx) =>
          socket.emitWithAck("message.send", {
            channelId: fx.channelId,
            conversationId: fx.conversationId,
            clientMsgId: `dm-send-${++n}`,
            bodyMd: "엿보기",
          }),
      },
      {
        name: "message.send {newConversation}",
        owner: "ok",
        emit: (socket, fx) =>
          socket.emitWithAck("message.send", {
            channelId: fx.channelId,
            newConversation: {},
            clientMsgId: `dm-new-${++n}`,
            bodyMd: "엿보기",
          }),
      },
      {
        name: "conversation.read",
        owner: "ok",
        emit: (socket, fx) =>
          socket.emitWithAck("conversation.read", { conversationId: fx.conversationId, seq: 99 }),
      },
      {
        name: "reaction.set",
        owner: "ok",
        emit: (socket, fx) =>
          socket.emitWithAck("reaction.set", { messageId: fx.answer.id, emoji: "👍", on: true }),
      },
      {
        name: "run.abort",
        owner: "ok",
        emit: (socket, fx) => socket.emitWithAck("run.abort", { runId: fx.runId }),
      },
      {
        // 백그라운드 작업 끄기 — 권한은 run.abort 와 같다. 목록에 없는 작업이면 주인에게는 아무것도 하지 않는 ok
        name: "task.stop",
        owner: "ok",
        emit: (socket, fx) => socket.emitWithAck("task.stop", { runId: fx.runId, taskId: "bash_1" }),
      },
      {
        name: "run.events.replay",
        owner: "ok",
        emit: (socket, fx) => socket.emitWithAck("run.events.replay", { runId: fx.runId, afterSeq: 0 }),
      },
      {
        name: "component.interact",
        owner: "ok",
        emit: (socket, fx) =>
          socket.emitWithAck("component.interact", {
            messageId: fx.answer.id,
            componentId: fx.answer.components?.id ?? "",
            itemId: "go",
            values: {},
          }),
      },
      {
        // 읽을 수 있는 일반 채널 + 남의 DM 의 대화 — 남에게는 없는 대화와 같고, 주인에게는 다른 채널의 세션이라 VALIDATION
        name: "message.send {일반 채널 + DM 대화}",
        owner: "VALIDATION",
        emit: async (socket, fx) =>
          socket.emitWithAck("message.send", {
            channelId: (await newChannel()).id,
            conversationId: fx.conversationId,
            clientMsgId: `dm-cross-${++n}`,
            bodyMd: "엿보기",
          }),
      },
    ];

    it.each(WIRE_CASES.flatMap((c) => ROLES.map((role) => [c.name, role, c] as const)))(
      "wire %s — 주인 아닌 %s 는 ack NOT_FOUND",
      async (_name, role, c) => {
        const fx = await dmFixture();
        const socket = await connectWire(app, tokens[role]);
        sockets.push(socket);
        expect(await c.emit(socket, fx)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      },
    );

    it.each(WIRE_CASES.map((c) => [c.name, c.owner, c] as const))(
      "wire %s — 주인 mia 는 %s",
      async (_name, _owner, c) => {
        const fx = await dmFixture();
        const socket = await connectWire(app, mia.token);
        sockets.push(socket);
        const res = (await c.emit(socket, fx)) as { ok: boolean; error?: { code: string } };
        expect(res.ok ? "ok" : res.error?.code, JSON.stringify(res)).toBe(c.owner);
      },
    );

    it.each(ROLES)(
      "channel.subscribe 를 거절당한 %s 는 그 DM 의 message.created 를 받지 않는다 — 룸에 들지 않았다",
      async (role) => {
        const fx = await dmFixture();
        const socket = await connectWire(app, tokens[role]);
        sockets.push(socket);
        const seen = recordEvents(socket, ["message.created"]);
        await socket.emitWithAck("channel.subscribe", { channelId: fx.channelId });
        await createUserMessage(app.db, app.bus, {
          conversationId: fx.conversationId,
          authorId: mia.id,
          bodyMd: "구독 뒤 새 글",
          clientMsgId: `dm-after-${++n}`,
        });
        // 같은 연결의 ack 왕복 뒤에 본다 — 팬아웃이 먼저 도착했어야 한다
        await socket.emitWithAck("channel.unsubscribe", { channelId: fx.channelId });
        expect(
          seen.filter((e) => (e.payload as { message: Message }).message.channelId === fx.channelId),
        ).toEqual([]);
      },
    );

    it("주인 mia 는 구독 뒤 그 DM 의 message.created 를 받는다(위 단언의 대조)", async () => {
      const fx = await dmFixture();
      const socket = await connectWire(app, mia.token);
      sockets.push(socket);
      await socket.emitWithAck("channel.subscribe", { channelId: fx.channelId });
      const created = waitFor(socket, "message.created", (p) => p.message.channelId === fx.channelId);
      await createUserMessage(app.db, app.bus, {
        conversationId: fx.conversationId,
        authorId: mia.id,
        bodyMd: "구독 뒤 새 글",
        clientMsgId: `dm-after-${++n}`,
      });
      await expect(created).resolves.toBeDefined();
    });

    /** DM 런의 도구 승인 — owner·admin 은 지금 「admin 이상이면 결정」 갈래라 404 가 먼저인지가 핵심이다(Review Focus 1) */
    const dmApproval = async () => {
      const fx = await dmFixture();
      const frame: ProviderApproval = {
        providerApprovalId: `plugin:${uuid()}`,
        kind: "plugin",
        sessionKey: adapter.sessionKeyFor(fx.agent.providerAgentId, fx.conversationId),
        providerAgentId: fx.agent.providerAgentId,
        conversationId: fx.conversationId,
        toolCallId: `toolu_${++n}`,
        toolName: "Write",
        pluginId: "fs",
        title: "Write 실행",
        severity: "warning",
        allowedDecisions: ["allow-once", "deny"],
        status: "pending",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      };
      adapter.emitApproval(frame);
      await vi.waitFor(async () =>
        expect((await approvalStore.getApprovalByProviderId(app.db, frame.providerApprovalId))?.status).toBe(
          "pending",
        ),
      );
      const approval = await approvalStore.getApprovalByProviderId(app.db, frame.providerApprovalId);
      if (!approval) throw new Error("승인이 저장되지 않았다");
      expect(approval.channelId).toBe(fx.channelId);
      return approval;
    };

    it.each(ROLES)(
      "approval.resolve — 주인 아닌 %s 는 ack NOT_FOUND, Gateway 로 안 가고 pending 그대로",
      async (role) => {
        const approval = await dmApproval();
        const socket = await connectWire(app, tokens[role]);
        sockets.push(socket);
        const sent = adapter.calls.resolveApproval.length;
        const res = await socket.emitWithAck("approval.resolve", {
          approvalId: approval.id,
          decision: "allow-once",
        });
        expect(res).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
        expect(adapter.calls.resolveApproval.length).toBe(sent);
        expect((await approvalStore.getApproval(app.db, approval.id))?.status).toBe("pending");
      },
    );

    it.each(ROLES)(
      "approval.resolve — 없는 승인은 %s 에게도 ack NOT_FOUND(남의 DM 승인과 같은 답 — 승인 서비스와 같은 문구)",
      async (role) => {
        const socket = await connectWire(app, tokens[role]);
        sockets.push(socket);
        expect(
          await socket.emitWithAck("approval.resolve", { approvalId: uuid(), decision: "deny" }),
        ).toEqual({
          ok: false,
          error: { code: "NOT_FOUND", message: "approval not found" },
        });
      },
    );

    it("approval.resolve — member 주인 mia 가 결정한다(DM 의 승인은 역할과 무관하게 주인 — 계획 판정 PD7)", async () => {
      const approval = await dmApproval();
      const socket = await connectWire(app, mia.token);
      sockets.push(socket);
      const res = (await socket.emitWithAck("approval.resolve", {
        approvalId: approval.id,
        decision: "deny",
      })) as { ok: boolean; error?: { code: string } };
      expect(res.ok ? "ok" : res.error?.code, JSON.stringify(res)).toBe("ok");
      expect(await approvalStore.getApproval(app.db, approval.id)).toMatchObject({ decidedBy: mia.id });
    });

    // ── 목록 ──
    it("GET /channels 에는 DM 이 없다 — 주인 mia 에게도(DM 은 따로 받는다, 계획 판정 PD3)", async () => {
      const fx = await dmFixture();
      for (const token of [...ROLES.map((r) => tokens[r]), mia.token]) {
        const res = await dmCall(token, { method: "GET", url: "/api/v1/channels" });
        expect(res.statusCode).toBe(200);
        const listed = (res.json() as { channels: Channel[] }).channels;
        expect(listed.map((c) => c.id)).not.toContain(fx.channelId);
        expect(listed.every((c) => c.kind === "channel")).toBe(true);
      }
    });

    it("GET /search — DM 본문 단어는 주인에게만 걸린다", async () => {
      const fx = await dmFixture();
      const word = `dmsecret${++n}word`;
      await createUserMessage(app.db, app.bus, {
        conversationId: fx.conversationId,
        authorId: mia.id,
        bodyMd: `비밀 ${word}`,
        clientMsgId: `dm-word-${n}`,
      });
      const search = (token: string) => dmCall(token, { method: "GET", url: `/api/v1/search?q=${word}` });
      for (const role of ROLES) {
        const res = await search(tokens[role]);
        expect(res.statusCode, res.body).toBe(200);
        expect((res.json() as SearchResult).hits).toEqual([]);
      }
      const own = await search(mia.token);
      expect((own.json() as SearchResult).hits.map((h) => h.channelId)).toEqual([fx.channelId]);
    });

    it("GET /home/approvals·/home/conversations·/search/titles — 그 DM 의 것은 주인에게만", async () => {
      const fx = await dmApproval();
      const title = `dmtitle${++n}`;
      await app.db
        .update(conversations)
        .set({ title, lastMessageAt: new Date() })
        .where(eq(conversations.id, fx.conversationId));
      const read = async (token: string) => {
        const get = async (path: string) =>
          (await dmCall(token, { method: "GET", url: `/api/v1/orgs/default${path}` })).body;
        return [
          await get("/home/approvals"),
          await get("/home/conversations"),
          await get(`/search/titles?q=${title}`),
        ].map((body) => body.includes(fx.channelId));
      };
      for (const role of ROLES) expect(await read(tokens[role]), role).toEqual([false, false, false]);
      expect(await read(mia.token)).toEqual([true, true, true]);
    });

    it("GET /me/unread — 그 DM 의 대화·채널은 주인의 스냅숏에만", async () => {
      const fx = await dmFixture();
      for (const role of ROLES) {
        const res = await dmCall(tokens[role], { method: "GET", url: "/api/v1/me/unread" });
        const snap = res.json() as UnreadSnapshot;
        expect(snap.conversations.map((c) => c.conversationId)).not.toContain(fx.conversationId);
        expect(snap.channels).not.toContain(fx.channelId);
      }
      const own = (
        await dmCall(mia.token, { method: "GET", url: "/api/v1/me/unread" })
      ).json() as UnreadSnapshot;
      expect(own.conversations.map((c) => c.conversationId)).toContain(fx.conversationId);
      expect(own.channels).toContain(fx.channelId);
    });

    // ── 제어 도구(개인 토큰 주체) — 같은 서비스를 에이전트 주체도 지난다 ──
    const controlAs = (userId: string, tool: string, args: object) =>
      app.control.call(pat(userId), tool, args);
    /** owner — 주인 mia(member, 개인 토큰)의 결과. 채널 쓰기 도구는 DM 에 VALIDATION(역할 정책보다 먼저 — 계획 판정 PD9) */
    const CONTROL_CASES: Array<{
      tool: string;
      owner: "ok" | "VALIDATION";
      args: (fx: DmFixture) => Promise<object>;
    }> = [
      { tool: "get_channel", owner: "ok", args: async (fx) => ({ channelId: fx.channelId }) },
      { tool: "list_conversations", owner: "ok", args: async (fx) => ({ channelId: fx.channelId }) },
      { tool: "read_messages", owner: "ok", args: async (fx) => ({ conversationId: fx.conversationId }) },
      { tool: "get_run", owner: "ok", args: async (fx) => ({ runId: fx.runId }) },
      {
        tool: "update_channel",
        owner: "VALIDATION",
        args: async (fx) => ({ channelId: fx.channelId, name: "엿보기" }),
      },
      {
        tool: "set_channel_prompt",
        owner: "VALIDATION",
        args: async (fx) => ({ channelId: fx.channelId, prompt: "몰래" }),
      },
      {
        tool: "add_channel_agent",
        owner: "VALIDATION",
        args: async (fx) => ({ channelId: fx.channelId, agentId: (await newAgent()).id }),
      },
      {
        tool: "remove_channel_agent",
        owner: "VALIDATION",
        args: async (fx) => ({ channelId: fx.channelId, agentId: fx.agent.id }),
      },
      {
        tool: "update_channel_agent",
        owner: "VALIDATION",
        args: async (fx) => ({ channelId: fx.channelId, agentId: fx.agent.id, autoRespond: false }),
      },
      {
        tool: "set_relay_policy",
        owner: "VALIDATION",
        args: async (fx) => ({
          channelId: fx.channelId,
          relayPolicy: { maxRelayTurns: 1, allowPairs: "all" },
        }),
      },
      {
        tool: "set_channel_run_limit",
        owner: "VALIDATION",
        args: async (fx) => ({ channelId: fx.channelId, dailyRunLimit: 3 }),
      },
      { tool: "archive_channel", owner: "VALIDATION", args: async (fx) => ({ channelId: fx.channelId }) },
      { tool: "unarchive_channel", owner: "VALIDATION", args: async (fx) => ({ channelId: fx.channelId }) },
    ];

    it.each(CONTROL_CASES.flatMap((c) => ROLES.map((role) => [c.tool, role, c] as const)))(
      "제어 %s — 주인 아닌 %s 는 NOT_FOUND",
      async (_tool, role, c) => {
        const res = await controlAs(ids[role], c.tool, await c.args(await dmFixture()));
        expect(res).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      },
    );

    it.each(CONTROL_CASES.map((c) => [c.tool, c.owner, c] as const))(
      "제어 %s — 주인 mia 는 %s",
      async (_tool, _owner, c) => {
        const res = await controlAs(mia.id, c.tool, await c.args(await dmFixture()));
        expect(res.ok ? "ok" : res.error.code, JSON.stringify(res)).toBe(c.owner);
      },
    );

    it("제어 list_channels·search_messages — DM 은 주인에게만 나온다", async () => {
      const fx = await dmFixture();
      const word = `dmctl${++n}word`;
      await createUserMessage(app.db, app.bus, {
        conversationId: fx.conversationId,
        authorId: mia.id,
        bodyMd: `비밀 ${word}`,
        clientMsgId: `dm-ctl-${n}`,
      });
      const listed = async (userId: string) =>
        (expectOk(await controlAs(userId, "list_channels", {})) as { channels: Channel[] }).channels.map(
          (c) => c.id,
        );
      const found = async (userId: string) =>
        (expectOk(await controlAs(userId, "search_messages", { q: word })) as SearchResult).hits.map(
          (h) => h.channelId,
        );
      for (const role of ROLES) {
        expect(await listed(ids[role])).not.toContain(fx.channelId);
        expect(await found(ids[role])).toEqual([]);
      }
      expect(await listed(mia.id)).toContain(fx.channelId);
      expect(await found(mia.id)).toEqual([fx.channelId]);
    });

    // ── 제어 도구(채널 안 에이전트 주체) — 시킨 사람의 DM 은 그 런의 DM 하나만(계획 판정 PD3, 태스크 1 리뷰 M1) ──
    /** mia 의 DM 에 단어 하나를 남긴다 — 검색이 그 DM 을 거르는지 본다 */
    const secretIn = async (fx: DmFixture): Promise<string> => {
      const word = `dmagent${++n}word`;
      await createUserMessage(app.db, app.bus, {
        conversationId: fx.conversationId,
        authorId: mia.id,
        bodyMd: `비밀 ${word}`,
        clientMsgId: `dm-agent-${n}`,
      });
      return word;
    };
    const channelIds = (res: ControlResult) =>
      (expectOk(res) as { channels: Channel[] }).channels.map((c) => c.id);
    const hitChannels = (res: ControlResult) => (expectOk(res) as SearchResult).hits.map((h) => h.channelId);

    it.each(CONTROL_CASES.map((c) => [c.tool, c] as const))(
      "제어 %s — 일반 채널 런의 에이전트는 시킨 사람 mia 의 DM 이 OUT_OF_SCOPE(없는 것과 가른다)",
      async (_tool, c) => {
        // 도구마다 새 런·새 에이전트 — 쓰기 버킷은 주체(에이전트)마다 센다
        const { principal } = await openControlRun(app, mia.id);
        const res = await app.control.call(principal, c.tool, await c.args(await dmFixture()));
        expect(res).toMatchObject({ ok: false, error: { code: "OUT_OF_SCOPE" } });
      },
    );

    it("제어 list_channels·search_messages — 일반 채널 런의 에이전트에게 시킨 사람 mia 의 DM 은 나오지 않는다", async () => {
      const fx = await dmFixture();
      const word = await secretIn(fx);
      const { principal, channel } = await openControlRun(app, mia.id);
      const listed = channelIds(await app.control.call(principal, "list_channels", {}));
      expect(listed).toContain(channel.id);
      expect(listed).not.toContain(fx.channelId);
      expect(hitChannels(await app.control.call(principal, "search_messages", { q: word }))).toEqual([]);
    });

    it.each(CONTROL_CASES.map((c) => [c.tool, c] as const))(
      "제어 %s — DM 런의 에이전트는 mia 의 다른 DM 이 OUT_OF_SCOPE",
      async (_tool, c) => {
        const own = await dmFixture();
        const principal: Principal = {
          userId: mia.id,
          via: "agent",
          agentId: own.agent.id,
          runId: own.runId,
          outOfScope: true,
        };
        const res = await app.control.call(principal, c.tool, await c.args(await dmFixture()));
        expect(res).toMatchObject({ ok: false, error: { code: "OUT_OF_SCOPE" } });
      },
    );

    it("제어 — DM 런의 에이전트는 그 DM 을 읽고, 목록·검색에도 그 DM 하나만 나온다", async () => {
      const own = await dmFixture();
      const other = await dmFixture();
      const ownWord = await secretIn(own);
      const otherWord = await secretIn(other);
      const principal: Principal = { userId: mia.id, via: "agent", agentId: own.agent.id, runId: own.runId };
      const as = (tool: string, args: object) => app.control.call(principal, tool, args);
      expectOk(await as("get_channel", { channelId: own.channelId }));
      expectOk(await as("list_conversations", { channelId: own.channelId }));
      expect(
        (
          expectOk(await as("read_messages", { conversationId: own.conversationId })) as {
            messages: unknown[];
          }
        ).messages.length,
      ).toBeGreaterThan(0);
      expectOk(await as("get_run", { runId: own.runId }));
      const listed = channelIds(await as("list_channels", {}));
      expect(listed).toContain(own.channelId);
      expect(listed).not.toContain(other.channelId);
      expect(hitChannels(await as("search_messages", { q: ownWord }))).toEqual([own.channelId]);
      expect(hitChannels(await as("search_messages", { q: otherWord }))).toEqual([]);
    });

    // OUT_OF_SCOPE 는 「시킨 사람은 읽는데 이 런의 범위 밖」일 때만 — 없는 것·시킨 사람도 못 읽는 것은 NOT_FOUND 그대로라 존재가 새지 않는다
    it("제어 — 범위 밖 DM 의 OUT_OF_SCOPE 는 원인을 말하고, 없는 id·남의 DM 은 NOT_FOUND 그대로", async () => {
      const { principal } = await openControlRun(app, mia.id);
      const as = (tool: string, args: object) => app.control.call(principal, tool, args);
      const out = await as("read_messages", { conversationId: (await dmFixture()).conversationId });
      expect(out).toMatchObject({ ok: false, error: { code: "OUT_OF_SCOPE" } });
      expect(out.ok ? "" : out.error.message).toContain("시킨 사람의 다른 DM");
      // 옛 어댑터(hello 능력 outOfScope 없음 — ErrorCode 에 없어 ControlResult 파싱이 깨진다)는 원래 NOT_FOUND 문구 그대로
      const { outOfScope: _known, ...old } = principal;
      const oldFx = await dmFixture();
      for (const [tool, args, message] of [
        ["get_channel", { channelId: oldFx.channelId }, "channel not found"],
        ["read_messages", { conversationId: oldFx.conversationId }, "conversation not found"],
        ["get_run", { runId: oldFx.runId }, "run not found"],
      ] as const) {
        expect(await app.control.call(old, tool, args), tool).toEqual({
          ok: false,
          error: { code: "NOT_FOUND", message },
        });
      }
      const missing = uuid();
      for (const [tool, args] of [
        ["get_channel", { channelId: missing }],
        ["list_conversations", { channelId: missing }],
        ["read_messages", { conversationId: missing }],
        ["get_run", { runId: missing }],
        ["update_channel", { channelId: missing, name: "없음" }],
      ] as const) {
        expect(await as(tool, args), tool).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      }
      // 남의 DM — admin 이 시킨 런에서 mia 의 DM 은 시킨 사람도 못 읽는다
      const fx = await dmFixture();
      const { principal: adminRun } = await openControlRun(app, ids.admin);
      for (const [tool, args] of [
        ["get_channel", { channelId: fx.channelId }],
        ["read_messages", { conversationId: fx.conversationId }],
        ["get_run", { runId: fx.runId }],
      ] as const) {
        expect(await app.control.call(adminRun, tool, args), tool).toMatchObject({
          ok: false,
          error: { code: "NOT_FOUND" },
        });
      }
    });

    // 런 도중 시킨 사람이 비활성화되면 그 사람의 DM 도 없는 것과 같다 — OUT_OF_SCOPE 는 시킨 사람이 지금 읽는 DM 에만
    it("제어 — 시킨 사람 mia 가 런 도중 비활성화되면 mia 의 다른 DM 은 NOT_FOUND 원문구", async () => {
      const { principal } = await openControlRun(app, mia.id);
      const fx = await dmFixture();
      expect(await app.control.call(principal, "get_channel", { channelId: fx.channelId })).toMatchObject({
        ok: false,
        error: { code: "OUT_OF_SCOPE" },
      });
      const miaMembership = and(eq(memberships.workspaceId, app.workspaceId), eq(memberships.userId, mia.id));
      await app.db.update(memberships).set({ deactivatedAt: new Date() }).where(miaMembership);
      try {
        expect(await app.control.call(principal, "get_channel", { channelId: fx.channelId })).toEqual({
          ok: false,
          error: { code: "NOT_FOUND", message: "channel not found" },
        });
      } finally {
        await app.db.update(memberships).set({ deactivatedAt: null }).where(miaMembership);
      }
    });

    // 런의 채널이 DM 이어도 시킨 사람이 그 주인이 아니면 열리지 않는다 — readableChannelSqlFor 의 「dm_owner_id = 시킨 사람」(태스크 1
    // 재리뷰 N1). 지금은 DM 런의 시킨 사람이 늘 주인이라 닿는 길이 없다 — 행을 DB 로 바꿔 심층 방어를 고정한다
    it.each([
      ["다른 사람(admin)", (): string | null => ids.admin],
      ["시킨 사람 없음", (): string | null => null],
    ] as const)(
      "제어 — DM 런을 가리켜도 시킨 사람이 주인이 아니면(%s) 그 DM 은 NOT_FOUND·목록 밖",
      async (_name, who) => {
        const own = await dmFixture();
        const word = await secretIn(own);
        const userId = who();
        await app.db.update(runs).set({ requestedBy: userId }).where(eq(runs.id, own.runId));
        const principal: Principal = {
          userId,
          via: "agent",
          agentId: own.agent.id,
          runId: own.runId,
          outOfScope: true,
        };
        const as = (tool: string, args: object) => app.control.call(principal, tool, args);
        expect(await as("read_messages", { conversationId: own.conversationId })).toMatchObject({
          ok: false,
          error: { code: "NOT_FOUND" },
        });
        expect(await as("get_channel", { channelId: own.channelId })).toMatchObject({
          ok: false,
          error: { code: "NOT_FOUND" },
        });
        expect(channelIds(await as("list_channels", {}))).not.toContain(own.channelId);
        expect(hitChannels(await as("search_messages", { q: word }))).toEqual([]);
      },
    );

    // ── 사람이 이 글에 붙인 DM 대화 링크 — 그 대화 하나를 그 런에서만 읽는다(에이전트 DM 스펙 「구현과 맞춘 것」 PD3 좁힘) ──
    describe("트리거 글의 DM 대화 링크", () => {
      const ORIGIN = "http://localhost:5173";
      const sessionLink = (channelId: string, conversationId: string) =>
        `${ORIGIN}/c/${channelId}/s/${conversationId}`;
      /** 일반 채널에 author 가 쓴 글(본문 body)을 트리거로 requestedBy 가 시킨 열린 런 */
      const linkRun = async (requestedBy: string, body: string, author: string = requestedBy) => {
        const channel = await newChannel();
        const conversationId = await channelConversation(app.db, channel.id);
        const trigger = await createUserMessage(app.db, app.bus, {
          conversationId,
          authorId: author,
          bodyMd: body,
          clientMsgId: `dm-link-${++n}`,
        });
        return {
          trigger,
          ...(await openControlRun(app, requestedBy, {
            channel,
            conversationId,
            triggerMessageId: trigger.id,
          })),
        };
      };
      const read = (p: Principal, conversationId: string) =>
        app.control.call(p, "read_messages", { conversationId });

      it("① 시킨 사람 mia 가 자기 DM 대화 링크를 붙인 런은 그 대화를 읽는다(메시지 링크·세션 링크)", async () => {
        const fx = await dmFixture();
        const bySession = await linkRun(
          mia.id,
          `@dev 이 대화 봐 ${sessionLink(fx.channelId, fx.conversationId)}`,
        );
        const got = expectOk(await read(bySession.principal, fx.conversationId)) as {
          messages: Message[];
          scope?: string;
          notice?: string;
        };
        expect(got.messages.map((m) => m.id)).toContain(fx.rootId);
        // 링크로 넓힌 결과에는 DM 이라는 표시가 실린다 — 원래 범위(일반 채널)의 결과에는 없다
        expect(got).toMatchObject({ scope: "linked", notice: READ_MESSAGES_LINKED_NOTICE });
        const plain = expectOk(await read(bySession.principal, bySession.trigger.conversationId)) as object;
        expect(plain).not.toHaveProperty("scope");
        expect(plain).not.toHaveProperty("notice");
        const byMessage = await linkRun(
          mia.id,
          `[이 글](${ORIGIN}/c/${fx.channelId}/s/${fx.conversationId}?m=${fx.rootId}) 봐`,
        );
        expectOk(await read(byMessage.principal, fx.conversationId));
      });

      it("② 같은 DM 의 다른 대화·채널 단위 도구·목록·검색은 넓히지 않는다", async () => {
        const fx = await dmFixture();
        const word = await secretIn(fx);
        const otherConv = await seedConversation(app.db, fx.channelId, { createdBy: mia.id });
        const { principal } = await linkRun(mia.id, sessionLink(fx.channelId, fx.conversationId));
        const as = (tool: string, args: object) => app.control.call(principal, tool, args);
        expect(await read(principal, otherConv)).toMatchObject({
          ok: false,
          error: { code: "OUT_OF_SCOPE" },
        });
        for (const [tool, args] of [
          ["get_channel", { channelId: fx.channelId }],
          ["list_conversations", { channelId: fx.channelId }],
          ["get_run", { runId: fx.runId }],
        ] as const)
          expect(await as(tool, args), tool).toMatchObject({ ok: false, error: { code: "OUT_OF_SCOPE" } });
        expect(channelIds(await as("list_channels", {}))).not.toContain(fx.channelId);
        expect(hitChannels(await as("search_messages", { q: word }))).toEqual([]);
      });

      it("③ 다음 런(링크 없는 글)은 다시 OUT_OF_SCOPE — 문구가 링크를 붙이는 길을 말한다", async () => {
        const fx = await dmFixture();
        expectOk(
          await read(
            (await linkRun(mia.id, sessionLink(fx.channelId, fx.conversationId))).principal,
            fx.conversationId,
          ),
        );
        const next = await read((await linkRun(mia.id, "@dev 아까 거 이어서")).principal, fx.conversationId);
        expect(next).toMatchObject({ ok: false, error: { code: "OUT_OF_SCOPE" } });
        expect(next.ok ? "" : next.error.message).toContain("그 대화 링크를 붙이면");
      });

      it("④ 남의 DM 링크(admin 이 시킨 런에 mia 의 DM)는 NOT_FOUND", async () => {
        const fx = await dmFixture();
        const { principal } = await linkRun(ids.admin, sessionLink(fx.channelId, fx.conversationId));
        expect(await read(principal, fx.conversationId)).toMatchObject({
          ok: false,
          error: { code: "NOT_FOUND" },
        });
      });

      it("⑤ 에이전트·자동화 글, 시킨 사람이 아닌 사람의 글에 붙은 링크는 넓히지 않는다", async () => {
        const fx = await dmFixture();
        const link = sessionLink(fx.channelId, fx.conversationId);
        // 시킨 사람(mia)과 글쓴이(admin)가 다르다 — 사슬을 시작한 사람이 붙인 링크가 아니다
        const byOther = await linkRun(mia.id, link, ids.admin);
        expect(await read(byOther.principal, fx.conversationId)).toMatchObject({
          ok: false,
          error: { code: "OUT_OF_SCOPE" },
        });
        // 같은 글을 자동화·에이전트 글로 바꾼다 — 작성자 종류가 사람이 아니면 넓히지 않는다
        for (const authorType of ["automation", "agent"] as const) {
          const run = await linkRun(mia.id, link);
          await app.db.update(messages).set({ authorType }).where(eq(messages.id, run.trigger.id));
          expect(await read(run.principal, fx.conversationId), authorType).toMatchObject({
            ok: false,
            error: { code: "OUT_OF_SCOPE" },
          });
        }
      });

      it("⑥ 바깥 PAT 는 그대로 — 주인 mia 는 읽고 남은 NOT_FOUND", async () => {
        const fx = await dmFixture();
        expectOk(await app.control.call(pat(mia.id), "read_messages", { conversationId: fx.conversationId }));
        expect(
          await app.control.call(pat(ids.admin), "read_messages", { conversationId: fx.conversationId }),
        ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      });

      it("⑦ 런이 시작된 뒤 고친 트리거 글은 넓히지 않는다 — 런 시작 때 글에 링크가 없었으면 그대로 OUT_OF_SCOPE", async () => {
        const fx = await dmFixture();
        const run = await linkRun(mia.id, "@dev 이따 링크 줄게");
        expect(await read(run.principal, fx.conversationId)).toMatchObject({
          ok: false,
          error: { code: "OUT_OF_SCOPE" },
        });
        const createdAt = (await one(
          app.db.select({ createdAt: runs.createdAt }).from(runs).where(eq(runs.id, run.run.id)),
        ))!.createdAt;
        await app.db
          .update(messages)
          .set({
            bodyMd: `@dev 이 대화 봐 ${sessionLink(fx.channelId, fx.conversationId)}`,
            editedAt: new Date(createdAt.getTime() + 1000),
          })
          .where(eq(messages.id, run.trigger.id));
        expect(await read(run.principal, fx.conversationId)).toMatchObject({
          ok: false,
          error: { code: "OUT_OF_SCOPE" },
        });
        // 런 전에 고친 글(editedAt ≤ 런 시작)은 런이 본 그 글이라 넓힌다
        await app.db
          .update(messages)
          .set({ editedAt: new Date(createdAt.getTime() - 1000) })
          .where(eq(messages.id, run.trigger.id));
        expectOk(await read(run.principal, fx.conversationId));
      });

      it("⑧ 같은 링크 글이어도 런 종류가 멘션·자동 응답이 아니면 넓히지 않는다", async () => {
        const fx = await dmFixture();
        const link = sessionLink(fx.channelId, fx.conversationId);
        const cases = [
          ["mention", true],
          ["auto_respond", true],
          ["command", false],
          ["background", false],
          ["continue", false],
          ["relay", false],
          ["interaction", false],
        ] as const;
        for (const [triggerKind, widens] of cases) {
          const run = await linkRun(mia.id, link);
          await app.db.update(runs).set({ triggerKind }).where(eq(runs.id, run.run.id));
          const got = await read(run.principal, fx.conversationId);
          if (widens) expect(got.ok, triggerKind).toBe(true);
          else expect(got, triggerKind).toMatchObject({ ok: false, error: { code: "OUT_OF_SCOPE" } });
        }
      });

      it("⑨ 시킨 사람이 런 도중 비활성화되면 링크 런도 NOT_FOUND — FORBIDDEN 으로 DM 이 있다는 것을 알리지 않는다", async () => {
        const fx = await dmFixture();
        const { principal } = await linkRun(mia.id, sessionLink(fx.channelId, fx.conversationId));
        expectOk(await read(principal, fx.conversationId));
        const miaMembership = and(
          eq(memberships.workspaceId, app.workspaceId),
          eq(memberships.userId, mia.id),
        );
        await app.db.update(memberships).set({ deactivatedAt: new Date() }).where(miaMembership);
        try {
          expect(await read(principal, fx.conversationId)).toMatchObject({
            ok: false,
            error: { code: "NOT_FOUND" },
          });
        } finally {
          await app.db.update(memberships).set({ deactivatedAt: null }).where(miaMembership);
        }
      });
    });

    // ── 남의 direct — DIRECT_CASES(사람 간 DM 스펙 4장) ──
    // 에이전트 DM 의 경로·wire·제어 목록(DM_CASES·WIRE_CASES·CONTROL_CASES)을 그대로 direct 에 친다 — 참여하지 않은 owner·admin·member 는
    // 모두 404(wire·제어는 NOT_FOUND), 사람 참여자 mia 는 404 가 아니다. 1:1(mia·jun)과 그룹(mia·jun·에이전트) 둘 다
    describe("남의 direct — DIRECT_CASES", () => {
      let jun: { id: string; token: string };
      beforeAll(async () => {
        jun = await userWithRole(app, `direct-jun${++n}`, "member");
      });

      /** 1:1 의 상대 — 같은 묶음은 direct 하나뿐이라(direct_key 유일) 픽스처마다 새 활성 member */
      const newPeer = async (): Promise<string> => {
        const id = uuid();
        await app.db.insert(users).values({
          id,
          workspaceId: app.workspaceId,
          handle: `peer${++n}`,
          displayName: `peer${n}`,
          authProvider: "local",
          createdAt: new Date(),
        });
        await app.db
          .insert(memberships)
          .values({ id: uuid(), workspaceId: app.workspaceId, userId: id, role: "member" });
        return id;
      };

      /** 경로마다·사람마다 새 direct. 1:1 의 런·카드는 참여하지 않은 에이전트의 것이다 — 행만 있으면 판정을 친다 */
      const directFixture = async (
        shape: "1:1" | "group",
        alsoUserIds: string[] = [],
      ): Promise<DmFixture> => {
        const agent = await newAgent();
        const direct = await createDirectChannelForTest(app.db, {
          workspaceId: app.workspaceId,
          createdBy: mia.id,
          userIds: [shape === "1:1" ? await newPeer() : jun.id, ...alsoUserIds],
          ...(shape === "group" ? { agentIds: [agent.id] } : {}),
        });
        const conversationId =
          shape === "1:1"
            ? await channelConversation(app.db, direct.id)
            : await seedConversation(app.db, direct.id);
        const root = await createUserMessage(app.db, app.bus, {
          conversationId,
          authorId: mia.id,
          bodyMd: "direct 루트",
          clientMsgId: `direct-root-${++n}`,
        });
        const run = await insertRun(app.db, {
          channelId: direct.id,
          conversationId,
          agentId: agent.id,
          triggerKind: "mention",
          triggerMessageId: root.id,
          rootMessageId: root.id,
          relayDepth: 0,
          sessionKey: adapter.sessionKeyFor(agent.providerAgentId, conversationId),
          connectionId: FAKE_GATEWAY_ID,
          requestedBy: mia.id,
          createdAt: new Date(),
        });
        const answer = await createAgentMessage(app.db, app.bus, {
          conversationId,
          agentId: agent.id,
          runId: run.id,
          bodyMd: "골라 주세요",
          externalId: `direct-answer-${++n}`,
          components: {
            blocks: [{ type: "actions", id: "row", items: [{ type: "button", id: "go", label: "진행" }] }],
          },
        });
        return { channelId: direct.id, agent, conversationId, rootId: root.id, answer, runId: run.id };
      };
      const SHAPES = ["1:1", "group"] as const;

      it.each(
        SHAPES.flatMap((shape) =>
          DM_CASES.flatMap((c) => ROLES.map((role) => [shape, c.name, role, c] as const)),
        ),
      )("%s %s — 참여하지 않은 %s 는 404", async (shape, _name, role, c) => {
        const res = await dmCall(tokens[role], await c.request(await directFixture(shape)));
        expect(res.statusCode, res.body).toBe(404);
        // 조직 주소의 오류는 코드가 소문자다(problem+json)
        expect(res.json()).toMatchObject({ code: expect.stringMatching(/^not_found$/i) });
      });

      it.each(SHAPES.flatMap((shape) => DM_CASES.map((c) => [shape, c.name, c] as const)))(
        "%s %s — 참여자 mia 는 404 가 아니다(채널 관리는 400 VALIDATION)",
        async (shape, _name, c) => {
          const res = await dmCall(mia.token, await c.request(await directFixture(shape)));
          // direct 에는 바꿀 채널 설정이 없다 — DM 에서 주인이 받는 prompt 도(사람 간 DM 스펙 4.3)
          if (c.owner === 400 || c.name.startsWith("PATCH /channels/:id {prompt}")) {
            expect(res.statusCode, res.body).toBe(400);
            expect(res.json()).toMatchObject({ code: "VALIDATION" });
          } else expect(res.statusCode, res.body).not.toBe(404);
        },
      );

      it.each(
        SHAPES.flatMap((shape) =>
          WIRE_CASES.flatMap((c) => ROLES.map((role) => [shape, c.name, role, c] as const)),
        ),
      )("wire %s %s — 참여하지 않은 %s 는 ack NOT_FOUND", async (shape, _name, role, c) => {
        const fx = await directFixture(shape);
        const socket = await connectWire(app, tokens[role]);
        sockets.push(socket);
        expect(await c.emit(socket, fx)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      });

      it.each(SHAPES.flatMap((shape) => WIRE_CASES.map((c) => [shape, c.name, c] as const)))(
        "wire %s %s — 참여자 mia 는 NOT_FOUND 가 아니다",
        async (shape, _name, c) => {
          const fx = await directFixture(shape);
          const socket = await connectWire(app, mia.token);
          sockets.push(socket);
          const res = (await c.emit(socket, fx)) as { ok: boolean; error?: { code: string } };
          expect(res.ok ? "ok" : res.error?.code, JSON.stringify(res)).not.toBe("NOT_FOUND");
        },
      );

      it.each(
        SHAPES.flatMap((shape) =>
          CONTROL_CASES.flatMap((c) => ROLES.map((role) => [shape, c.tool, role, c] as const)),
        ),
      )("제어 %s %s — 참여하지 않은 %s 는 NOT_FOUND", async (shape, _tool, role, c) => {
        const res = await controlAs(ids[role], c.tool, await c.args(await directFixture(shape)));
        expect(res).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      });

      it.each(SHAPES.flatMap((shape) => CONTROL_CASES.map((c) => [shape, c.tool, c] as const)))(
        "제어 %s %s — 참여자 mia 는 NOT_FOUND 가 아니다(채널 쓰기 도구는 VALIDATION)",
        async (shape, _tool, c) => {
          const res = await controlAs(mia.id, c.tool, await c.args(await directFixture(shape)));
          const code = res.ok ? "ok" : res.error.code;
          if (c.owner === "VALIDATION") expect(code, JSON.stringify(res)).toBe("VALIDATION");
          else expect(code, JSON.stringify(res)).not.toBe("NOT_FOUND");
        },
      );

      it("제어 — direct 런의 에이전트는 그 direct 를 읽고(시킨 사람이 참여자) mia 의 다른 direct 는 OUT_OF_SCOPE·목록 밖", async () => {
        const own = await directFixture("group");
        const other = await directFixture("group");
        const principal: Principal = {
          userId: mia.id,
          via: "agent",
          agentId: own.agent.id,
          runId: own.runId,
          outOfScope: true,
        };
        const as = (tool: string, args: object) => app.control.call(principal, tool, args);
        expectOk(await as("get_channel", { channelId: own.channelId }));
        expect(await as("get_channel", { channelId: other.channelId })).toMatchObject({
          ok: false,
          error: { code: "OUT_OF_SCOPE" },
        });
        const listed = channelIds(await as("list_channels", {}));
        expect(listed).toContain(own.channelId);
        expect(listed).not.toContain(other.channelId);
        // 시킨 사람이 참여자가 아니면 그 런의 direct 도 열리지 않는다(주체의 userId 는 런의 시킨 사람이다)
        await app.db.update(runs).set({ requestedBy: ids.admin }).where(eq(runs.id, own.runId));
        const outsider: Principal = {
          userId: ids.admin,
          via: "agent",
          agentId: own.agent.id,
          runId: own.runId,
          outOfScope: true,
        };
        expect(await app.control.call(outsider, "get_channel", { channelId: own.channelId })).toMatchObject({
          ok: false,
          error: { code: "NOT_FOUND" },
        });
        expect(channelIds(await app.control.call(outsider, "list_channels", {}))).not.toContain(
          own.channelId,
        );
      });

      /** 그룹 direct 런의 도구 승인 — 참여하지 않은 owner·admin 이 일반 채널 갈래(「admin 이상이면 결정」)로 새지 않는지(Review Focus 1) */
      const directApproval = async (alsoUserIds: string[] = []) => {
        const fx = await directFixture("group", alsoUserIds);
        const frame: ProviderApproval = {
          providerApprovalId: `plugin:${uuid()}`,
          kind: "plugin",
          sessionKey: adapter.sessionKeyFor(fx.agent.providerAgentId, fx.conversationId),
          providerAgentId: fx.agent.providerAgentId,
          conversationId: fx.conversationId,
          toolCallId: `toolu_${++n}`,
          toolName: "Write",
          pluginId: "fs",
          title: "Write 실행",
          severity: "warning",
          allowedDecisions: ["allow-once", "deny"],
          status: "pending",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        };
        adapter.emitApproval(frame);
        await vi.waitFor(async () =>
          expect(
            (await approvalStore.getApprovalByProviderId(app.db, frame.providerApprovalId))?.status,
          ).toBe("pending"),
        );
        const approval = await approvalStore.getApprovalByProviderId(app.db, frame.providerApprovalId);
        if (!approval) throw new Error("승인이 저장되지 않았다");
        expect(approval.channelId).toBe(fx.channelId);
        return approval;
      };

      it.each(ROLES)(
        "approval.resolve — 그룹 direct 에 참여하지 않은 %s 는 ack NOT_FOUND, Gateway 로 안 가고 pending 그대로",
        async (role) => {
          const approval = await directApproval();
          const socket = await connectWire(app, tokens[role]);
          sockets.push(socket);
          const sent = adapter.calls.resolveApproval.length;
          const res = await socket.emitWithAck("approval.resolve", {
            approvalId: approval.id,
            decision: "allow-once",
          });
          expect(res).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
          expect(adapter.calls.resolveApproval.length).toBe(sent);
          expect((await approvalStore.getApproval(app.db, approval.id))?.status).toBe("pending");
        },
      );

      it("approval.resolve — 그 런을 시킨 참여자 mia(member)는 결정한다 — requestedBy 가 mia, Gateway 로 간다(사람 간 DM 결정 7)", async () => {
        const approval = await directApproval();
        expect(approval.requestedBy).toBe(mia.id);
        const socket = await connectWire(app, mia.token);
        sockets.push(socket);
        const sent = adapter.calls.resolveApproval.length;
        const res = await socket.emitWithAck("approval.resolve", {
          approvalId: approval.id,
          decision: "deny",
        });
        expect(res).toMatchObject({ ok: true });
        expect(adapter.calls.resolveApproval.length).toBe(sent + 1);
        expect(await approvalStore.getApproval(app.db, approval.id)).toMatchObject({
          status: "denied",
          decidedBy: mia.id,
        });
      });

      it("approval.resolve — 시키지 않은 참여 admin 은 일반 채널 갈래(「admin 이상이면 결정」)로 새지 않는다 — FORBIDDEN, pending 그대로", async () => {
        const approval = await directApproval([ids.admin]);
        const socket = await connectWire(app, tokens.admin);
        sockets.push(socket);
        const sent = adapter.calls.resolveApproval.length;
        const res = await socket.emitWithAck("approval.resolve", {
          approvalId: approval.id,
          decision: "deny",
        });
        expect(res).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
        expect(adapter.calls.resolveApproval.length).toBe(sent);
        expect((await approvalStore.getApproval(app.db, approval.id))?.status).toBe("pending");
      });

      // ── 목록 ──
      it("GET /channels 에는 direct 가 없다 — 참여자에게도", async () => {
        const fx = await directFixture("1:1");
        const group = await directFixture("group");
        for (const token of [...ROLES.map((r) => tokens[r]), mia.token, jun.token]) {
          const res = await dmCall(token, { method: "GET", url: "/api/v1/channels" });
          expect(res.statusCode).toBe(200);
          const listed = (res.json() as { channels: Channel[] }).channels;
          expect(listed.map((c) => c.id)).not.toContain(fx.channelId);
          expect(listed.map((c) => c.id)).not.toContain(group.channelId);
          expect(listed.every((c) => c.kind === "channel")).toBe(true);
        }
      });

      it("GET /search·/me/unread·제어 list_channels·search_messages — direct 는 사람 참여자에게만", async () => {
        const fx = await directFixture("group");
        const word = `directsecret${++n}word`;
        await createUserMessage(app.db, app.bus, {
          conversationId: fx.conversationId,
          authorId: mia.id,
          bodyMd: `비밀 ${word}`,
          clientMsgId: `direct-word-${n}`,
        });
        const search = async (token: string) =>
          (
            (await dmCall(token, { method: "GET", url: `/api/v1/search?q=${word}` })).json() as SearchResult
          ).hits.map((h) => h.channelId);
        const unread = async (token: string) =>
          (await dmCall(token, { method: "GET", url: "/api/v1/me/unread" })).json() as UnreadSnapshot;
        for (const role of ROLES) {
          expect(await search(tokens[role])).toEqual([]);
          const snap = await unread(tokens[role]);
          expect(snap.conversations.map((c) => c.conversationId)).not.toContain(fx.conversationId);
          expect(snap.channels).not.toContain(fx.channelId);
          expect(channelIds(await controlAs(ids[role], "list_channels", {}))).not.toContain(fx.channelId);
          expect(hitChannels(await controlAs(ids[role], "search_messages", { q: word }))).toEqual([]);
        }
        // jun 은 글을 쓰지 않은 참여자 — mia 의 글이 그에게 읽지 않음이다
        expect(await search(jun.token)).toEqual([fx.channelId]);
        expect((await unread(jun.token)).conversations.map((c) => c.conversationId)).toContain(
          fx.conversationId,
        );
        expect(channelIds(await controlAs(jun.id, "list_channels", {}))).toContain(fx.channelId);
        expect(hitChannels(await controlAs(jun.id, "search_messages", { q: word }))).toEqual([fx.channelId]);
      });
    });

    // ── 모르는 kind(Review Focus 2 의 당겨 가는 쪽) — 서비스로는 못 만드는 kind = 'zzz' 행을 직접 넣는다 ──
    it("모르는 kind 의 채널은 만든 사람에게도 목록·검색·읽지 않음·제어 list_channels 에 없고 GET /channels/:id 는 404", async () => {
      const id = uuid();
      await app.db.insert(channels).values({
        id,
        workspaceId: app.workspaceId,
        name: "zzz",
        relayPolicy: { maxRelayTurns: 4, allowPairs: "all" },
        visibility: "public",
        createdBy: mia.id,
        createdAt: new Date(),
        dmOwnerId: mia.id,
      });
      await app.db.insert(channelMembers).values({
        id: uuid(),
        channelId: id,
        memberType: "user",
        memberId: mia.id,
        role: "member",
        joinedAt: new Date(),
      });
      const conversationId = await seedConversation(app.db, id, { createdBy: ids.owner });
      const word = `zzzsecret${++n}word`;
      await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: ids.owner,
        bodyMd: `비밀 ${word}`,
        clientMsgId: `zzz-word-${n}`,
      });
      // 글까지 일반 채널로 넣은 뒤 kind 만 바꾼다 — 계약(ChannelKind)이 모르는 값이라 서비스로는 못 만든다
      await app.db.execute(sql`UPDATE channels SET kind = 'zzz' WHERE id = ${id}`);
      for (const [token, userId] of [
        ...ROLES.map((r) => [tokens[r], ids[r]] as const),
        [mia.token, mia.id] as const,
      ]) {
        expect((await dmCall(token, { method: "GET", url: `/api/v1/channels/${id}` })).statusCode).toBe(404);
        const listed = (await dmCall(token, { method: "GET", url: "/api/v1/channels" })).json() as {
          channels: Channel[];
        };
        expect(listed.channels.map((c) => c.id)).not.toContain(id);
        const hits = (
          await dmCall(token, { method: "GET", url: `/api/v1/search?q=${word}` })
        ).json() as SearchResult;
        expect(hits.hits).toEqual([]);
        const snap = (
          await dmCall(token, { method: "GET", url: "/api/v1/me/unread" })
        ).json() as UnreadSnapshot;
        expect(snap.channels).not.toContain(id);
        expect(snap.conversations.map((c) => c.conversationId)).not.toContain(conversationId);
        expect(channelIds(await controlAs(userId, "list_channels", {}))).not.toContain(id);
      }
    });
  });
});
