import type { StoredChannelKind } from "../auth/channel-access";
import {
  BOARD_WAKES_PER_DAY,
  type ApprovalDecision,
  type BoardActivityKind,
  type BoardAnswer,
  type BoardAttentionReason,
  type BoardItemOrigin,
  type BoardItemStatus,
  type BoardScan,
  type BoardSelfAdd,
  type BoardLink,
  type BoardQuestion,
  type BoardTreeStatus,
  type ProjectPathIssue,
  type ProjectError,
  type ProjectPr,
  type ProjectPrError,
  type ProjectStatus,
  type Attachment,
  type AutomationKind,
  type AutomationSchedule,
  AutomationSession,
  type AutomationStatus,
  type ComponentState,
  type ComponentsV1,
  type DmAccess,
  type DocumentRemoved,
  type MentionSet,
  type OpsEvent,
  type OpsEventKind,
  type OpsSeverity,
  type RelayPolicy,
  type RunnerBotDefinition,
  type RunnerPermissionMode,
  type RunnerProgram,
  type SessionLayout,
  type SessionPolicy,
  type SidebarLayout,
  type StatusMode,
  type StoredSurfaceComponent,
  type SurfaceFills,
  type SurfacePolicy,
  type RunEvent,
  type RunUsage,
  type SystemMeta,
} from "@dodok/shared";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  timestamp,
  unique,
  uniqueIndex,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";
import { loginSession } from "./core-schema";
import { mapBotSecrets, seal, unseal } from "./secrets";
import { jsonText, storable } from "./storable";

/**
 * PostgreSQL 의 스키마(0.3.0). 규칙은 계획서(docs/superpowers/specs/2026-12-25-saas-readiness-design.md) 「PostgreSQL 스키마」 절이다.
 * - 조직의 테이블은 모두 `org_id` 를 갖고, 외래 키와 유일 제약과 인덱스가 그것으로 시작한다. 토큰 해시만 전체에서 하나다 — 해시로 조직을 찾는다
 * - 새 조직 테이블은 그것을 만드는 마이그레이션에서 `core.enable_tenant_rls` 까지 부른다. 빠뜨리면 test/pg-isolation.test.ts 가 잡는다
 * - `ON DELETE SET NULL` 은 drizzle-kit 이 만든 SQL 을 `SET NULL (부모 열)` 로 고친다 — 그대로 두면 `org_id` 까지 비우려다 실패한다
 */

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** 주소나 본문으로 온 ID 를 `uuid` 열과 견줄 때 — 모양이 틀리면 NULL 이라 어느 줄과도 같지 않다(없는 것으로 답한다) */
export const asUuid = (value: string): string | null => (UUID_RE.test(value) ? value : null);
/**
 * drizzle 의 `uuid` 는 모양이 틀린 값에 DB 오류(500)를 낸다. 견주는 값은 `asUuid` 처럼 「없음」이 된다. 넣을 때도 NULL 이 되므로, 꼭 있어야 하는
 * 열은 DB 가 막는다
 */
const uuid = customType<{ data: string; driverData: string | null }>({
  dataType: () => "uuid",
  toDriver: asUuid,
});

/** 글자는 바이트 순으로 줄 세운다 — SQLite 와 같고, DB 의 로캘에 따라 달라지지 않는다 */
const str = customType<{ data: string }>({ dataType: () => 'text COLLATE "C"', toDriver: storable });
const INT_MAX = 2 ** 31 - 1;
/** 순번 — 클라이언트가 준 커서와 견준다. `integer` 를 넘는 수를 그대로 보내면 DB 오류(500)라 끝값으로 줄인다. 견주는 결과는 같다 */
const seqNumber = customType<{ data: number }>({
  dataType: () => "integer",
  toDriver: (n) => Math.min(Math.max(Math.trunc(n), -INT_MAX), INT_MAX),
});
/** 밀리초까지만 — JS Date 와 정확히 오간다 */
const ts = (name: string) => timestamp(name, { withTimezone: true, precision: 3, mode: "date" });
const jsonb = customType<{ data: unknown }>({ dataType: () => "jsonb", toDriver: jsonText });
const json = <T>(name: string) => jsonb(name).$type<T>();
/** 암호문으로 저장하는 글자(secrets.ts) — 코드에는 늘 푼 값이 보인다. 같은 값도 암호문이 매번 달라 SQL 로 견줄 수 없다 */
const gatewayToken = customType<{ data: string; driverData: string }>({
  dataType: () => 'text COLLATE "C"',
  toDriver: (plain) => seal(storable(plain), "gateways.token"),
  fromDriver: (stored) => unseal(stored, "gateways.token"),
});
const linkToken = customType<{ data: string; driverData: string }>({
  dataType: () => 'text COLLATE "C"',
  toDriver: (plain) => seal(storable(plain), "document_links.token"),
  fromDriver: (stored) => unseal(stored, "document_links.token"),
});
/** 봇 정의 — MCP 서버의 헤더와 환경 변수 값만 암호문이다 */
const botDefinition = customType<{ data: RunnerBotDefinition; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (bot) => jsonText(mapBotSecrets(bot, (v) => seal(storable(v), "agents.runner_bot"))),
  fromDriver: (stored) => mapBotSecrets(stored, (v) => unseal(v, "agents.runner_bot")) as RunnerBotDefinition,
});
/**
 * 조직 — 코드에서는 지금까지처럼 `workspaceId` 라고 부른다(API 계약의 이름이다). 적지 않고 넣으면 지금 트랜잭션의 조직이다. DB 의 기본값이
 * 아니라 문장에 들어가는 식이라, 조직 없이 넣으면 NOT NULL 과 정책이 막는다
 */
const orgId = () =>
  uuid("org_id")
    .notNull()
    .$default(() => sql`nullif(current_setting('app.org_id', true), '')::uuid`);

// 로그인(Better Auth)의 넷은 사람의 것이라 org_id 가 없다. id 는 user 만 우리가 정한 UUID 다 — users.id 와 같다
export const user = pgTable("user", {
  id: uuid("id").primaryKey(),
  name: str("name").notNull(),
  email: str("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: str("image"),
  createdAt: ts("created_at").defaultNow().notNull(),
  updatedAt: ts("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const session = pgTable(
  "session",
  {
    id: str("id").primaryKey(),
    expiresAt: ts("expires_at").notNull(),
    token: str("token").notNull().unique(),
    createdAt: ts("created_at").defaultNow().notNull(),
    updatedAt: ts("updated_at")
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: str("ip_address"),
    userAgent: str("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable(
  "account",
  {
    id: str("id").primaryKey(),
    accountId: str("account_id").notNull(),
    providerId: str("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: str("access_token"),
    refreshToken: str("refresh_token"),
    idToken: str("id_token"),
    accessTokenExpiresAt: ts("access_token_expires_at"),
    refreshTokenExpiresAt: ts("refresh_token_expires_at"),
    scope: str("scope"),
    password: str("password"),
    createdAt: ts("created_at").defaultNow().notNull(),
    updatedAt: ts("updated_at")
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: str("id").primaryKey(),
    identifier: str("identifier").notNull(),
    value: str("value").notNull(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
    updatedAt: ts("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const workspaces = pgTable("workspaces", {
  /** 조직의 id 다 — 다른 테이블의 org_id 가 가리킨다 */
  id: uuid("org_id").primaryKey(),
  name: str("name").notNull(),
  createdAt: ts("created_at").notNull(),
  /** 운영 설정 { dailyRunLimit?, timeZone? } — 망가진 값도 읽을 수 있게 json 모드가 아니다(modules/ops/settings.ts 가 파싱) */
  opsJson: str("ops_json").notNull().default("{}"),
});

export const users = pgTable(
  "users",
  {
    id: uuid("id").notNull(),
    workspaceId: orgId(),
    handle: str("handle").notNull(),
    displayName: str("display_name").notNull(),
    email: str("email"),
    authProvider: str("auth_provider").notNull(),
    avatarUrl: str("avatar_url"),
    createdAt: ts("created_at").notNull(),
    // 상태(프로필 스펙 2장) — 수동 모드·만료는 본인에게만 간다(people.changed 에 싣지 않는다). until 이 지난 값은 없는 것으로 읽는다
    statusMode: str("status_mode").$type<StatusMode>().notNull().default("auto"),
    statusModeUntil: ts("status_mode_until"),
    statusEmoji: str("status_emoji"),
    statusText: str("status_text"),
    statusTextUntil: ts("status_text_until"),
    // 방해 금지여도 도구 승인 푸시는 받는다(결정 7 — 승인을 놓치면 런이 멈춰 기다린다)
    dndAllowApprovals: boolean("dnd_allow_approvals").notNull().default(true),
  },
  (t) => [
    uniqueIndex("users_ws_handle").on(t.workspaceId, t.handle),
    // email 이 NULL 인 행은 여럿이어도 된다 — 유일 인덱스는 NULL 을 서로 다르게 본다
    uniqueIndex("users_ws_email").on(t.workspaceId, t.email),
    primaryKey({ columns: [t.workspaceId, t.id] }),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
  ],
);

export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    userId: uuid("user_id").notNull(),
    role: str("role").notNull(),
    /**
     * 비활성화한 시각 — null 이면 활성. 비활성 membership 은 인증 자리(auth/roles.ts roleOf)가 없는 것처럼 본다. 역할·채널 참여는
     * 남아 다시 활성화하면 그대로 돌아온다(채널 보관·멤버 비활성화 스펙 「멤버 비활성화」 절)
     */
    deactivatedAt: ts("deactivated_at"),
    // 「목록에서 지우기」 한 시각 — 비활성 행에만 둔다. 목록 응답이 거르고, 되살리기(보관 해제·다시 활성화)가 비운다
    hiddenAt: ts("hidden_at"),
  },
  (t) => [
    uniqueIndex("memberships_ws_user").on(t.workspaceId, t.userId),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ columns: [t.workspaceId, t.userId], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/**
 * OpenClaw Gateway 연결(멀티 Gateway 스펙 「gateways (새 표)」 절) — id 가 어댑터 계약의 연결 id 다. token 은 Gateway 공유 토큰이고 암호문으로
 * 저장한다. API 응답·로그·사건·wire 에 싣지 않는다. owner_user_id 는 그 연결의 주인(만든 사람), approved_at 이
 * 비어 있으면 서버가 접속하지 않는다(연결 탭 통합 스펙 5.1·5.4 — member 가 만든 것은 admin 이상의 승인 뒤에)
 */
export const gateways = pgTable(
  "gateways",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    name: str("name").notNull(),
    url: str("url").notNull(),
    token: gatewayToken("token").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    ownerUserId: uuid("owner_user_id"),
    approvedAt: ts("approved_at"),
    approvedBy: uuid("approved_by"),
    lastVersion: str("last_version"),
    /** 플러그인 「업데이트 대기」 — runner_tokens 의 같은 열과 뜻이 같다(modules/connections/update-queue.ts) */
    updateQueuedAt: ts("update_queued_at"),
    updateQueuedBy: uuid("update_queued_by"),
    updateSentAt: ts("update_sent_at"),
    updateTarget: str("update_target"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("gateways_ws_name").on(t.workspaceId, t.name),
    unique("gateways_org_id_id").on(t.workspaceId, t.id),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ columns: [t.workspaceId, t.ownerUserId], foreignColumns: [users.workspaceId, users.id] }),
    foreignKey({ columns: [t.workspaceId, t.approvedBy], foreignColumns: [users.workspaceId, users.id] }),
    foreignKey({ columns: [t.workspaceId, t.updateQueuedBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

export const agents = pgTable(
  "agents",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    provider: str("provider").notNull(),
    providerAgentId: str("provider_agent_id").notNull(),
    handle: str("handle").notNull(),
    name: str("name").notNull(),
    avatarUrl: str("avatar_url"),
    basePrompt: str("base_prompt"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: ts("created_at").notNull(),
    // 러너 에이전트가 묶인 러너 토큰 — 그 토큰의 러너만 맡는다(만들 때 프로젝트의 러너로 정한다). 폐기돼도 남는다
    runnerTokenId: uuid("runner_token_id"),
    // OpenClaw 에이전트를 맡은 Gateway — null 이면 연결이 빈 에이전트(Gateway 를 지웠다 — 옮기기를 기다린다)
    gatewayId: uuid("gateway_id"),
    // 보관(삭제)한 시각 — null 이면 살아 있다. 보관해도 행·핸들·채널 참여·세션은 남아 되살리면 그대로 돌아온다
    archivedAt: ts("archived_at"),
    // 누가 이 에이전트와 DM 을 여나(shared DmAccess) — 기본 admins: 러너 에이전트는 누군가의 머신에서 도구를 돌린다(에이전트 DM 스펙 결정 4)
    dmAccess: str("dm_access").$type<DmAccess>().notNull().default("admins"),
    // 러너 에이전트가 돌리는 프로그램 — 러너면 값(서비스가 지킨다), OpenClaw 면 null
    program: str("program").$type<RunnerProgram>(),
    // 러너 에이전트의 프로젝트(러너 일반화 계획 판정 PR4). DB 는 nullable — 「보관되지 않은 러너 에이전트는 프로젝트가 있다」는 서비스가
    // 지킨다(0031 이 프로젝트 없는 옛 러너 에이전트를 보관했다). 금지 도구와 함께 run.start.agent 의 에이전트 쪽 정본 — 모델·effort·권한
    // 모드는 대화마다(conversation_agent_settings), 없으면 아래 「새 세션 시작값」(세션 설정 스펙 S10)
    runnerProjectId: uuid("runner_project_id"),
    // 러너 봇의 정의(러너 봇 스펙 B2·B3) — not null 이면 봇이다(B11): runner_project_id 는 null 이고 봇 폴더(러너의 botsDir/<provider_agent_id>)
    // 에서 돈다. 프로젝트 없는 옛 러너 에이전트(0031)는 이 칸도 null 이다 — 봇에는 「옛 것」 뜻을 쓰지 않는다
    runnerBot: botDefinition("runner_bot"),
    disallowedToolsJson: json<string[]>("disallowed_tools_json").notNull().default([]),
    // 러너 에이전트의 「작업 디렉터리 밖 접근 허용」 — run.start.agent.allowOutsideWorkdir. 러너 천장이 열어야 런에 쓰인다(어댑터·러너가 거절)
    allowOutsideWorkdir: boolean("allow_outside_workdir").notNull().default(false),
    // 새 세션 시작값 — 설정 행이 없는 대화가 이 값으로 돈다. 모두 null 이면 프로그램 기본·권한 「기본」(min(default, 러너 상한))
    sessionDefaultModel: str("session_default_model"),
    sessionDefaultEffort: str("session_default_effort"),
    sessionDefaultPermissionMode: str("session_default_permission_mode").$type<RunnerPermissionMode>(),
    // 만든 사람(소유자) — 기록 전에 만든 에이전트는 null(마이그레이션이 채우지 않는다 — 사실이 아닌 기록이 생긴다). 따로 권한은 없다
    createdBy: uuid("created_by"),
    // base_prompt(에이전트 지시)가 바뀔 때만 +1 — 러너 세션이 이 값과 다르게 시작했으면 새로 연다(계획 판정 PR2)
    instructionsRevision: integer("instructions_revision").notNull().default(0),
    // 런 상한(분) — null 이면 상한이 없다(기본). 사람 「중지」·queued·finalizing 상한은 이 값과 따로다
    runTimeoutMinutes: integer("run_timeout_minutes"),
    // 「목록에서 지우기」 한 시각 — 비활성 행에만 둔다. 목록 응답이 거르고, 되살리기(보관 해제·다시 활성화)가 비운다
    hiddenAt: ts("hidden_at"),
  },
  (t) => [
    uniqueIndex("agents_ws_handle").on(t.workspaceId, t.handle),
    // 에이전트의 정체는 「연결 + 제공자 쪽 id」다 — 두 Gateway 의 main 은 둘 다 등록된다. 러너는 id 로 에이전트를 가져가므로 워크스페이스에 하나.
    // 대소문자 무시는 등록(createAgent)이 본다
    uniqueIndex("agents_openclaw_gateway_agent")
      .on(t.workspaceId, t.gatewayId, t.providerAgentId)
      .where(sql`provider = 'openclaw'`),
    uniqueIndex("agents_runner_ws_agent")
      .on(t.workspaceId, t.provider, t.providerAgentId)
      .where(sql`provider = 'runner'`),
    unique("agents_org_id_id").on(t.workspaceId, t.id),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({
      columns: [t.workspaceId, t.runnerTokenId],
      foreignColumns: [runnerTokens.workspaceId, runnerTokens.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.gatewayId],
      foreignColumns: [gateways.workspaceId, gateways.id],
    }).onDelete("set null"),
    foreignKey({
      columns: [t.workspaceId, t.runnerProjectId],
      foreignColumns: [runnerProjects.workspaceId, runnerProjects.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.createdBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

export const channels = pgTable(
  "channels",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    name: str("name").notNull(),
    topic: str("topic"),
    prompt: str("prompt"),
    relayPolicy: json<RelayPolicy>("relay_policy_json").notNull(),
    visibility: str("visibility").notNull(),
    createdBy: uuid("created_by").notNull(),
    lastSeq: seqNumber("last_seq").notNull().default(0), // 메시지 seq 카운터
    promptRevision: integer("prompt_revision").notNull().default(1), // prompt·promptOverride·relayPolicy 가 바뀔 때마다 +1
    createdAt: ts("created_at").notNull(),
    // 보관한 시각 — null 이면 살아 있다. 보관해도 메시지·스레드·런·멤버·세션·첨부는 남아 보관 해제하면 그대로 돌아온다
    archivedAt: ts("archived_at"),
    // 누가 새 세션을 만드나(채널 세션 스펙 「권한」 장) — 세션 관리자는 channel_members.role
    sessionPolicy: json<SessionPolicy>("session_policy_json").notNull().default({ create: "members" }),
    // dm 이면 주인 사람 하나 + 에이전트 하나의 1:1 — 읽기 판정은 auth/channel-access.ts 한 곳이다. 두 id 는 dm 일 때만 값이 있다
    kind: str("kind").$type<StoredChannelKind>().notNull().default("channel"),
    dmOwnerId: uuid("dm_owner_id"),
    dmAgentId: uuid("dm_agent_id"),
    // direct 의 참여자 묶음 열쇠(사람 간 DM 스펙 3.1) — 만드는 함수는 modules/directs/service.ts directKey 하나. direct 가 아니면 null
    directKey: str("direct_key"),
    // 「목록에서 지우기」 한 시각 — 비활성 행에만 둔다. 목록 응답이 거르고, 되살리기(보관 해제·다시 활성화)가 비운다
    hiddenAt: ts("hidden_at"),
  },
  // (주인, 에이전트)마다 DM 하나, 참여자 묶음마다 direct 하나 — 동시에 두 번 열어도 행은 하나다
  (t) => [
    uniqueIndex("channels_dm_pair")
      .on(t.workspaceId, t.dmOwnerId, t.dmAgentId)
      .where(sql`kind = 'dm'`),
    uniqueIndex("channels_direct_key")
      .on(t.workspaceId, t.directKey)
      .where(sql`kind = 'direct'`),
    unique("channels_org_id_id").on(t.workspaceId, t.id),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ columns: [t.workspaceId, t.createdBy], foreignColumns: [users.workspaceId, users.id] }),
    foreignKey({ columns: [t.workspaceId, t.dmOwnerId], foreignColumns: [users.workspaceId, users.id] }),
    foreignKey({ columns: [t.workspaceId, t.dmAgentId], foreignColumns: [agents.workspaceId, agents.id] }),
  ],
);

/**
 * 채널 아래의 대화(세션 — 채널 세션 스펙 2.1). 채널의 메시지·런·에이전트 세션은 모두 대화 하나에 속한다. 0025 가 기존 채널마다
 * id 가 그 채널 id 와 같은 「이전 대화」를 만들었다 — 저장된 세션 키(`…:channel:<id>`)가 새로 계산한 키와 그대로 맞는다
 */
export const conversations = pgTable(
  "conversations",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    title: str("title").notNull(),
    titleSource: str("title_source").notNull(), // "user" | "auto"
    createdByType: str("created_by_type").notNull(), // "user" | "automation" | "agent"(서브세션을 열었거나 자동화의 글로 새 세션을 연 에이전트)
    createdById: uuid("created_by_id").notNull(), // 사용자 id 또는 자동화 id — FK 가 아니다(자동화를 지워도 대화는 남는다)
    createdAt: ts("created_at").notNull(),
    lastMessageAt: ts("last_message_at"), // 목록 정렬(최근 활동순). 메시지가 없으면 null
    lastSeq: seqNumber("last_seq").notNull().default(0), // 이 대화에 마지막으로 저장된 메시지의 seq(채널 seq 를 같이 쓴다)
    closedAt: ts("closed_at"), // null 이면 열림
    closedBy: uuid("closed_by"),
    // 「목록에서 지우기」 한 시각 — 비활성 행에만 둔다. 목록 응답이 거르고, 되살리기(보관 해제·다시 활성화)가 비운다
    hiddenAt: ts("hidden_at"),
    // 서브세션(서브세션 스펙) — 부모 대화가 있으면 서브세션이다. 최상위 세션은 부모·출발 글·브리프가 null, depth 0
    parentConversationId: uuid("parent_conversation_id"),
    originMessageId: uuid("origin_message_id"), // 서브세션을 연 본 세션 쪽 글(앵커 글) — FK 가 아니다
    depth: integer("depth").notNull().default(0),
    brief: str("brief"),
    resultText: str("result_text"), // 닫을 때의 결과(예약 때 먼저 저장한다)
    closePendingRunId: uuid("close_pending_run_id"), // close_subsession 을 부른 런 — 그 런이 끝나면 닫힌다(닫기 예약)
    attentionNotifiedAt: ts("attention_notified_at"), // 「확인 필요」 알림을 보낸 시각 — 새 런이 서면 비운다(알림 중복 방지)
    /** 이 서브세션이 실행되는 현황판의 워크트리. 열 때 정하고 바꾸지 않는다 — Claude 의 세션이 폴더마다 따로다 */
    worktreeProjectId: uuid("worktree_project_id"),
  },
  // 서로를 가리키는 테이블이라 타입을 적어 둔다 — 추론하면 고리가 된다
  (t): PgTableExtraConfigValue[] => [
    index("conversations_worktree")
      .on(t.workspaceId, t.worktreeProjectId)
      .where(sql`worktree_project_id IS NOT NULL`),
    foreignKey({
      name: "conversations_worktree_fk",
      columns: [t.workspaceId, t.worktreeProjectId],
      foreignColumns: [runnerProjects.workspaceId, runnerProjects.id],
    }),
    index("conversations_channel_open_recent").on(t.workspaceId, t.channelId, t.closedAt, t.lastMessageAt),
    index("conversations_parent").on(t.workspaceId, t.parentConversationId),
    unique("conversations_org_id_id").on(t.workspaceId, t.id),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.parentConversationId],
      foreignColumns: [t.workspaceId, t.id],
    }),
  ],
);

/**
 * 서브세션의 참여 에이전트(서브세션 스펙 「데이터」) — 맡은 에이전트(delegatee)와 위임자(delegator). 사람이 연 서브세션은 delegatee 만.
 * 서브세션에서는 이 에이전트만 자동 응답한다
 */
export const subsessionAgents = pgTable(
  "subsession_agents",
  {
    workspaceId: orgId(),
    conversationId: uuid("conversation_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    role: str("role").notNull().$type<"delegatee" | "delegator">(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conversationId, t.agentId] }),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete("cascade"),
  ],
);

export const agentSessions = pgTable(
  "agent_sessions",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    sessionKey: str("session_key").notNull(), // agent:<providerAgentId>:dodok:channel:<conversationId>[:thread:<rootId>] — shared dodokSessionKey
    promptRevisionAtStart: integer("prompt_revision_at_start").notNull(), // 세션이 마지막으로 새로 시작됐을 때(첫 턴·리셋 뒤)의 채널 프롬프트 리비전
    instructionsRevisionAtStart: integer("instructions_revision_at_start").notNull().default(0), // 같은 때의 에이전트 지시 리비전(agents.instructions_revision)
    providerSessionId: str("provider_session_id"), // sessionId (리셋 뒤에도 유지되므로 식별용으로만)
    historyCursor: str("history_cursor"), // chat.history deltaCursor (오면 저장, 최적화용)
    lastSyncedAt: ts("last_synced_at"),
    threadRootId: uuid("thread_root_id"), // 스레드 하위 세션이면 그 루트 메시지 id, 채널 세션은 null
    // 이 시각 뒤에 달린 리액션만 다음 런에 싣는다. null 이면 실을 것이 없는 것으로 읽는다 — 옛 리액션을 한꺼번에 싣는 쪽으로 틀리지 않게
    reactionsSeenAt: ts("reactions_seen_at"),
    // 대화 세션만 — 이 시각 뒤에 그 대화의 스레드에 달린 답글을 다음 런의 「스레드 소식」에 싣는다(리액션 커서와 범위가 달라 따로 둔다).
    // null 이면 싣지 않고 지금으로 채운다. 스레드 세션 행에도 열은 있지만 쓰지 않는다
    threadRepliesSeenAt: ts("thread_replies_seen_at"),
    // 이 세션에 지난번 받아들여진 런이 실은 마지막 글(트리거 글·상호작용이면 카드가 달린 글)의 시각 — 다음 런의 context.deliveredUpTo.
    // 받는 쪽이 세션을 이어 간다고 확신할 때만 그 시각까지의 글과 자기 글을 빼고 싣는다. null 이면 싣지 않는다(새 세션·리셋 뒤 — 전부)
    deliveredUpTo: ts("delivered_up_to"),
    // 이 시각 뒤에 고쳐지거나 지워진 글(그 세션이 이미 받았을 수 있는 것)을 다음 런의 「고쳐지거나 지워진 글」에 싣는다(메시지 수정·삭제 5.4).
    // null 이면 싣지 않고 지금으로 채운다 — 리액션 커서와 같은 규칙
    editsSeenAt: ts("edits_seen_at"),
    // 위의 세션 id·커서·리비전이 어느 프로그램의 것인가 — 다른 프로그램의 것은 agent_program_sessions 에서 쉰다. null 이면(0.8.0 까지의
    // 행, OpenClaw) 에이전트의 프로그램이다
    program: str("program").$type<RunnerProgram>(),
  },
  (t) => [
    unique("agent_sessions_org_id_id").on(t.workspaceId, t.id),
    uniqueIndex("agent_sessions_conversation_agent_thread").on(
      t.workspaceId,
      t.conversationId,
      t.agentId,
      t.threadRootId,
    ),
    // 유일 인덱스는 NULL 끼리를 서로 다르다고 봐서 위 인덱스만으로는 대화 세션 행이 둘 생길 수 있다 — 대화 세션만 따로 막는다.
    // coalesce 표현식 인덱스는 drizzle-kit 이 쉼표에서 SQL 을 깨뜨린다. onConflict 는 targetWhere 로 이 인덱스를 고른다(sessions/service.ts)
    uniqueIndex("agent_sessions_conversation_session")
      .on(t.workspaceId, t.conversationId, t.agentId)
      .where(sql`thread_root_id IS NULL`),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
  ],
);

/**
 * 쉬고 있는 프로그램 세션(실행 프로그램 스펙 5.3) — 세션이 다른 프로그램으로 바뀌면 agent_sessions 의 값을 여기 두고, 돌아오면 되찾아
 * 이어 간다. 지금 프로그램의 것은 agent_sessions 에만 있어, 이 표를 모르는 앞 버전으로 되돌려도 대화가 이어진다
 */
export const agentProgramSessions = pgTable(
  "agent_program_sessions",
  {
    workspaceId: orgId(),
    sessionId: uuid("session_id").notNull(),
    program: str("program").$type<RunnerProgram>().notNull(),
    providerSessionId: str("provider_session_id"),
    promptRevisionAtStart: integer("prompt_revision_at_start").notNull(),
    instructionsRevisionAtStart: integer("instructions_revision_at_start").notNull(),
    deliveredUpTo: ts("delivered_up_to"),
    reactionsSeenAt: ts("reactions_seen_at"),
    threadRepliesSeenAt: ts("thread_replies_seen_at"),
    editsSeenAt: ts("edits_seen_at"),
    parkedAt: ts("parked_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.sessionId, t.program] }),
    foreignKey({
      columns: [t.workspaceId, t.sessionId],
      foreignColumns: [agentSessions.workspaceId, agentSessions.id],
    }).onDelete("cascade"),
  ],
);

/** 에이전트의 프로그램이 아닌 프로그램마다 기억하는 모델과 추론 강도 */
export type ProgramChoices = Partial<Record<RunnerProgram, { model: string | null; effort: string | null }>>;

/**
 * 대화 × 러너 에이전트의 세션 설정(세션 설정 스펙 5.1) — 행이 없으면 에이전트의 「새 세션 시작값」. null 은 「기본」이다. 채널에서
 * 에이전트를 빼거나 보관해도 남고(다시 넣으면 돌아온다), 대화와 함께 지워진다
 */
export const conversationAgentSettings = pgTable(
  "conversation_agent_settings",
  {
    workspaceId: orgId(),
    conversationId: uuid("conversation_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    model: str("model"),
    effort: str("effort"),
    permissionMode: str("permission_mode").$type<RunnerPermissionMode>(),
    // 이 세션의 프로그램 — null 이면 에이전트의 프로그램. model·effort 열은 늘 에이전트의 프로그램이 쓰는 값이고, 다른 프로그램이 쓰는 값은
    // program_choices 에 둔다. 0.11.0 까지의 서버로 되돌리면 에이전트의 프로그램으로 돌므로 다른 프로그램의 모델 이름이 섞이지 않는다
    program: str("program").$type<RunnerProgram>(),
    programChoices: json<ProgramChoices>("program_choices"),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conversationId, t.agentId] }),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.updatedBy],
      foreignColumns: [users.workspaceId, users.id],
    }).onDelete("set null"),
  ],
);

/**
 * 세션에 초대한 에이전트(세션 에이전트 초대 스펙 5.1) — 채널 멤버가 아닌 에이전트를 일반 채널의 대화 하나(와 그 스레드)에만 부른다.
 * 채널 멤버(channel_members)와 따로 둬 기본이 「다른 세션에는 안 보임」이다. 대화·에이전트와 함께 지워지고, 보관한 에이전트의 행은
 * 남아 되살리면 돌아온다. 그 에이전트를 채널 멤버로 넣으면 그 채널의 행을 지운다(I12)
 */
export const conversationAgents = pgTable(
  "conversation_agents",
  {
    workspaceId: orgId(),
    conversationId: uuid("conversation_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    invitedBy: uuid("invited_by"),
    invitedAt: ts("invited_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conversationId, t.agentId] }),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.invitedBy],
      foreignColumns: [users.workspaceId, users.id],
    }).onDelete("set null"),
  ],
);

export const channelMembers = pgTable(
  "channel_members",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    memberType: str("member_type").notNull(),
    memberId: uuid("member_id").notNull(),
    promptOverride: str("prompt_override"),
    autoRespond: boolean("auto_respond").notNull().default(false),
    aliases: json<string[]>("aliases_json").notNull().default([]),
    // 사람 행만 — "member" | "manager"(그 채널의 세션 관리자, 채널 세션 스펙 「권한」 장). 에이전트 행은 null
    role: str("role"),
    // 비공개 채널의 채널 관리자(사람 행만) — 내보내기와 공개로 바꾸기를 맡는다. role 의 세션 관리자와 다르다
    channelAdmin: boolean("channel_admin").notNull().default(false),
    joinedAt: ts("joined_at").notNull(),
  },
  (t) => [
    uniqueIndex("channel_members_unique").on(t.workspaceId, t.channelId, t.memberType, t.memberId),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
  ],
);

/**
 * 사용자 × 대화(세션)의 읽음 위치(읽지 않음 스펙 「channel_reads (새 표·새 마이그레이션)」 절을 채널 세션 계획 태스크 7 이 대화 단위로 옮긴 것) —
 * last_read_seq 는 커지기만 하고 그 대화의 last_seq 로 깎는다(modules/reads/store.ts markRead). seq 는 채널 하나의 번호라 채널 단위로 두면
 * 세션 A 의 읽음이 seq 가 더 낮은 B 의 글까지 읽음으로 만든다. 행이 없으면 0 으로 본다. 비활성화·보관·닫기는 행을 건드리지 않는다
 */
export const conversationReads = pgTable(
  "conversation_reads",
  {
    workspaceId: orgId(),
    userId: uuid("user_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    lastReadSeq: seqNumber("last_read_seq").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId, t.conversationId] }),
    foreignKey({
      columns: [t.workspaceId, t.userId],
      foreignColumns: [users.workspaceId, users.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
  ],
);

export const messages = pgTable(
  "messages",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    seq: seqNumber("seq").notNull(),
    kind: str("kind").notNull(),
    authorType: str("author_type").notNull(),
    authorId: uuid("author_id"),
    bodyMd: str("body_md").notNull(),
    mentions: json<MentionSet>("mentions_json").notNull(),
    attachments: json<Attachment[]>("attachments_json").notNull().default([]),
    components: json<ComponentsV1>("components_json"),
    componentState: json<ComponentState>("component_state_json"),
    systemMeta: json<SystemMeta>("system_meta_json"),
    replyTo: uuid("reply_to"),
    runId: uuid("run_id"),
    clientMsgId: str("client_msg_id"),
    externalId: str("external_id"),
    threadRootId: uuid("thread_root_id"), // 스레드 답글이면 같은 대화의 루트(thread_root_id 가 null 인 메시지) id
    // 1 = 채널(세션) 타임라인에도 보이는 사람 스레드 답글(스레드 글 채널에도 보이기 설계). 사람 답글에만 1 이 된다
    alsoInChannel: integer("also_in_channel").notNull().default(0),
    /** 에이전트가 먼저 보낸 글(자동화의 announce) — 하루 한도를 세는 데만 쓰고 API 에는 내지 않는다 */
    proactive: boolean("proactive").notNull().default(false),
    createdAt: ts("created_at").notNull(),
    editedAt: ts("edited_at"),
    // 지운 글(메시지 수정·삭제 스펙 5.1) — 행은 남기고(스레드 답글·흔적 줄이 기댄다) 본문·첨부·반응을 비운다. deleted_by 는 지운 사람(user id) —
    // 에이전트 알림의 by. 되살리는 길은 없다
    deletedAt: ts("deleted_at"),
    deletedBy: uuid("deleted_by"),
  },
  (t) => [
    uniqueIndex("messages_channel_seq").on(t.workspaceId, t.channelId, t.seq),
    uniqueIndex("messages_author_client_msg").on(t.workspaceId, t.authorId, t.clientMsgId),
    uniqueIndex("messages_external_id").on(t.workspaceId, t.externalId),
    index("messages_run").on(t.workspaceId, t.runId),
    index("messages_channel_thread_seq").on(t.workspaceId, t.channelId, t.threadRootId, t.seq),
    index("messages_conversation_thread_seq").on(t.workspaceId, t.conversationId, t.threadRootId, t.seq),
    // 세션 타임라인(listMessages channel 범위) — 루트 + 채널에도 보낸 답글을 대화 안 seq 순으로. 조건이 질의와 같아야 색인을 탄다
    index("messages_conversation_channel_seq")
      .on(t.workspaceId, t.conversationId, t.seq)
      .where(sql`thread_root_id IS NULL OR also_in_channel = 1`),
    index("messages_proactive")
      .on(t.workspaceId, t.conversationId, t.authorId, t.createdAt)
      .where(sql`proactive`),
    unique("messages_org_id_id").on(t.workspaceId, t.id),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }),
  ],
);

/** 첨부(스펙 4.1). message_id 가 null 이면 아직 묶이지 않은 업로드다. 블롭은 sha256 이름으로 디스크에 한 번만 */
export const attachments = pgTable(
  "attachments",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    uploaderType: str("uploader_type").notNull(), // "user" | "bridge"
    uploaderId: uuid("uploader_id"), // 사용자 id, 러너가 올렸으면 러너 토큰 id, 플러그인(브리지)이면 null
    // 플러그인이 올렸으면 그 브리지 토큰의 Gateway — 그 Gateway 만 읽고 정본에 묶는다(멀티 Gateway 스펙 「브리지 첨부 범위」 절). Gateway 를 지우면 비어
    // 아무도 묶지 못한다(러너 정본은 uploader_id 가 자기 토큰인 것만 묶는다)
    gatewayId: uuid("gateway_id"),
    kind: str("kind").notNull(), // "image" | "file"
    name: str("name").notNull(),
    mime: str("mime").notNull(),
    size: integer("size").notNull(),
    width: integer("width"),
    height: integer("height"),
    sha256: str("sha256").notNull(),
    messageId: uuid("message_id"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    index("attachments_message").on(t.workspaceId, t.messageId),
    index("attachments_sha256").on(t.workspaceId, t.sha256),
    index("attachments_unbound").on(t.workspaceId, t.messageId, t.createdAt),
    // 파일함 목록(GET /attachments)의 채널 거름 — 읽을 수 있는 채널 IN (…) 으로 첨부를 고르고 메시지에 잇는다
    index("attachments_channel_message").on(t.workspaceId, t.channelId, t.messageId),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.gatewayId],
      foreignColumns: [gateways.workspaceId, gateways.id],
    }).onDelete("set null"),
    foreignKey({
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }),
  ],
);

/**
 * 문서(문서 스펙 6.7) — 에이전트나 사람이 만든 웹 형식의 글. 주소는 문서의 것이고 내용은 버전마다 한 행이다. 대화에 속하고, 그것을 알린
 * 메시지를 지워도 남는다
 */
export const documents = pgTable(
  "documents",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    title: str("title").notNull(), // 최신 버전의 것 — 목록과 이름 검색이 본다
    version: integer("version").notNull(), // 최신 버전
    // 만들게 한 사람 — 관리자와 함께 문서를 삭제할 수 있다. 사람 없이 만든 것이면 null
    requestedBy: uuid("requested_by"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    unique("documents_org_id_id").on(t.workspaceId, t.id),
    index("documents_channel_updated").on(t.workspaceId, t.channelId, t.updatedAt),
    index("documents_updated").on(t.workspaceId, t.updatedAt),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
  ],
);

/** 내용은 저장소에 있고(org-files.ts documentsDirOf) 여기에는 그 해시만 — 원문과, 정리해 보여도 되는 것만 남긴 결과 */
export const documentVersions = pgTable(
  "document_versions",
  {
    workspaceId: orgId(),
    documentId: uuid("document_id").notNull(),
    version: integer("version").notNull(),
    title: str("title").notNull(),
    format: str("format").notNull(), // "html" | "markdown"
    sourceSha256: str("source_sha256").notNull(),
    sourceSize: integer("source_size").notNull(),
    cleanSha256: str("clean_sha256").notNull(),
    cleanVersion: integer("clean_version").notNull(), // 정리 규칙의 판(clean.ts CLEAN_VERSION) — 다르면 다음에 열 때 원문에서 다시 만든다
    removed: json<DocumentRemoved>("removed_json").notNull(),
    authorType: str("author_type").notNull(), // "user" | "agent"
    authorId: uuid("author_id").notNull(),
    runId: uuid("run_id"),
    // 에이전트의 도구 호출 하나 — 답을 못 받아 같은 호출이 다시 오면 저장한 것을 그대로 답한다
    callId: str("call_id"),
    note: str("note"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.documentId, t.version] }),
    uniqueIndex("document_versions_call")
      .on(t.workspaceId, t.runId, t.callId)
      .where(sql`${t.callId} IS NOT NULL`),
    index("document_versions_source").on(t.workspaceId, t.sourceSha256),
    index("document_versions_clean").on(t.workspaceId, t.cleanSha256),
    foreignKey({
      columns: [t.workspaceId, t.documentId],
      foreignColumns: [documents.workspaceId, documents.id],
    }).onDelete("cascade"),
  ],
);

/** 링크로 공개한 문서 — 문서마다 하나이고 버전 하나에 묶인다. 주소는 해시로 찾고, 켤 수 있는 사람에게 다시 보여 줄 값은 암호문이다 */
export const documentLinks = pgTable(
  "document_links",
  {
    workspaceId: orgId(),
    documentId: uuid("document_id").notNull(),
    version: integer("version").notNull(),
    tokenHash: str("token_hash").notNull(),
    token: linkToken("token").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: ts("created_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.documentId] }),
    uniqueIndex("document_links_token_hash").on(t.tokenHash),
    foreignKey({
      name: "document_links_version_fk", // 저절로 짓는 이름은 PostgreSQL 의 63자를 넘는다
      columns: [t.workspaceId, t.documentId, t.version],
      foreignColumns: [documentVersions.workspaceId, documentVersions.documentId, documentVersions.version],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.workspaceId, t.createdBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

export const runs = pgTable(
  "runs",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    triggerKind: str("trigger_kind").notNull(),
    triggerMessageId: uuid("trigger_message_id"),
    triggerInteractionId: uuid("trigger_interaction_id"),
    rootMessageId: uuid("root_message_id").notNull(),
    relayDepth: integer("relay_depth").notNull().default(0),
    parentRunId: uuid("parent_run_id"),
    sessionKey: str("session_key").notNull(),
    providerRunId: str("provider_run_id"),
    status: str("status").notNull(),
    hasCanonical: boolean("has_canonical").notNull().default(false),
    finalSource: str("final_source"),
    usage: json<RunUsage>("usage_json"),
    // connectionClosed — 어댑터가 연결을 닫으며 닫은 런(재시작 뒤에도 늦은 정본을 가른다, runs/orchestrator.ts onCanonical)
    error: json<{ code: string; message: string; connectionClosed?: true }>("error_json"),
    relayHash: str("relay_hash"), // hash(from, to, 정규화 본문)
    threadRootId: uuid("thread_root_id"), // 스레드 런이면 그 루트 메시지 id
    // 그 런을 맡은 연결(OpenClaw Gateway id·러너 토큰 id) — 만들 때 에이전트 행의 연결, send 가 돌려준 값으로 덮는다. 에이전트를
    // 옮겨도 옛 런의 대조가 흔들리지 않게 런에 남긴다. 세션 키가 같은 두 Gateway 의 런을 이것으로 가른다
    connectionId: uuid("connection_id"),
    // 그 런을 시킨 사람(제어 MCP 스펙 「그 런을 시킨 사람」 절) — 채널 안 에이전트의 제어 도구가 이 사람의 지금 역할을 빌린다.
    // null 이면 시킨 사람이 없다(자동화 글로 시작한 사슬·이 열 전의 런) — 읽기 도구만. 정하는 곳은 runs/orchestrator.ts requesterOf
    requestedBy: uuid("requested_by"),
    // 추가 응답 런(trigger_kind background)이면 그 작업을 띄운 원래 런(백그라운드 작업 스펙 5.5) — 그 밖은 null
    backgroundOriginRunId: uuid("background_origin_run_id"),
    // 이 실행이 쓴 것(실행 프로그램 스펙 5.3) — 에이전트의 설정이 바뀌어도 지난 실행의 표시와 집계가 그대로이게 남긴다. 만들 때 에이전트의
    // 프로그램, 보낸 뒤 러너로 실제 나간 값. program 이 null 이면 OpenClaw 이거나 0.8.0 까지의 서버가 만든 행이다
    program: str("program").$type<RunnerProgram>(),
    model: str("model"), // 고른 값(별칭일 수 있다). null 이면 프로그램 기본
    modelLabel: str("model_label"), // 그때 러너가 알린 표시 이름
    effort: str("effort"),
    permissionMode: str("permission_mode").$type<RunnerPermissionMode>(),
    createdAt: ts("created_at").notNull(),
    startedAt: ts("started_at"),
    endedAt: ts("ended_at"),
  },
  (t) => [
    // 제공자 런 id 는 연결 안에서만 유일하다 — 두 Gateway 가 같은 id 를 낼 수 있다
    uniqueIndex("runs_connection_provider_run").on(t.workspaceId, t.connectionId, t.providerRunId),
    index("runs_channel_created").on(t.workspaceId, t.channelId, t.createdAt),
    index("runs_conversation_created").on(t.workspaceId, t.conversationId, t.createdAt),
    index("runs_root").on(t.workspaceId, t.rootMessageId),
    // 묶음 rootRuns — 그 글이 부른 런(service withRootRuns)
    index("runs_trigger").on(t.workspaceId, t.triggerMessageId),
    index("runs_session_status").on(t.workspaceId, t.sessionKey, t.status),
    index("runs_connection_session_status").on(t.workspaceId, t.connectionId, t.sessionKey, t.status),
    unique("runs_org_id_id").on(t.workspaceId, t.id),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
  ],
);

// 위임 — 에이전트 런이 낸 글 M 이 다른 에이전트 런을 부른 것(위임 모아 받기 스펙). id 는 M 의 id. 구성원이 모두 끝나거나 마감이
// 지나면 위임자를 정리 런(trigger_kind gather) 하나로 깨운다. 결과 본문은 대화 글로 남기지 않고 result_text 에 둔다
export const delegations = pgTable(
  "delegations",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    threadRootId: uuid("thread_root_id"),
    delegatorAgentId: uuid("delegator_agent_id").notNull(),
    delegatorRunId: uuid("delegator_run_id").notNull(),
    status: str("status").notNull(),
    deadlineAt: ts("deadline_at"), // null 이면 마감 없음(서브세션 스펙 「시간 초과」)
    timedOut: boolean("timed_out").notNull().default(false),
    wakeRunId: uuid("wake_run_id"),
    resultText: str("result_text"),
    gatheredBy: uuid("gathered_by"), // 「지금까지로 정리」를 누른 사람 — FK 가 아니다
    createdAt: ts("created_at").notNull(),
    closedAt: ts("closed_at"),
  },
  (t) => [
    index("delegations_conversation_status").on(t.workspaceId, t.conversationId, t.status),
    index("delegations_delegator_run").on(t.workspaceId, t.delegatorRunId),
    index("delegations_wake_run").on(t.workspaceId, t.wakeRunId),
    unique("delegations_org_id_id").on(t.workspaceId, t.id),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.delegatorAgentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }),
  ],
);

// 위임 구성원 — 칸(position)마다 런 하나, 서브세션 하나(subsession_id) 또는 처음부터 막힘(blocked_reason) 가운데 정확히 하나.
// 다시 실행·이어 가기는 run_id 를 갈아 끼운다
export const delegationMembers = pgTable(
  "delegation_members",
  {
    workspaceId: orgId(),
    delegationId: uuid("delegation_id").notNull(),
    position: integer("position").notNull(),
    agentId: uuid("agent_id").notNull(),
    runId: uuid("run_id"),
    subsessionId: uuid("subsession_id"), // FK 가 아니다 — 대화를 지워도 위임 기록은 남는다
    blockedReason: str("blocked_reason"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.delegationId, t.position] }),
    index("delegation_members_run").on(t.workspaceId, t.runId),
    index("delegation_members_subsession").on(t.workspaceId, t.subsessionId),
    foreignKey({
      columns: [t.workspaceId, t.delegationId],
      foreignColumns: [delegations.workspaceId, delegations.id],
    }).onDelete("cascade"),
  ],
);

/** 현황판(현황판 스펙 5.1) — 채널마다 하나. conversation_id 는 맡긴 일의 서브세션이 모이는 세션이고, 닫혔으면 다음에 맡길 때 새로 만든다 */
export const boards = pgTable(
  "boards",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    channelId: uuid("channel_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    lastNumber: integer("last_number").notNull().default(0), // 항목 번호 카운터
    createdBy: uuid("created_by").notNull(),
    createdAt: ts("created_at").notNull(),
    managerAgentId: uuid("manager_agent_id"), // 담당 봇
    maxWakesPerDay: integer("max_wakes_per_day").notNull().default(BOARD_WAKES_PER_DAY),
    // 이 뒤의 기록만 안 읽음으로 센다 — 안 읽음이 생기기 전의 항목이 한꺼번에 켜지지 않게
    readsSince: ts("reads_since").notNull().defaultNow(),
    selfAdd: str("self_add").$type<BoardSelfAdd>().notNull().default("suggest"), // 에이전트가 스스로 추가
    scan: str("scan_schedule").$type<BoardScan>().notNull().default("off"), // 둘러보기
    nextScanAt: ts("next_scan_at"), // 켜져 있을 때만
    scanSeen: json<string[]>("scan_seen_json").notNull().default([]), // 이미 봇에게 알린 것 — 같은 것으로 두 번 깨우지 않는다
  },
  (t) => [
    unique("boards_org_id_id").on(t.workspaceId, t.id),
    uniqueIndex("boards_channel").on(t.workspaceId, t.channelId),
    // 봇 하나에 현황판 하나
    uniqueIndex("boards_manager")
      .on(t.workspaceId, t.managerAgentId)
      .where(sql`manager_agent_id IS NOT NULL`),
    foreignKey({
      columns: [t.workspaceId, t.managerAgentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.createdBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

export const boardItems = pgTable(
  "board_items",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    boardId: uuid("board_id").notNull(),
    number: integer("number"), // 제안에는 없다
    title: str("title").notNull(),
    description: str("description_md").notNull(),
    doneMeans: str("done_means").notNull(),
    status: str("status").$type<BoardItemStatus>().notNull(),
    attentionReason: str("attention_reason").$type<BoardAttentionReason>(), // needs_you 일 때만
    attentionText: str("attention_text"),
    assigneeType: str("assignee_type").$type<"user" | "agent">(),
    assigneeId: uuid("assignee_id"),
    sponsorUserId: uuid("sponsor_user_id"), // 에이전트에게 맡긴 사람
    version: integer("version").notNull().default(1), // 무엇이든 바뀔 때마다
    // 제목·설명·완료 조건이 바뀔 때만 — 맡기는 사람이 읽은 글과 에이전트가 받는 글이 같은지 가른다
    contentVersion: integer("content_version").notNull().default(1),
    contentUpdatedByType: str("content_updated_by_type").$type<"user" | "agent">().notNull(),
    contentUpdatedById: uuid("content_updated_by_id").notNull(),
    contentUpdatedAt: ts("content_updated_at").notNull(),
    evidenceLostAt: ts("evidence_lost_at"), // 진행 중인데 도는 일이 없어진 시각 — 이때부터 멈춤을 센다(modules/board/watch.ts)
    result: str("result_md"),
    closeReason: str("close_reason"),
    forced: boolean("forced").notNull().default(false),
    closedAt: ts("closed_at"),
    lastActivityAt: ts("last_activity_at").notNull(),
    createdAt: ts("created_at").notNull(),
    waitingOn: str("waiting_on"), // 기다리는 것 — 대기 중이거나, 확인할 때가 되어 「확인 필요」로 온 것
    wakeAt: ts("wake_at"), // 다시 확인할 때 — 대기 중일 때만
    priorResult: str("prior_result_md"), // 질문이 오기 전에 온 결과 — 답할 때까지
    // 시키지 않았는데 에이전트가 올린 것 — 어느 실행이 올렸고 어느 글 아래에 카드로 보이는지
    origin: str("origin").$type<BoardItemOrigin>(),
    originAgentId: uuid("origin_agent_id"),
    originRunId: uuid("origin_run_id"),
    originMessageId: uuid("origin_message_id"),
  },
  (t) => [
    unique("board_items_org_id_id").on(t.workspaceId, t.id),
    uniqueIndex("board_items_number").on(t.workspaceId, t.boardId, t.number),
    index("board_items_group").on(t.workspaceId, t.boardId, t.status, t.lastActivityAt),
    // 멈춤 판정의 주기가 훑는 것
    index("board_items_in_progress")
      .on(t.workspaceId, t.id)
      .where(sql`status = 'in_progress' AND assignee_type = 'agent'`),
    index("board_items_origin_run")
      .on(t.workspaceId, t.originRunId)
      .where(sql`origin_run_id IS NOT NULL`),
    index("board_items_origin_message")
      .on(t.workspaceId, t.originMessageId)
      .where(sql`origin_message_id IS NOT NULL`),
    foreignKey({
      columns: [t.workspaceId, t.boardId],
      foreignColumns: [boards.workspaceId, boards.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.originAgentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.originRunId], foreignColumns: [runs.workspaceId, runs.id] }),
    foreignKey({
      columns: [t.workspaceId, t.originMessageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.sponsorUserId], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/** 항목의 연결 — 종류에 맞는 칸 하나만 찬다. 서브세션 하나는 항목 하나에만 연결한다 */
export const boardItemLinks = pgTable(
  "board_item_links",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    itemId: uuid("item_id").notNull(),
    kind: str("kind").$type<BoardLink["kind"]>().notNull(),
    conversationId: uuid("conversation_id"),
    documentId: uuid("document_id"),
    messageId: uuid("message_id"),
    url: str("url"),
    title: str("title"), // url 만
    // 서브세션 — 항목이 이미 본 닫힘. 닫힌 대화는 제목 바꾸기로도 다시 알려져, 이것이 없으면 옛 결과가 지금의 상태를 덮는다
    seenClosedAt: ts("seen_closed_at"),
    // url 이 연결한 프로젝트의 PR 일 때 — 마지막으로 읽은 상태와 때
    prState: str("state").$type<ProjectPr["state"]>(),
    checkedAt: ts("checked_at"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    index("board_item_links_item").on(t.workspaceId, t.itemId, t.createdAt),
    uniqueIndex("board_item_links_conversation").on(t.workspaceId, t.conversationId),
    uniqueIndex("board_item_links_document").on(t.workspaceId, t.itemId, t.documentId),
    check("board_item_links_target", sql`num_nonnulls(conversation_id, document_id, message_id, url) = 1`),
    foreignKey({
      columns: [t.workspaceId, t.itemId],
      foreignColumns: [boardItems.workspaceId, boardItems.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "board_item_links_conversation_fk", // 저절로 짓는 이름은 PostgreSQL 의 63자를 넘는다
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.documentId],
      foreignColumns: [documents.workspaceId, documents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }).onDelete("cascade"),
  ],
);

/** 항목의 기록 — 고치거나 지우지 않는다 */
export const boardItemActivities = pgTable(
  "board_item_activities",
  {
    workspaceId: orgId(),
    itemId: uuid("item_id").notNull(),
    seq: integer("seq").notNull(),
    kind: str("kind").$type<BoardActivityKind>().notNull(),
    actorType: str("actor_type").$type<"user" | "agent">(), // 없으면 서버의 판정
    actorId: uuid("actor_id"),
    body: str("body_md"),
    agentId: uuid("agent_id"), // 맡은 에이전트
    forced: boolean("forced").notNull().default(false),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.itemId, t.seq] }),
    foreignKey({
      columns: [t.workspaceId, t.itemId],
      foreignColumns: [boardItems.workspaceId, boardItems.id],
    }).onDelete("cascade"),
  ],
);

/** 봇의 질문 묶음 — 답은 한 번에 받는다. 열린 묶음은 항목마다 하나다 */
export const boardQuestions = pgTable(
  "board_questions",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    itemId: uuid("item_id").notNull(),
    questions: json<BoardQuestion[]>("questions_json").notNull(),
    answers: json<BoardAnswer[]>("answers_json"),
    askedTo: json<string[]>("asked_to_json").notNull(),
    agentId: uuid("asked_by_agent_id").notNull(),
    runId: uuid("asked_by_run_id").notNull(), // 이 실행이 돌던 대화에서 답을 잇는다
    status: str("status").$type<"open" | "answered" | "superseded">().notNull(),
    answeredBy: uuid("answered_by"),
    answeredAt: ts("answered_at"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    unique("board_questions_org_id_id").on(t.workspaceId, t.id),
    uniqueIndex("board_questions_open")
      .on(t.workspaceId, t.itemId)
      .where(sql`status = 'open'`),
    index("board_questions_item").on(t.workspaceId, t.itemId, t.createdAt),
    foreignKey({
      columns: [t.workspaceId, t.itemId],
      foreignColumns: [boardItems.workspaceId, boardItems.id],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.workspaceId, t.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
    foreignKey({ columns: [t.workspaceId, t.runId], foreignColumns: [runs.workspaceId, runs.id] }),
    foreignKey({ columns: [t.workspaceId, t.answeredBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/** 둘러보기에서 볼 것 하나. 글은 남이 쓴 것이라 에이전트에게는 인용으로만 간다 */
export type BoardSignal = { key: string; project: string; text: string };

/** 현황판에 연결한 러너 프로젝트 — 연결은 그 러너의 소유자만 한다 */
export const boardProjects = pgTable(
  "board_projects",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    boardId: uuid("board_id").notNull(),
    projectId: uuid("runner_project_id").notNull(),
    includePrs: boolean("include_prs").notNull().default(false),
    addedBy: uuid("added_by").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    unique("board_projects_org_id_id").on(t.workspaceId, t.id),
    uniqueIndex("board_projects_project").on(t.workspaceId, t.boardId, t.projectId),
    foreignKey({
      columns: [t.workspaceId, t.boardId],
      foreignColumns: [boards.workspaceId, boards.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "board_projects_project_fk", // 저절로 짓는 이름은 PostgreSQL 의 63자를 넘는다
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [runnerProjects.workspaceId, runnerProjects.id],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.workspaceId, t.addedBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/** 러너가 마지막으로 읽은 프로젝트의 지금. 읽지 못하면 앞의 값을 두고 까닭만 바꾼다 */
export const projectSnapshots = pgTable(
  "project_snapshots",
  {
    workspaceId: orgId(),
    projectId: uuid("runner_project_id").notNull(),
    status: json<ProjectStatus>("status_json"),
    prs: json<ProjectPr[]>("prs_json"),
    /** status 를 읽은 때 */
    fetchedAt: ts("fetched_at"),
    prsFetchedAt: ts("prs_fetched_at"),
    error: str("error").$type<ProjectError>(),
    prError: str("pr_error").$type<ProjectPrError>(),
    /** 마지막으로 물은 때 — 실패해도 바로 되풀이하지 않게 */
    triedAt: ts("tried_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.projectId] }),
    foreignKey({
      name: "project_snapshots_project_fk",
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [runnerProjects.workspaceId, runnerProjects.id],
    }).onDelete("cascade"),
  ],
);

/** 항목 때문에 에이전트를 한 번 실행하는 일 — 한 줄은 한 번만 실행한다(modules/board/wakes.ts) */
export const boardWakes = pgTable(
  "board_wakes",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    boardId: uuid("board_id").notNull(),
    itemId: uuid("item_id"), // 둘러보기에는 없다
    kind: str("kind").$type<"result" | "due" | "answer" | "scan">().notNull(),
    status: str("status").$type<"scheduled" | "started" | "done" | "blocked" | "canceled">().notNull(),
    dueAt: ts("due_at").notNull(),
    conversationId: uuid("conversation_id"), // result — 결과를 낸 서브세션
    questionId: uuid("question_id"), // answer
    signals: json<BoardSignal[]>("signals_json"), // scan — 봇에게 알릴 것
    // 깨울 때 남긴 글 — 이 글이 뿌리이고 요청한 사람이 없는 실행이 「사람 없이 깨어난 담당 봇」이다. 추가 응답과 다시 실행도 뿌리를 물려받는다
    messageId: uuid("message_id"),
    runId: uuid("run_id"),
    startedAt: ts("started_at"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    index("board_wakes_due")
      .on(t.workspaceId, t.dueAt)
      .where(sql`status = 'scheduled'`),
    index("board_wakes_item").on(t.workspaceId, t.itemId, t.status),
    index("board_wakes_board").on(t.workspaceId, t.boardId, t.startedAt),
    index("board_wakes_message").on(t.workspaceId, t.messageId),
    index("board_wakes_started")
      .on(t.workspaceId, t.runId)
      .where(sql`status = 'started'`),
    foreignKey({
      columns: [t.workspaceId, t.boardId],
      foreignColumns: [boards.workspaceId, boards.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.itemId],
      foreignColumns: [boardItems.workspaceId, boardItems.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.questionId],
      foreignColumns: [boardQuestions.workspaceId, boardQuestions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.runId], foreignColumns: [runs.workspaceId, runs.id] }),
  ],
);

/** 사람마다 항목의 기록을 어디까지 봤나 */
export const boardItemReads = pgTable(
  "board_item_reads",
  {
    workspaceId: orgId(),
    userId: uuid("user_id").notNull(),
    itemId: uuid("item_id").notNull(),
    seq: integer("last_read_activity_seq").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId, t.itemId] }),
    index("board_item_reads_item").on(t.workspaceId, t.itemId),
    foreignKey({
      columns: [t.workspaceId, t.itemId],
      foreignColumns: [boardItems.workspaceId, boardItems.id],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.workspaceId, t.userId], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

export const runEvents = pgTable(
  "run_events",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    runId: uuid("run_id").notNull(),
    seq: seqNumber("seq").notNull(),
    type: str("type").notNull(),
    payload: json<RunEvent>("payload_json").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("run_events_run_seq").on(t.workspaceId, t.runId, t.seq),
    foreignKey({ columns: [t.workspaceId, t.runId], foreignColumns: [runs.workspaceId, runs.id] }),
  ],
);

export const componentInteractions = pgTable(
  "component_interactions",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    messageId: uuid("message_id").notNull(),
    componentId: str("component_id").notNull(),
    userId: uuid("user_id").notNull(),
    blockId: str("block_id"),
    itemId: str("item_id").notNull(),
    values: json<Record<string, unknown>>("values_json").notNull(),
    createdAt: ts("created_at").notNull(),
    deliveredAt: ts("delivered_at"),
  },
  (t) => [
    index("component_interactions_message").on(t.workspaceId, t.messageId),
    foreignKey({
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.userId], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/**
 * 메시지에 붙은 A2UI 카드 — 합친 결과 하나만 둔다(A2UI 스펙 5.4). 고치기가 잦아 메시지 행과 검색 색인을 건드리지 않게 따로 둔다. 누른
 * 기록은 `component_interactions` 다(`component_id` 가 이 id). 메시지 행은 지우지 않으므로(지운 글도 흔적이 남는다) 그것과 같이
 * cascade 를 두지 않는다. 에이전트가 없앤 카드는 내용을 비우고 `deleted_at` 만 남긴다 — 다시 보낸 수정에 같은 답을 한다
 */
export const messageSurfaces = pgTable(
  "message_surfaces",
  {
    workspaceId: orgId(),
    /** `srf_<uuid>` — 서버가 짓는다 */
    id: str("id").notNull(),
    messageId: uuid("message_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    catalogId: str("catalog_id").notNull(),
    components: json<StoredSurfaceComponent[]>("components_json").notNull(),
    dataModel: json<Record<string, unknown>>("data_model_json").notNull(),
    policy: json<SurfacePolicy>("policy_json").notNull(),
    expiresAt: ts("expires_at").notNull(),
    /** 1회용 카드에서 잠긴 버튼들 — 하나를 누를 때 카드에 있던 것 모두 */
    consumed: json<string[]>("consumed_json").notNull(),
    /** 에이전트가 고치며 값을 넣은 칸들. 앞 버전의 서버가 넣은 행도 읽히게 기본값을 둔다 */
    filled: json<SurfaceFills>("filled_json").notNull().default({}),
    revision: integer("revision").notNull(),
    componentsRevision: integer("components_revision").notNull(),
    deletedAt: ts("deleted_at"),
    createdAt: ts("created_at").notNull(),
    /** 에이전트가 마지막으로 고친 때 — 누르기는 바꾸지 않는다(수정 간격을 이것으로 잰다) */
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    uniqueIndex("message_surfaces_message").on(t.workspaceId, t.messageId),
    foreignKey({
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
  ],
);

/**
 * 카드에 적용한 수정의 중복 제거 키. 카드마다 유일하다 — 조직 전체에서 유일하면 다른 에이전트가 같은 키를 먼저 써서 남의 수정을 막을 수
 * 있다. 카드마다 최근 것만 남긴다(surfaces/store.ts)
 */
export const surfaceUpdates = pgTable(
  "surface_updates",
  {
    workspaceId: orgId(),
    surfaceId: str("surface_id").notNull(),
    outboundId: str("outbound_id").notNull(),
    revision: integer("revision").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.surfaceId, t.outboundId] }),
    foreignKey({
      columns: [t.workspaceId, t.surfaceId],
      foreignColumns: [messageSurfaces.workspaceId, messageSurfaces.id],
    }).onDelete("cascade"),
  ],
);

/**
 * 자동화의 글을 채널로 보냈을 때 어느 세션에 올렸나(runs/proactive-sessions.ts). key 는 실행 하나(`run:…`)나 날 하나(`day:…`)다. 기본 키라 거의
 * 동시에 와도 세션이 둘 생기지 않는다. 지난 줄은 새 줄을 쓸 때 지운다
 */
export const proactiveSessions = pgTable(
  "proactive_sessions",
  {
    workspaceId: orgId(),
    channelId: uuid("channel_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    key: str("key").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    /** 기간마다 모으는 작업의 줄에만 — 기간(`2week`)과 그 기간으로 처음 보낸 때. 그 줄의 created_at 은 지금 세션을 연 때다 */
    period: str("period"),
    since: ts("since"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.channelId, t.agentId, t.key] }),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
  ],
);

/**
 * 사람이 메시지에 단 리액션 — 한 사람이 같은 이모지는 한 번뿐. created_at 은 에이전트에게 안 알린 것을 가르는 커서 비교에 쓴다.
 * 사용자 행은 지워지지 않으므로(비활성화) 사용자 cascade 는 정합성용이다
 */
export const messageReactions = pgTable(
  "message_reactions",
  {
    workspaceId: orgId(),
    messageId: uuid("message_id").notNull(),
    userId: uuid("user_id").notNull(),
    emoji: str("emoji").notNull(),
    // 같은 시각에 단 것의 순서 — SQLite 에서는 rowid 였다
    position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.messageId, t.userId, t.emoji] }),
    index("message_reactions_message").on(t.workspaceId, t.messageId),
    index("message_reactions_created").on(t.workspaceId, t.createdAt),
    foreignKey({
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.userId],
      foreignColumns: [users.workspaceId, users.id],
    }).onDelete("cascade"),
  ],
);

/** 승인 계약(shared `Approval`, 설계 3.1)에 맞춘다. `runId` 는 없을 수 있다 — 승인 페이로드에 runId 가 없어 sessionKey 로 상관한다(스파이크 3.2). */
export const approvals = pgTable(
  "approvals",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    providerApprovalId: str("provider_approval_id").notNull(),
    kind: str("kind").notNull(),
    channelId: uuid("channel_id").notNull(),
    conversationId: uuid("conversation_id") // 세션 키에서 푼 대화
      .notNull(),
    agentId: uuid("agent_id").notNull(),
    runId: uuid("run_id"), // 열린 런이 없으면 채널 수준 승인
    toolCallId: str("tool_call_id"),
    toolName: str("tool_name"),
    pluginId: str("plugin_id"),
    title: str("title").notNull(),
    description: str("description"),
    detail: str("detail"),
    severity: str("severity").notNull(),
    allowedDecisions: json<ApprovalDecision[]>("allowed_decisions_json").notNull(),
    urlPath: str("url_path"),
    status: str("status").notNull(),
    decision: str("decision"),
    reason: str("reason"),
    decidedBy: uuid("decided_by"), // 우리 사용자가 해결했을 때만 — 다른 디바이스가 해결하면 비운다
    decidedAt: ts("decided_at"),
    expiresAt: ts("expires_at").notNull(), // 카운트다운의 근거
    createdAt: ts("created_at").notNull(),
    connectionId: uuid("connection_id"), // 승인이 온 연결 — 해결도 그 연결로 보낸다
    // dodok_control 확인 카드만 — 결정할 수 있는 사람(그 런의 runs.requested_by). 다른 kind 는 비운다
    requestedBy: uuid("requested_by"),
  },
  (t) => [
    // 제공자 승인 id 는 연결 안에서만 유일하다(runs 와 같은 까닭)
    uniqueIndex("approvals_connection_provider").on(t.workspaceId, t.connectionId, t.providerApprovalId),
    index("approvals_channel_status").on(t.workspaceId, t.channelId, t.status),
    index("approvals_run").on(t.workspaceId, t.runId),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
    foreignKey({ columns: [t.workspaceId, t.runId], foreignColumns: [runs.workspaceId, runs.id] }),
  ],
);

/** 0.21 까지의 `LOCAL_AUTH_TOKEN` — 한 줄뿐이다(auth/previous-token.ts) */
export const previousToken = pgTable(
  "previous_token",
  {
    id: boolean("id").primaryKey().default(true),
    hash: str("hash").notNull(),
    expiresAt: ts("expires_at").notNull(),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [check("previous_token_one", sql`${t.id}`)],
);

/**
 * 웹 푸시 구독. login_session_id 는 구독을 등록한 로그인(core.session) — 그 행이 지워지면(로그아웃·비밀번호 변경·재설정·비활성화)
 * 구독도 함께 지워진다(ON DELETE CASCADE, DB 의 외래 키다). 만료된 세션은 listSubscriptions 가 거른다.
 * session_id 는 0.21 까지의 세션이다. 새 쿠키를 받는 순간 login_session_id 로 옮기고 비운다 — 둘 다 차 있으면 옛 세션을 지울 때 새
 * 로그인의 구독까지 지워진다. 옛 로그인을 걷는 버전에서 열째로 지운다
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull(),
    sessionId: str("session_id").references(() => session.id, { onDelete: "cascade" }),
    loginSessionId: uuid("login_session_id").references(() => loginSession.id, { onDelete: "cascade" }),
    endpoint: str("endpoint").notNull(),
    keys: json<{ p256dh: string; auth: string }>("keys_json").notNull(),
    userAgent: str("user_agent"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("push_subscriptions_endpoint").on(t.endpoint),
    index("push_subscriptions_session").on(t.sessionId),
    index("push_subscriptions_login_session").on(t.loginSessionId),
    foreignKey({ columns: [t.userId], foreignColumns: [user.id] }).onDelete("cascade"),
  ],
);

/**
 * 네이티브 푸시 기기(APNs·FCM). token 은 전역 유일 — 같은 폰에 다른 계정이 로그인하면 행이 그 사용자·세션으로 옮겨 간다.
 * 세션이 지워지면 함께 지워진다(웹 구독과 같은 규칙)
 */
export const pushDevices = pgTable(
  "push_devices",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull(),
    sessionId: str("session_id").references(() => session.id, { onDelete: "cascade" }),
    loginSessionId: uuid("login_session_id").references(() => loginSession.id, { onDelete: "cascade" }),
    platform: str("platform").$type<"ios" | "android">().notNull(),
    token: str("token").notNull(),
    appId: str("app_id").notNull(),
    /** iOS 만 — APNs 호스트(production·sandbox)를 가른다 */
    environment: str("environment").$type<"sandbox" | "production">(),
    createdAt: ts("created_at").notNull(),
    lastSeenAt: ts("last_seen_at").notNull(),
  },
  (t) => [
    uniqueIndex("push_devices_token").on(t.token),
    index("push_devices_user").on(t.userId),
    index("push_devices_session").on(t.sessionId),
    index("push_devices_login_session").on(t.loginSessionId),
    foreignKey({ columns: [t.userId], foreignColumns: [user.id] }).onDelete("cascade"),
  ],
);

/**
 * 브리지 토큰(설정 마법사 스펙 2.2) — 원문은 두지 않는다. hash 는 sha256(원문) hex, prefix 는 알아보기용 6자.
 * 폐기는 지우지 않고 revoked_at 을 채운다(목록에 남는다)
 */
export const bridgeTokens = pgTable(
  "bridge_tokens",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    label: str("label").notNull(),
    hash: str("hash").notNull(),
    prefix: str("prefix").notNull(),
    createdAt: ts("created_at").notNull(),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    // 토큰이 붙이는 Gateway — 플러그인은 토큰만 보내고 서버가 이것으로 Gateway 를 안다. Gateway 를 지우면 함께 지운다
    gatewayId: uuid("gateway_id").notNull(),
    // 「목록에서 지우기」 한 시각 — 비활성 행에만 둔다. 목록 응답이 거르고, 되살리기(보관 해제·다시 활성화)가 비운다
    hiddenAt: ts("hidden_at"),
  },
  (t) => [
    uniqueIndex("bridge_tokens_hash").on(t.hash),
    index("bridge_tokens_ws_created").on(t.workspaceId, t.createdAt),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({
      columns: [t.workspaceId, t.gatewayId],
      foreignColumns: [gateways.workspaceId, gateways.id],
    }).onDelete("cascade"),
  ],
);

/** 러너 토큰(러너 스펙 5장) — bridge_tokens 와 같은 열. 원문 drn_… 은 발급 응답에만, 여기는 sha256 hex 와 원문 앞 6자 */
export const runnerTokens = pgTable(
  "runner_tokens",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    label: str("label").notNull(),
    hash: str("hash").notNull(),
    prefix: str("prefix").notNull(),
    /** 그 러너(연결)의 주인 — 발급한 사람(연결 탭 통합 스펙 5.1) */
    ownerUserId: uuid("owner_user_id"),
    createdAt: ts("created_at").notNull(),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    /**
     * 「업데이트 대기」 — 웹의 「업데이트」 나 봇의 request_runner_update 가 둔 시각·시킨 사람. 차례가 오고 그 러너의 실행이 모두 끝나면
     * 서버가 보내고 비운다(modules/connections/update-queue.ts). 서버 재시작을 넘어 남는다
     */
    updateQueuedAt: ts("update_queued_at"),
    updateQueuedBy: uuid("update_queued_by"),
    /** 보낸 업데이트 — 끝나거나 실패하면 비운다. 서버가 다시 떠도 다음 것을 겹쳐 보내지 않게 남긴다. 올릴 버전은 모르면 null */
    updateSentAt: ts("update_sent_at"),
    updateTarget: str("update_target"),
    // 「목록에서 지우기」 한 시각 — 비활성 행에만 둔다. 목록 응답이 거르고, 되살리기(보관 해제·다시 활성화)가 비운다
    hiddenAt: ts("hidden_at"),
  },
  (t) => [
    uniqueIndex("runner_tokens_hash").on(t.hash),
    index("runner_tokens_ws_created").on(t.workspaceId, t.createdAt),
    unique("runner_tokens_org_id_id").on(t.workspaceId, t.id),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ columns: [t.workspaceId, t.ownerUserId], foreignColumns: [users.workspaceId, users.id] }),
    foreignKey({ columns: [t.workspaceId, t.updateQueuedBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/**
 * 앱의 러너 설정(러너 설정 앱 스펙) — 러너(토큰 행)마다 한 줄, 서버가 정본이다. version 은 저장마다 1 씩 오르고 러너는 지금보다 큰
 * 것만 적용한다. updatedBy 가 null 이면 사람이 저장한 적 없는 설정(처음 붙을 때 서버가 만든 것)이다
 */
export const runnerSettings = pgTable(
  "runner_settings",
  {
    workspaceId: orgId(),
    runnerTokenId: uuid("runner_token_id").notNull(),
    version: integer("version").notNull(),
    settingsJson: str("settings_json").notNull(),
    updatedAt: ts("updated_at").notNull(),
    updatedBy: uuid("updated_by"),
    // 이 러너에서 이미 본 천장 루트 id(JSON 배열) — 처음 보는 천장 루트만 앱 설정에 더해, 사람이 지운 것을 되살리지 않는다
    seenCeilingRootIdsJson: str("seen_ceiling_root_ids_json").notNull().default("[]"),
    // 러너가 마지막으로 알린 머신 천장 보기(RunnerCeilingView JSON — 루트는 id·라벨뿐, 경로 없음). 천장이 없으면 null. 러너가 꺼진 동안
    // 화면·저장이 천장 루트를 둔 러너인지 이것으로 가른다(경로 모양 루트를 받지 않는다)
    ceilingJson: str("ceiling_json"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.runnerTokenId] }),
    foreignKey({
      columns: [t.workspaceId, t.runnerTokenId],
      foreignColumns: [runnerTokens.workspaceId, runnerTokens.id],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.workspaceId, t.updatedBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/**
 * 러너 프로젝트(러너 일반화 스펙 5장) — 러너 하나(토큰 행)의 루트 안 디렉터리. 호스트 경로는 저장하지 않는다: 루트 id 와 그 안의
 * 상대 경로뿐이고, 러너가 런마다 realpath 로 루트 안인지 다시 본다. 보관해도 행과 그 에이전트는 남는다(런도 돈다 — 스펙 8장)
 */
export const runnerProjects = pgTable(
  "runner_projects",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    runnerTokenId: uuid("runner_token_id").notNull(),
    rootId: str("root_id").notNull(),
    relPath: str("rel_path").notNull(),
    label: str("label").notNull(),
    createdBy: uuid("created_by"),
    createdAt: ts("created_at").notNull(),
    archivedAt: ts("archived_at"),
    // git 워크트리(워크트리 스펙 5.1) — 부모가 있으면 워크트리 하위 프로젝트다(부모의 부모는 없다). rootId·relPath 는 워크트리 폴더
    parentProjectId: uuid("parent_project_id"),
    branch: str("branch"),
    /** 저장소의 주 작업 트리 맨 위(W14) — 프로젝트를 만들 때와 「확인」 때 러너 project.check 의 isGitTop 으로 갱신 */
    isGit: boolean("is_git").notNull().default(false),
    /** 마지막 워크트리 정리(보관) 시도가 실패한 사유 코드 — 화면 표시용(W12) */
    worktreeCleanup: str("worktree_cleanup"),
    // 「목록에서 지우기」 한 시각 — 비활성 행에만 둔다. 목록 응답이 거르고, 되살리기(보관 해제·다시 활성화)가 비운다
    hiddenAt: ts("hidden_at"),
    // 현황판이 맡긴 일의 워크트리(현황판 스펙 15절). id 가 러너에 남긴 표식이기도 하다 — 저절로 지우는 것은 origin 이 board 인 것뿐이다
    origin: str("origin").$type<"board">(),
    boardItemId: uuid("board_item_id"),
    /** 지워 달라고 한 때 — 지울 수 있을 때까지 남는다(러너가 꺼짐, 아직 쓰는 중). 다시 열면 비운다 */
    removeRequestedAt: ts("remove_requested_at"),
    /** 사람이 함께 지우기로 한, git 이 무시하는 파일의 목록의 지문. null 이면 그런 파일이 있을 때 남긴다 */
    removeIgnoredKey: str("remove_ignored_key"),
    treeStatus: json("tree_status_json").$type<BoardTreeStatus>(),
    treeStatusAt: ts("tree_status_at"),
    /** 커밋이 없어 브랜치도 지웠다 */
    branchDeleted: boolean("branch_deleted").notNull().default(false),
    /** 러너가 다 만들었다고 답했다 — 이것이 없으면 만드는 중이거나 만들다 만 것이라 이어 쓰지 않는다 */
    treeReady: boolean("tree_ready").notNull().default(false),
    /** 폴더를 못 쓰는 까닭(없음, 폴더가 아님, 루트 밖). 멀쩡하면 null */
    pathIssue: str("path_issue").$type<ProjectPathIssue>(),
    pathCheckedAt: ts("path_checked_at"),
  },
  // 서로를 가리키는 테이블이라 타입을 적어 둔다 — 추론하면 고리가 된다
  (t): PgTableExtraConfigValue[] => [
    index("runner_projects_board_item")
      .on(t.workspaceId, t.boardItemId)
      .where(sql`board_item_id IS NOT NULL`),
    foreignKey({
      name: "runner_projects_board_item_fk",
      columns: [t.workspaceId, t.boardItemId],
      foreignColumns: [boardItems.workspaceId, boardItems.id],
    }),
    uniqueIndex("runner_projects_runner_root_path")
      .on(t.workspaceId, t.runnerTokenId, t.rootId, t.relPath)
      .where(sql`archived_at IS NULL`),
    unique("runner_projects_org_id_id").on(t.workspaceId, t.id),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({
      columns: [t.workspaceId, t.runnerTokenId],
      foreignColumns: [runnerTokens.workspaceId, runnerTokens.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.createdBy], foreignColumns: [users.workspaceId, users.id] }),
    foreignKey({
      columns: [t.workspaceId, t.parentProjectId],
      foreignColumns: [t.workspaceId, t.id],
    }),
  ],
);

/**
 * 개인 토큰(PAT, 제어 MCP 스펙 「개인 토큰(PAT)」 절) — 바깥 MCP 클라이언트가 `/mcp` 에 그 사람으로 붙는다. 원문 dpt_… 은 발급
 * 응답에만 있고 여기에는 sha256 hex 만 둔다. 비활성화가 그 사람의 행을 모두 폐기하고, 다시 활성화해도 되살리지 않는다
 */
export const personalTokens = pgTable(
  "personal_tokens",
  {
    workspaceId: orgId(),
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull(),
    label: str("label").notNull(),
    hash: str("hash").notNull(),
    prefix: str("prefix").notNull(),
    createdAt: ts("created_at").notNull(),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    // 「목록에서 지우기」 한 시각 — 비활성 행에만 둔다. 목록 응답이 거르고, 되살리기(보관 해제·다시 활성화)가 비운다
    hiddenAt: ts("hidden_at"),
  },
  (t) => [
    uniqueIndex("personal_tokens_hash").on(t.hash),
    index("personal_tokens_user_created").on(t.workspaceId, t.userId, t.createdAt),
    foreignKey({ columns: [t.workspaceId, t.userId], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/**
 * 운영 사건(운영 보강 스펙 3.1) — 같은 kind·key 는 한 줄로 묶여 count·last_at 만 오른다.
 * detail_json 에는 id·코드·수치만(메시지 본문·토큰·호스트 경로·IP 전체 금지). last_at 이 30일 지나면 지운다
 */
export const opsEvents = pgTable(
  "ops_events",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    kind: str("kind").$type<OpsEventKind>().notNull(),
    severity: str("severity").$type<OpsSeverity>().notNull(),
    key: str("key").notNull(),
    detail: json<OpsEvent["detail"]>("detail_json").notNull(),
    count: integer("count").notNull().default(1),
    firstAt: ts("first_at").notNull(),
    lastAt: ts("last_at").notNull(),
    resolvedAt: ts("resolved_at"),
    ackedAt: ts("acked_at"),
  },
  (t) => [
    index("ops_events_ws_last").on(t.workspaceId, t.lastAt),
    index("ops_events_open").on(t.workspaceId, t.kind, t.key, t.ackedAt),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
  ],
);

/**
 * 초대·재설정 링크(팀 스펙 3.1) — 원문(dit_…·drt_…)은 두지 않는다. token_hash 는 sha256(원문) hex, prefix 는 원문 앞 8자.
 * 유효 = used_at·revoked_at 이 NULL 이고 expires_at 이 지나지 않음. 폐기·사용은 지우지 않고 그 칸을 채운다
 */
export const invites = pgTable(
  "invites",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    kind: str("kind").$type<"invite" | "reset">().notNull(),
    role: str("role").$type<"admin" | "member">(), // kind = 'invite' 일 때만
    targetUserId: uuid("target_user_id"), // kind = 'reset' 일 때만
    tokenHash: str("token_hash").notNull(),
    prefix: str("prefix").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: ts("created_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    usedBy: uuid("used_by"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    uniqueIndex("invites_token_hash").on(t.tokenHash),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ columns: [t.workspaceId, t.targetUserId], foreignColumns: [users.workspaceId, users.id] }),
    foreignKey({ columns: [t.workspaceId, t.createdBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/**
 * 자동화(자동화 스펙 「데이터 모델」 절) — 예약·웹훅 트리거가 channel_id 의 최상위에 body_md 를 게시한다. 게시한 메시지의
 * author_id 가 이 id 다(FK 가 아니라 행을 지워도 메시지는 남는다).
 * 종류마다 쓰는 칸이 갈린다 — schedule_json·next_run_at 은 예약만(next_run_at 은 켜져 있을 때만), token_hash·token_prefix 는 웹훅만.
 * 토큰 원문(whk_…)은 두지 않는다 — token_hash 는 sha256(원문) hex, token_prefix 는 whk_ 뒤 6자
 */
export const automations = pgTable(
  "automations",
  {
    id: uuid("id").primaryKey(),
    workspaceId: orgId(),
    name: str("name").notNull(),
    channelId: uuid("channel_id").notNull(),
    // 자동화가 게시하는 자기 세션(채널 세션 스펙 「자동화」 절) — 첫 게시가 만든다. 닫혔거나 다른 채널의 것이면 게시가 새 세션으로 바꿔 단다(automations/post.ts)
    // `session_json` 이 same 일 때만 쓴다 — 기간이나 게시마다 여는 세션은 여기 적지 않아, same 으로 돌아오면 이 세션을 잇는다
    conversationId: uuid("conversation_id"),
    sessionJson: json<AutomationSession>("session_json").notNull().default({ mode: "same" }),
    sessionSince: ts("session_since"),
    kind: str("kind").$type<AutomationKind>().notNull(),
    // 평문 `@핸들` — 게시할 때 토큰화한다(계획 판정 PA1)
    bodyMd: str("body_md").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    scheduleJson: json<AutomationSchedule>("schedule_json"),
    nextRunAt: ts("next_run_at"),
    tokenHash: str("token_hash"),
    tokenPrefix: str("token_prefix"),
    lastRunAt: ts("last_run_at"),
    lastStatus: str("last_status").$type<AutomationStatus>(),
    createdBy: uuid("created_by").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("automations_ws_name").on(t.workspaceId, t.name),
    // 예약 종류는 NULL — 유일 인덱스는 NULL 을 서로 다르게 본다
    uniqueIndex("automations_token_hash").on(t.tokenHash),
    // 스케줄러 틱의 dueSchedules(enabled AND kind = 'schedule' AND next_run_at <= now)
    index("automations_due").on(t.workspaceId, t.enabled, t.kind, t.nextRunAt),
    foreignKey({ columns: [t.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.createdBy], foreignColumns: [users.workspaceId, users.id] }),
  ],
);

/**
 * 사이드바 개인 섹션(사이드바 섹션 스펙 5장) — 사람마다 배치 한 벌(SidebarLayout JSON), 본인만 읽고 쓴다. 통째로 읽고 쓴다: 끌어다
 * 놓기 한 번이 여러 항목의 순서를 함께 바꾸고, 같은 사람의 두 탭은 나중 저장이 이긴다
 */
export const userSidebarLayouts = pgTable(
  "user_sidebar_layouts",
  {
    workspaceId: orgId(),
    userId: uuid("user_id").notNull(),
    layoutJson: json<SidebarLayout>("layout_json").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    foreignKey({
      columns: [t.workspaceId, t.userId],
      foreignColumns: [users.workspaceId, users.id],
    }).onDelete("cascade"),
  ],
);

/** 세션 고정과 그룹(세션 그룹 스펙 5장) — 사람·채널마다 배치 한 벌(SessionLayout JSON), 본인만 읽고 쓴다. 통째로 읽고 쓰는 까닭은 위와 같다 */
export const userSessionLayouts = pgTable(
  "user_session_layouts",
  {
    workspaceId: orgId(),
    userId: uuid("user_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    layoutJson: json<SessionLayout>("layout_json").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId, t.channelId] }),
    foreignKey({
      columns: [t.workspaceId, t.userId],
      foreignColumns: [users.workspaceId, users.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }).onDelete("cascade"),
  ],
);

/**
 * 0.3.0 앞의 SQLite 를 옮긴 기록(src/sqlite-import) — 많아야 한 줄이다. 조직의 자료가 아니라 이 DB 의 상태라 org_id 가 없다.
 * `servedAt` 은 이 자료로 새 서버가 처음 뜬 때다: 그 뒤로는 여기에 새 글이 있을 수 있어 비우고 다시 옮기지 않는다. 1.0.0 에서 지운다
 */
export const sqliteImport = pgTable("sqlite_import", {
  id: integer("id").primaryKey().default(1),
  /** 옮긴 원본 파일들의 바이트 해시 */
  files: str("files").notNull(),
  /** 원본의 내용(끝까지 마이그레이션한 사본)의 해시 — 열어 보기만 해서 바이트가 바뀐 것을 가른다 */
  digest: str("digest").notNull(),
  tables: json<{ table: string; rows: number; sha256: string }[]>("tables").notNull(),
  importedAt: ts("imported_at").notNull(),
  servedAt: ts("served_at"),
});
