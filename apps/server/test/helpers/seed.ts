import type { PushOwner } from "../../src/modules/push/service";
import {
  type Agent,
  dodokSessionKey,
  type RunnerBotDefinition,
  type RunnerEffort,
  type RunnerPermissionMode,
  type RunnerProgram,
} from "@dodok/shared";
import { randomBytes } from "node:crypto";
import { v7 as uuid } from "uuid";
import { type Db, type DbOrTx, one } from "../../src/db/client";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  channelMembers,
  channels,
  messages,
  runnerTokens,
  users,
  workspaces,
} from "../../src/db/schema";
import { createAgent, getAgent } from "../../src/modules/agents/service";
import { createProject, listProjects } from "../../src/modules/runners/projects";
import { DEFAULT_ORG_ID } from "../../src/default-org";
import { inOrg } from "./db";
import { FAKE_GATEWAY_ID, insertGateway } from "./gateways";
import { createConversation, latestOpenConversation } from "../../src/modules/conversations/store";
import { ensureSession } from "../../src/modules/sessions/service";
import type { ChannelRecord } from "../../src/modules/channels/service";
import { findOrCreateDirect } from "../../src/modules/directs/service";
import { findOrCreateDm } from "../../src/modules/dms/service";

/** 이 DB 에 첫 조직이면 그 조직, 이미 있으면 다른 조직 — 두 번째 시드는 「남의 워크스페이스」다 */
async function orgToSeed(db: Db): Promise<Db> {
  const taken = await one(db.select({ id: workspaces.id }).from(workspaces));
  return taken ? inOrg(db, uuid()) : db;
}

/** workspace·user 만 삽입한다 — 채널·에이전트는 서비스로 만드는 테스트용 */
export async function seedWorkspace(
  first: Db,
  opts: { userHandle?: string } = {},
): Promise<{ workspaceId: string; userId: string }> {
  const db = await orgToSeed(first);
  const now = new Date();
  const workspaceId = db.orgId;
  const userId = uuid();
  const handle = opts.userHandle ?? "owner";
  await db.insert(workspaces).values({ id: workspaceId, name: "w", createdAt: now });
  await db
    .insert(users)
    .values({ id: userId, workspaceId, handle, displayName: handle, authProvider: "local", createdAt: now });
  return { workspaceId, userId };
}

/** 이 조직에 사람 하나 — membership 은 없다 */
export async function addTestUser(db: Db, handle: string): Promise<string> {
  const id = uuid();
  await db.insert(users).values({
    id,
    workspaceId: db.orgId,
    handle,
    displayName: handle,
    authProvider: "local",
    createdAt: new Date(),
  });
  return id;
}

/**
 * workspace·owner user·agent·channel·channel_members(user+agent) 최소 삽입. 에이전트(OpenClaw)는 FakeAdapter 기본 연결의 Gateway
 * (FAKE_GATEWAY_ID — 없으면 넣는다)에 묶인다. opts.gatewayId 가 null 이면 연결이 빈 에이전트
 */
export async function seedChannelWithAgent(
  first: Db,
  opts: {
    agentHandle?: string;
    channelName?: string;
    gatewayId?: string | null;
    /** 이미 시드한 조직에 채널과 에이전트만 더한다(사람은 새로) — `agentHandle` 을 다르게 준다 */
    sameOrg?: boolean;
  } = {},
): Promise<{
  workspaceId: string;
  userId: string;
  agentId: string;
  channelId: string;
  conversationId: string;
}> {
  const db = opts.sameOrg ? first : await orgToSeed(first);
  const agentHandle = opts.agentHandle ?? "dev";
  const now = new Date();
  const workspaceId = db.orgId;
  const userId = uuid();
  const agentId = uuid();
  const channelId = uuid();

  if (!opts.sameOrg) await db.insert(workspaces).values({ id: workspaceId, name: "w", createdAt: now });
  await db.insert(users).values({
    id: userId,
    workspaceId,
    handle: opts.sameOrg ? `owner-${agentHandle}` : "owner",
    displayName: "owner",
    authProvider: "local",
    createdAt: now,
  });
  const gatewayId = opts.gatewayId === undefined ? ownGateway(workspaceId) : opts.gatewayId;
  if (gatewayId !== null)
    await insertGateway(db, workspaceId, {
      id: gatewayId,
      ...(opts.sameOrg && gatewayId !== FAKE_GATEWAY_ID ? { name: `Gateway ${agentHandle}` } : {}),
    });
  await db.insert(agents).values({
    id: agentId,
    workspaceId,
    provider: "openclaw",
    providerAgentId: agentHandle,
    handle: agentHandle,
    name: agentHandle,
    createdAt: now,
    gatewayId,
  });
  await db.insert(channels).values({
    id: channelId,
    workspaceId,
    name: opts.channelName ?? "general",
    relayPolicy: { maxRelayTurns: 4, allowPairs: "all" },
    visibility: "public",
    createdBy: userId,
    createdAt: now,
  });
  const conversationId = await seedConversation(db, channelId, { createdBy: userId, createdAt: now });
  await db.insert(channelMembers).values([
    { id: uuid(), channelId, memberType: "user", memberId: userId, joinedAt: now },
    { id: uuid(), channelId, memberType: "agent", memberId: agentId, joinedAt: now },
  ]);

  return { workspaceId, userId, agentId, channelId, conversationId };
}

/**
 * 채널에 열린 대화(세션) 하나를 넣고 그 id 를 돌려준다. id 는 채널 id 와 다르다 — 채널 id 를 대화 id 로 잘못 넘기는 코드가 테스트에서
 * 드러나게(0025 의 「이전 대화」만 id 가 채널 id 와 같다). createdBy 를 안 주면 채널을 만든 사람
 */
export async function seedConversation(
  db: DbOrTx,
  channelId: string,
  opts: { createdBy?: string; createdAt?: Date; title?: string } = {},
): Promise<string> {
  const createdBy =
    opts.createdBy ??
    (await one(db.select({ createdBy: channels.createdBy }).from(channels).where(eq(channels.id, channelId))))
      ?.createdBy;
  if (createdBy === undefined) throw new Error(`seedConversation: no channel ${channelId}`);
  return (
    await createConversation(db, {
      channelId,
      title: opts.title ?? "테스트 세션",
      titleSource: "user",
      createdBy: { type: "user", id: createdBy },
      createdAt: opts.createdAt ?? new Date(),
    })
  ).id;
}

/**
 * (주인, 에이전트) DM 채널 — 실제 서비스(modules/dms/service.ts findOrCreateDm)로 만든다, 허용 검사 없이. 대화는 만들지 않는다(첫
 * 보내기가 만든다). 이미 있으면 그 DM
 */
export async function createDmChannelForTest(
  db: Db,
  opts: { workspaceId: string; ownerId: string; agentId: string },
): Promise<ChannelRecord> {
  return (await findOrCreateDm(db, opts)).channel;
}

/**
 * 사람 DM·그룹 DM(kind = 'direct') 채널 — 서비스의 찾거나 만들기(findOrCreateDirect)를 검사 없이 부른다. 참여자는 createdBy·userIds·
 * agentIds, 에이전트가 없으면(한 줄기) 대화 하나도 같이 생긴다. 검사(활성 멤버·dmAccess)를 건너뛰는 것은 createDmChannelForTest 와 같은
 * 까닭이다 — membership 없는 사람·꺼진 에이전트로 판정만 보는 픽스처가 있다. 검사까지 보는 시험은 POST /directs 를 부른다
 */
export async function createDirectChannelForTest(
  db: Db,
  opts: { workspaceId: string; createdBy: string; userIds: string[]; agentIds?: string[] },
): Promise<ChannelRecord> {
  return (
    await findOrCreateDirect(db, {
      workspaceId: opts.workspaceId,
      createdBy: opts.createdBy,
      userIds: [...new Set([opts.createdBy, ...opts.userIds])],
      agentIds: opts.agentIds ?? [],
    })
  ).channel;
}

/**
 * 그 워크스페이스가 쓸 Gateway id — FakeAdapter 기본 연결(FAKE_GATEWAY_ID)이 비었거나 이 워크스페이스 것이면 그것, 다른 워크스페이스가
 * 이미 가졌으면 새 id(Gateway 는 한 워크스페이스의 것이고, 같은 Gateway 에 같은 id 에이전트는 하나뿐이다)
 */
const ownGateway = (workspaceId: string): string =>
  workspaceId === DEFAULT_ORG_ID ? FAKE_GATEWAY_ID : uuid();

/**
 * 푸시 구독의 주인(사용자 + 등록한 세션). 구독은 세션 FK 가 있어야 들어간다 — 계정의 줄이 없으면 넣고(이름과 이메일은 id 로
 * 만든 자리값) 세션 행을 새로 만든다. 부를 때마다 새 세션이다
 */
export async function seedSession(
  db: DbOrTx,
  userId: string,
  expiresAt: Date = new Date(Date.now() + 30 * 24 * 3600_000),
): Promise<PushOwner> {
  await db.login.execute(
    sql`INSERT INTO core."user" (id, name, username, email)
        VALUES (${userId}, 'seed', ${`s-${userId.replaceAll("-", "").slice(-20)}`}, ${`${userId}@seed.local`}) ON CONFLICT DO NOTHING`,
  );
  const sessionId = uuid();
  await db.login.execute(
    sql`INSERT INTO core.session (id, user_id, token, expires_at)
        VALUES (${sessionId}, ${userId}, ${uuid()}, ${expiresAt.toISOString()})`,
  );
  return { userId, sessionId };
}

/**
 * 그 채널의 열린 세션 id — 없으면 seedConversation 으로 하나 만든다. 채널 하나에 세션 하나만 쓰는 테스트가 「이 채널의 세션」을 얻는
 * 길이다(채널을 만들어도 세션은 생기지 않는다 — 채널 세션 스펙 결정 7). 세션을 둘 이상 쓰는 테스트는 seedConversation 을 직접 쓴다
 */
export async function channelConversation(db: DbOrTx, channelId: string): Promise<string> {
  return (await latestOpenConversation(db, channelId)) ?? (await seedConversation(db, channelId));
}

/**
 * `message.send` 에 실을 세션 — 답글이면 루트의 세션, 아니면 그 채널의 열린 세션(`channelConversation`). 서버는 둘 중 하나
 * (conversationId·newConversation)를 꼭 받는다(채널 세션 계획 판정 PS4 — 서버가 고르던 다리를 걷었다). 세션 하나만 쓰는 테스트의
 * 보내기가 걷기 전 다리와 같은 세션으로 가게 한다
 */
export async function sendTarget(
  db: DbOrTx,
  channelId: string,
  threadRootId?: string,
): Promise<{ conversationId: string }> {
  if (threadRootId !== undefined) {
    const root = await one(
      db
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .where(eq(messages.id, threadRootId)),
    );
    // 없는 루트 — 서버가 답할 오류(VALIDATION)를 보게 그 채널의 세션을 싣는다
    if (root) return { conversationId: root.conversationId };
  }
  return { conversationId: await channelConversation(db, channelId) };
}

/**
 * 그 에이전트의 세션 행(디스패치가 만드는 것과 같은 키) — 런 없는 정본은 서버가 만든 세션의 키로 와야 받는다(orchestrator
 * `isOwnSession`). 인바운드 없이 정본부터 보내는 테스트가 「이 세션에서 불린 적이 있다」를 먼저 둔다
 */
export async function seedAgentSession(
  db: Db,
  input: { conversationId: string; agentId: string; threadRootId?: string },
): Promise<void> {
  await ensureSession(db, { sessionKeyFor: dodokSessionKey }, input);
}

/**
 * 러너 에이전트를 실제 흐름(러너 토큰 → 프로젝트 → 에이전트)으로 만든다. runnerTokenId 를 주지 않으면 그 워크스페이스에 토큰 행을
 * 하나 넣는다. providerAgentId 는 서버가 짓는다(r-…) — 세션 키가 필요하면 돌려준 agent.providerAgentId 를 쓴다
 */
export async function createRunnerAgentForTest(
  db: Db,
  opts: {
    workspaceId: string;
    handle: string;
    name?: string;
    runnerTokenId?: string;
    rootId?: string;
    relPath?: string;
    program?: RunnerProgram;
    basePrompt?: string;
    /** 「새 세션 시작값」(세션 설정 스펙 S10) — 만들기 API 는 받지 않아 만든 뒤 행에 쓴다 */
    model?: string | null;
    effort?: RunnerEffort | null;
    permissionMode?: RunnerPermissionMode | null;
    disallowedTools?: string[];
    enabled?: boolean;
    /** 봇(러너 봇 스펙 B2) — 프로젝트 없이 러너 토큰에 묶는다. 돌려주는 projectId 는 빈 문자열 */
    bot?: RunnerBotDefinition;
  },
): Promise<{ agent: Agent; runnerTokenId: string; projectId: string }> {
  const runnerTokenId = opts.runnerTokenId ?? (await insertRunnerToken(db, opts.workspaceId));
  if (opts.bot !== undefined) {
    const bot = await createAgent(db, {
      workspaceId: opts.workspaceId,
      provider: "runner",
      runnerTokenId,
      bot: opts.bot,
      program: opts.program ?? "claude",
      handle: opts.handle,
      name: opts.name ?? opts.handle,
      ...(opts.disallowedTools === undefined ? {} : { disallowedTools: opts.disallowedTools }),
      ...(opts.enabled === undefined ? {} : { enabled: opts.enabled }),
    });
    return { agent: bot, runnerTokenId, projectId: "" };
  }
  const relPath = opts.relPath ?? opts.handle;
  const existing = (await listProjects(db, runnerTokenId)).find(
    (p) => p.archivedAt === null && p.rootId === (opts.rootId ?? "src") && p.relPath === relPath,
  );
  const project =
    existing ??
    (await createProject(db, {
      workspaceId: opts.workspaceId,
      runnerTokenId,
      rootId: opts.rootId ?? "src",
      relPath,
    }));
  const agent = await createAgent(db, {
    workspaceId: opts.workspaceId,
    provider: "runner",
    runnerProjectId: project.id,
    program: opts.program ?? "claude",
    handle: opts.handle,
    name: opts.name ?? opts.handle,
    ...(opts.basePrompt === undefined ? {} : { basePrompt: opts.basePrompt }),
    ...(opts.disallowedTools === undefined ? {} : { disallowedTools: opts.disallowedTools }),
    ...(opts.enabled === undefined ? {} : { enabled: opts.enabled }),
  });
  if (opts.model !== undefined || opts.effort !== undefined || opts.permissionMode !== undefined) {
    await db
      .update(agents)
      .set({
        ...(opts.model === undefined ? {} : { sessionDefaultModel: opts.model }),
        ...(opts.effort === undefined ? {} : { sessionDefaultEffort: opts.effort }),
        ...(opts.permissionMode === undefined ? {} : { sessionDefaultPermissionMode: opts.permissionMode }),
      })
      .where(eq(agents.id, agent.id));
    const fresh = await getAgent(db, agent.id, opts.workspaceId);
    if (!fresh) throw new Error("createRunnerAgentForTest: agent vanished");
    return {
      agent: { ...agent, ...(fresh.sessionDefaults ? { sessionDefaults: fresh.sessionDefaults } : {}) },
      runnerTokenId,
      projectId: project.id,
    };
  }
  return { agent, runnerTokenId, projectId: project.id };
}

/** 러너 토큰 행 하나 — 원문 없이(해시는 임의값). 실제 러너를 붙일 테스트는 issueRunnerToken 으로 만든다 */
export async function insertRunnerToken(db: DbOrTx, workspaceId: string, label = "laptop"): Promise<string> {
  const id = uuid();
  await db.insert(runnerTokens).values({
    id,
    workspaceId,
    label,
    hash: randomBytes(32).toString("hex"),
    prefix: "abcdef",
    createdAt: new Date(),
    lastUsedAt: null,
    revokedAt: null,
  });
  return id;
}
