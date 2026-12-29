import { changeAgentProgram } from "../conversations/agent-settings";
import {
  Agent,
  AvatarUrl,
  type DmAccess,
  maskMcpSecrets,
  mergeMcpSecrets,
  RUNNER_AGENT_FIELDS,
  RunnerBotDefinition,
  stableJson,
  type RunnerProgram,
  RunnerRunAgent,
  SessionDefaults,
  roleAtLeast,
  type TeamRole,
} from "@dodok/shared";
import { and, asc, eq, inArray, isNotNull, isNull, ne, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { randomBytes } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import { type Db, type DbOrTx, one, sole } from "../../db/client";
import { hideAllInactive, hideInactiveRow } from "../../db/hide";
import {
  agentSessions,
  agents,
  channelMembers,
  gateways,
  runnerProjects,
  runnerTokens,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import { getGatewayRow } from "../gateways/service";
import { parseStored } from "../../http/validate";
import { assertNotArchiving, isArchivedWorktree } from "../runners/projects";
import { assertHandleFree } from "../members/handles";
import type { Orchestrator } from "../runs/orchestrator";
import { listOpenRuns } from "../runs/store";

type AgentRow = typeof agents.$inferSelect;

/**
 * 세션 키에서 푼 id 로 에이전트를 찾는 조건 — 대소문자 무시. 코어가 키를 소문자로 접으므로 등록이 소문자로 좁혀지기 전에
 * 대문자로 저장된 행(`Dev`)도 `dev` 로 찾아야 한다.
 */
export function providerAgentIdIs(providerAgentId: string): SQL {
  return sql`lower(${agents.providerAgentId}) = ${providerAgentId.toLowerCase()}`;
}

type CreateAgentCommon = {
  workspaceId: string;
  handle: string;
  name: string;
  avatarUrl?: string;
  basePrompt?: string;
  enabled?: boolean;
  /** 없으면 표의 기본(admins) */
  dmAccess?: DmAccess;
  /** 만든 사람 — REST·제어 도구·dev:fake 씨앗이 준다. 없으면 null(기록 없음 — 시험·옛 길) */
  createdBy?: string | null;
};

export type CreateOpenClawAgentInput = CreateAgentCommon & {
  provider?: "openclaw";
  providerAgentId: string;
  /**
   * 그 에이전트의 Gateway(같은 워크스페이스). REST 등록은 늘 준다(routes.ts) — 없으면 연결이 빈 에이전트(런은
   * ADAPTER_UNAVAILABLE)로, 시드·테스트가 Gateway 를 지운 뒤의 모양을 만들 때만 쓴다
   */
  gatewayId?: string;
};

/**
 * 러너 에이전트(러너 일반화 계획 판정 PR4) — 프로젝트의 러너 토큰에 묶이고 providerAgentId 는 서버가 짓는다. 권한 모드는 만들 때
 * 받지 않는다 — 대화마다의 세션 설정이고, 「새 세션 시작값」은 상세에서 고친다(세션 설정 스펙 S10). 금지 도구는 shared RunnerRunAgent
 * 의 필드 스키마로 거른다. 러너 천장(프로그램)과의 대조는 붙어 있는 러너를 아는 호출자(REST) 몫이고, 런마다 러너가 다시 본다
 */
export type CreateRunnerAgentInput = CreateAgentCommon & {
  provider: "runner";
  program: RunnerProgram;
  disallowedTools?: string[];
  sessionDefaults?: { model?: string | null | undefined; effort?: string | null | undefined } | undefined;
} & (
    | { runnerProjectId: string; runnerTokenId?: undefined; bot?: undefined }
    /**
     * 봇(러너 봇 스펙 B2) — 프로젝트 대신 러너 토큰과 정의. 기본 지시(basePrompt)는 저장하지 않는다(정의가 그 자리 — B3). 봇 폴더는
     * 러너가 providerAgentId 로 만든다(B1)
     */
    | { runnerTokenId: string; bot: RunnerBotDefinition; runnerProjectId?: undefined }
  );

export type CreateAgentInput = CreateOpenClawAgentInput | CreateRunnerAgentInput;

/** null 은 값을 지운다 */
export type AgentPatch = {
  /** 러너 에이전트만, REST PATCH 만 — 그 뒤에 여는 세션부터. 쓸 수 있는지는 라우트가 본다 */
  program?: RunnerProgram;
  handle?: string;
  name?: string;
  avatarUrl?: string | null;
  basePrompt?: string | null;
  enabled?: boolean;
  /** REST PATCH 만 — 제어 도구는 바꾸지 않는다(에이전트 DM 계획 판정 PD13) */
  dmAccess?: DmAccess;
  /** 런 상한(분) — null 은 지움(상한 없음). OpenClaw·러너 모두, 제어 도구도 바꾼다 */
  runTimeoutMinutes?: number | null;
  /**
   * 러너 에이전트의 정의 — REST PATCH 만(제어 도구는 러너 구성을 바꾸지 못한다 — 러너 일반화 스펙 6장), OpenClaw 에이전트면 VALIDATION.
   * 러너 천장과의 대조는 붙은 러너를 아는 REST 라우트 몫이다(만들기와 같다). sessionDefaults 는 보낸 필드만 바꾸고 null 은 「기본」
   */
  sessionDefaults?: Partial<SessionDefaults>;
  disallowedTools?: string[];
  /** 봇 정의 — 봇 에이전트만(아니면 VALIDATION). 네 칸 중 하나라도 바뀌면 지시 리비전 +1(러너 봇 스펙 B10) */
  bot?: RunnerBotDefinition;
  /** 작업 디렉터리 밖 접근 허용 — 러너 에이전트만. 러너 천장과의 대조는 REST 라우트 몫 */
  allowOutsideWorkdir?: boolean;
};

/** 계약에 안 맞는 아바타 주소를 이미 알린 에이전트 — 읽을 때마다 같은 경고를 되풀이하지 않게 */
const warnedAvatar = new Set<string>();

/**
 * 저장된 아바타 주소 — 계약(AvatarUrl)에 안 맞으면 없는 것으로 읽는다. 옛 z.url() 이 받은 주소 하나가 에이전트 읽기 전부를 500 으로
 * 깨뜨리지 않게(0033 이 정리하지만 그 뒤에 들어온 값까지)
 */
function storedAvatar(row: AgentRow): string | undefined {
  if (row.avatarUrl === null) return undefined;
  if (AvatarUrl.safeParse(row.avatarUrl).success) return row.avatarUrl;
  if (!warnedAvatar.has(row.id)) {
    warnedAvatar.add(row.id);
    console.warn(`agent ${row.id}: stored avatarUrl violates contract — shown without avatar`);
  }
  return undefined;
}

export function rowToAgent(row: AgentRow): Agent {
  return parseStored(
    Agent,
    {
      id: row.id,
      workspaceId: row.workspaceId,
      provider: row.provider,
      providerAgentId: row.providerAgentId,
      handle: row.handle,
      name: row.name,
      avatarUrl: storedAvatar(row),
      basePrompt: row.basePrompt ?? undefined,
      enabled: row.enabled,
      createdAt: row.createdAt.toISOString(),
      archivedAt: row.archivedAt?.toISOString() ?? null,
      dmAccess: row.dmAccess,
      runTimeoutMinutes: row.runTimeoutMinutes,
      program: row.program,
      createdBy: row.createdBy,
      // 모델은 모두에게 — 권한 모드·도구는 runnerAgent(admin 이상)에만 남는다(프로필 스펙 결정 3)
      ...(row.provider === "runner"
        ? {
            sessionDefaults: {
              model: row.sessionDefaultModel,
              effort: row.sessionDefaultEffort,
              permissionMode: row.sessionDefaultPermissionMode,
            },
          }
        : {}),
    },
    "agent",
  );
}

/**
 * 런을 받을 수 있는 에이전트인가 — 켜져 있고 보관되지 않았다(계획 판정 PS2). 런을 만드는 판정 자리(라우터·상호작용·러너 묶기)가
 * 이 한 함수로 본다
 */
export function isAgentActive(agent: Pick<Agent, "enabled" | "archivedAt">): boolean {
  return agent.enabled && agent.archivedAt === null;
}

/** 살아 있는(보관하지 않은) 에이전트만 고르는 조건 — 채널 멤버·참가자·러너 묶기 조회가 함께 쓴다 */
export const agentNotArchived: SQL = isNull(agents.archivedAt);

type RunnerTokenRow = Pick<typeof runnerTokens.$inferSelect, "id" | "label" | "revokedAt">;
type GatewayNameRow = Pick<typeof gateways.$inferSelect, "id" | "name">;

/**
 * 에이전트 행 + 묶인 연결 요약(REST 응답의 Agent.runner·Agent.gateway). 러너 토큰 행이 없으면 runner 없이. OpenClaw 에이전트는
 * gateway 키가 늘 있다 — Gateway 가 지워졌으면 null
 */
function toApiAgent(
  row: AgentRow,
  token: RunnerTokenRow | null | undefined,
  gateway: GatewayNameRow | null | undefined,
  project: ProjectLabelRow | null | undefined,
): Agent {
  const agent = rowToAgent(row);
  const projectLabel = projectDisplay(project);
  return {
    ...agent,
    ...(row.hiddenAt === null ? {} : { hiddenAt: row.hiddenAt.toISOString() }),
    ...(token
      ? {
          runner: {
            tokenId: token.id,
            label: token.label,
            revoked: token.revokedAt !== null,
            ...(projectLabel === undefined ? {} : { projectLabel }),
            ...(row.runnerBot === null ? {} : { bot: true as const }),
            ...(row.allowOutsideWorkdir ? { outsideWorkdir: true as const } : {}),
          },
        }
      : {}),
    ...(row.provider === "openclaw"
      ? { gateway: gateway ? { id: gateway.id, name: gateway.name } : null }
      : {}),
    ...(row.provider === "runner"
      ? {
          runnerAgent: {
            projectId: row.runnerProjectId,
            disallowedTools: row.disallowedToolsJson,
            allowOutsideWorkdir: row.allowOutsideWorkdir,
            // MCP 헤더·env 값은 쓰기 전용(러너 봇 2부 스펙 T4) — 응답에는 키 이름과 가림 글자만
            ...(row.runnerBot === null ? {} : { bot: maskedBot(row.runnerBot) }),
          },
        }
      : {}),
  };
}

/**
 * 보는 사람의 역할에 맞춘 에이전트 — 러너 에이전트의 정의(Agent.runnerAgent — 권한 모드·도구·모델·프로젝트)와 기본 프롬프트
 * (basePrompt — 러너 에이전트의 「지시」 포함)는 admin 이상과 그 에이전트 연결의 주인에게만 싣는다(러너 상태·프로그램 보기가
 * 그 러너의 주인·admin 이상이다 — 러너 일반화 스펙 6장, 태스크 4 리뷰 L2 · 프로필 스펙 결정 3 · 연결 탭 통합 스펙 5.3). admin 미만에게
 * Agent 를 내는 자리(GET /agents·GET /dms·제어 도구 list_agents·아바타 응답)가 이 함수를 지난다 — 주인 여부는 부르는 쪽이 넘긴다
 */
export function agentForRole(agent: Agent, role: TeamRole | undefined, ownsConnection = false): Agent {
  if (roleAtLeast(role, "admin") || (ownsConnection && roleAtLeast(role, "member"))) return agent;
  const shown = { ...agent };
  delete shown.runnerAgent;
  delete shown.basePrompt;
  return shown;
}

const runnerTokenColumns = {
  id: runnerTokens.id,
  label: runnerTokens.label,
  revokedAt: runnerTokens.revokedAt,
};

const gatewayNameColumns = { id: gateways.id, name: gateways.name };

/** 러너 에이전트 프로젝트의 표시 이름(Agent.runner.projectLabel) — 워크트리면 부모 라벨과 브랜치. 경로는 싣지 않는다 */
const parentProjects = alias(runnerProjects, "parent_project");
const projectLabelColumns = {
  label: runnerProjects.label,
  branch: runnerProjects.branch,
  parentLabel: parentProjects.label,
};
type ProjectLabelRow = { label: string | null; branch: string | null; parentLabel: string | null };

function projectDisplay(project: ProjectLabelRow | null | undefined): string | undefined {
  if (!project || project.label === null) return undefined;
  return project.parentLabel !== null && project.branch !== null
    ? `${project.parentLabel} · ${project.branch}`
    : project.label;
}

/** 에이전트가 묶인 프로젝트의 표시 이름 — 프로젝트가 없으면(봇) undefined */
export async function agentProjectLabel(db: DbOrTx, agentId: string): Promise<string | undefined> {
  return projectDisplay(
    await one(
      db
        .select(projectLabelColumns)
        .from(agents)
        .innerJoin(runnerProjects, eq(runnerProjects.id, agents.runnerProjectId))
        .leftJoin(parentProjects, eq(parentProjects.id, runnerProjects.parentProjectId))
        .where(eq(agents.id, agentId)),
    ),
  );
}

/** REST 응답용 — 행 하나에 묶인 러너 토큰·Gateway 를 붙인다 */
export async function apiAgent(db: DbOrTx, row: AgentRow): Promise<Agent> {
  const token =
    row.runnerTokenId === null
      ? undefined
      : await one(
          db.select(runnerTokenColumns).from(runnerTokens).where(eq(runnerTokens.id, row.runnerTokenId)),
        );
  const gateway =
    row.gatewayId === null
      ? undefined
      : await one(db.select(gatewayNameColumns).from(gateways).where(eq(gateways.id, row.gatewayId)));
  const project =
    row.runnerProjectId === null
      ? undefined
      : await one(
          db
            .select(projectLabelColumns)
            .from(runnerProjects)
            .leftJoin(parentProjects, eq(parentProjects.id, runnerProjects.parentProjectId))
            .where(eq(runnerProjects.id, row.runnerProjectId)),
        );
  return toApiAgent(row, token, gateway, project);
}

/**
 * 같은 Gateway 에 그 id(대소문자 무시 — 유일 인덱스는 대소문자를 가린다)의 다른 OpenClaw 에이전트가 있으면 409. Gateway 가 빈
 * 에이전트끼리는 겹쳐도 된다 — 어느 연결의 것도 아니라 가를 대조가 없고, Gateway 를 지우면 같은 id 둘이 함께 비는 것이 자연스럽다
 * (서버는 런·정본·승인을 「연결 id + 세션 키」로 가른다 — adapters/connection.ts)
 */
async function assertFreeOnGateway(
  tx: DbOrTx,
  input: { workspaceId: string; gatewayId: string; providerAgentId: string; exceptAgentId?: string },
): Promise<void> {
  const taken = await one(
    tx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.workspaceId, input.workspaceId),
          eq(agents.provider, "openclaw"),
          eq(agents.gatewayId, input.gatewayId),
          providerAgentIdIs(input.providerAgentId),
          input.exceptAgentId === undefined ? undefined : ne(agents.id, input.exceptAgentId),
        ),
      ),
  );
  if (taken) {
    throw apiError(
      "CONFLICT",
      `providerAgentId ${input.providerAgentId}는 이 Gateway에 이미 등록되어 있습니다`,
      {
        field: "providerAgentId",
      },
    );
  }
}

/** 같은 워크스페이스의 Gateway 여야 한다 — 아니면 400(없는 id 와 남의 것을 가르지 않는다) */
async function assertWorkspaceGateway(
  tx: DbOrTx,
  workspaceId: string,
  gatewayId: string,
): Promise<GatewayNameRow> {
  const row = await getGatewayRow(tx, workspaceId, gatewayId);
  if (!row) throw apiError("VALIDATION", "gateway not found", { field: "gatewayId" });
  return row;
}

/**
 * 같은 자리(OpenClaw 는 같은 Gateway·id, 러너는 같은 id)의 보관한 에이전트 — 다시 가져오면 새로 만들지 않고 되살린다(스펙 「에이전트
 * 보관」 절의 API). 대소문자는 유일 규칙과 같이 무시한다
 */
export async function findArchivedAgent(
  db: DbOrTx,
  input: { workspaceId: string; provider: string; providerAgentId: string; gatewayId: string | null },
): Promise<string | undefined> {
  return (
    await one(
      db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, input.workspaceId),
            eq(agents.provider, input.provider),
            input.provider === "openclaw"
              ? input.gatewayId === null
                ? isNull(agents.gatewayId)
                : eq(agents.gatewayId, input.gatewayId)
              : undefined,
            providerAgentIdIs(input.providerAgentId),
            sql`${agents.archivedAt} IS NOT NULL`,
          ),
        ),
    )
  )?.id;
}

async function assertNotArchived(
  tx: DbOrTx,
  input: { workspaceId: string; provider: string; providerAgentId: string; gatewayId: string | null },
): Promise<void> {
  const archived = await findArchivedAgent(tx, input);
  if (archived !== undefined) {
    throw apiError("AGENT_ARCHIVED", "삭제된 에이전트입니다", { agentId: archived });
  }
}

export async function createAgent(db: Db, input: CreateAgentInput): Promise<Agent> {
  if (input.provider === "runner") return createRunnerAgent(db, input);
  return db.tx(async (tx) => {
    const gatewayId = input.gatewayId ?? null;
    // 보관한 에이전트는 핸들도 쥐고 있다 — 같은 자리면 핸들 409 보다 되살리기 안내가 먼저다
    if (gatewayId !== null) {
      await assertNotArchived(tx, {
        workspaceId: input.workspaceId,
        provider: "openclaw",
        providerAgentId: input.providerAgentId,
        gatewayId,
      });
    }
    await assertHandleFree(tx, input.workspaceId, input.handle);
    if (gatewayId !== null) {
      await assertWorkspaceGateway(tx, input.workspaceId, gatewayId);
      await assertFreeOnGateway(tx, {
        workspaceId: input.workspaceId,
        gatewayId,
        providerAgentId: input.providerAgentId,
      });
    }
    const row = await sole(
      tx
        .insert(agents)
        .values({
          ...commonValues(input),
          provider: "openclaw",
          providerAgentId: input.providerAgentId,
          gatewayId,
        })
        .returning(),
    );
    return apiAgent(tx, row);
  });
}

function commonValues(input: CreateAgentCommon) {
  return {
    id: uuidv7(),
    workspaceId: input.workspaceId,
    handle: input.handle,
    name: input.name,
    avatarUrl: input.avatarUrl ?? null,
    basePrompt: input.basePrompt ?? null,
    enabled: input.enabled ?? true,
    ...(input.dmAccess === undefined ? {} : { dmAccess: input.dmAccess }),
    createdBy: input.createdBy ?? null,
    createdAt: new Date(),
  };
}

const RunnerAgentFields = z.object({
  sessionDefaults: SessionDefaults.partial(),
  disallowedTools: RunnerRunAgent.shape.disallowedTools,
  bot: RunnerBotDefinition,
  allowOutsideWorkdir: z.boolean(),
});

/** 봇인가(러너 봇 스펙 B11) — runner_bot 이 있으면. runner_project_id null 만으로는 「옛 것」이다 */
export const isBotRow = (row: Pick<AgentRow, "runnerBot">): boolean => row.runnerBot !== null;

/**
 * 저장할 봇 정의(러너 봇 2부 스펙 T1·T7·T15) — 빈 MCP·자동 허용·내장 도구는 키째 뺀다(옛 정의와 같은 글이 되게). 자동 허용은 있는
 * 서버만, 「없음」은 뺀다. 내장 도구는 겹침을 걷는다
 */
export function normalizeBot(def: RunnerBotDefinition): RunnerBotDefinition {
  const { purpose, watches, does, reports } = def;
  const servers = def.mcpServers ?? {};
  const names = new Set(Object.keys(servers));
  const autoAllow = Object.fromEntries(
    Object.entries(def.mcpAutoAllow ?? {}).filter(([name, a]) => names.has(name) && a.mode !== "none"),
  );
  const builtinTools = [...new Set(def.builtinTools ?? [])];
  return {
    purpose,
    watches,
    does,
    reports,
    ...(names.size === 0 ? {} : { mcpServers: servers }),
    ...(Object.keys(autoAllow).length === 0 ? {} : { mcpAutoAllow: autoAllow }),
    ...(builtinTools.length === 0 ? {} : { builtinTools }),
  };
}

/** REST 응답의 봇 정의 — 헤더·env 값은 MCP_SECRET_MASK(T4) */
function maskedBot(stored: RunnerBotDefinition): RunnerBotDefinition {
  const def = normalizeBot(stored);
  return def.mcpServers === undefined ? def : { ...def, mcpServers: maskMcpSecrets(def.mcpServers) };
}

/**
 * 받은 봇 정의를 저장할 꼴로(T4·T11) — 빠진 MCP·자동 허용·내장 도구는 저장된 것 그대로(옛 클라이언트의 네 칸 저장), 가림 글자 자리는
 * 저장된 값으로 채운다. 저장 값이 없는 가림 글자는 VALIDATION(가림 글자를 값으로 저장하지 않는다)
 */
function botToStore(incoming: RunnerBotDefinition, stored: RunnerBotDefinition | null): RunnerBotDefinition {
  const mcpServers = incoming.mcpServers ?? stored?.mcpServers;
  let servers = mcpServers;
  if (incoming.mcpServers !== undefined) {
    const merged = mergeMcpSecrets(incoming.mcpServers, stored?.mcpServers);
    if (!merged.ok)
      throw apiError(
        "VALIDATION",
        merged.reason === "moved"
          ? `MCP 서버 ${merged.server}: 주소나 명령을 변경하면 비밀값을 다시 입력하세요(${merged.key})`
          : `MCP 서버 ${merged.server}의 ${merged.key} 값을 다시 입력하세요`,
        { field: "bot" },
      );
    servers = merged.servers;
  }
  return normalizeBot({
    ...incoming,
    ...(servers === undefined ? {} : { mcpServers: servers }),
    ...(incoming.mcpAutoAllow === undefined && stored?.mcpAutoAllow !== undefined
      ? { mcpAutoAllow: stored.mcpAutoAllow }
      : {}),
    ...(incoming.builtinTools === undefined && stored?.builtinTools !== undefined
      ? { builtinTools: stored.builtinTools }
      : {}),
  });
}

/** 네 칸·MCP·자동 허용·내장 도구가 값으로 같은가 — 키 순서와 상관없이(리비전은 실제로 바뀔 때만 — B10·T11) */
const sameBot = (a: RunnerBotDefinition | null, b: RunnerBotDefinition): boolean =>
  a !== null && stableJson(normalizeBot(a)) === stableJson(normalizeBot(b));

function invalidRunnerField(error: { issues: Array<{ path: PropertyKey[] }> }) {
  const field = String(error.issues[0]?.path[0] ?? "agent");
  return apiError("VALIDATION", `invalid runner agent field: ${field}`, { field });
}

/** 러너 에이전트의 서버 쪽 id — `r-` + 소문자 hex 10. 세션 키 규칙(OpenClaw agentId) 안이고 사람이 고르지 않는다 */
const RUNNER_AGENT_ID_TRIES = 8;
async function newRunnerAgentId(tx: DbOrTx, workspaceId: string): Promise<string> {
  for (let i = 0; i < RUNNER_AGENT_ID_TRIES; i += 1) {
    const id = `r-${randomBytes(5).toString("hex")}`;
    const taken = await one(
      tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(eq(agents.workspaceId, workspaceId), eq(agents.provider, "runner"), providerAgentIdIs(id)),
        ),
    );
    if (!taken) return id;
  }
  throw apiError("INTERNAL", "could not pick a runner agent id");
}

async function createRunnerAgent(db: Db, input: CreateRunnerAgentInput): Promise<Agent> {
  if (input.bot !== undefined) return createRunnerBot(db, { ...input, bot: input.bot });
  const fields = RunnerAgentFields.pick({ disallowedTools: true }).safeParse({
    disallowedTools: input.disallowedTools ?? [],
  });
  if (!fields.success) throw invalidRunnerField(fields.error);
  return db.tx(async (tx) => {
    const project = await one(
      tx
        .select({
          runnerTokenId: runnerProjects.runnerTokenId,
          archivedAt: runnerProjects.archivedAt,
          origin: runnerProjects.origin,
        })
        .from(runnerProjects)
        .where(
          and(
            eq(runnerProjects.id, input.runnerProjectId),
            eq(runnerProjects.workspaceId, input.workspaceId),
          ),
        ),
    );
    if (!project) throw apiError("VALIDATION", "runner project not found", { field: "runnerProjectId" });
    // 보관한 프로젝트로는 새 에이전트를 만들지 않는다 — 이미 있는 에이전트는 남고 런도 돈다(스펙 8장)
    if (project.archivedAt !== null)
      throw apiError("VALIDATION", "runner project is archived", { field: "runnerProjectId" });
    if (project.origin === "board")
      throw apiError("VALIDATION", "현황의 항목에서 맡긴 워크트리에는 에이전트를 만들 수 없습니다", {
        field: "runnerProjectId",
      });
    // 워크트리를 보관(폴더 정리)하는 중이면 409 — 러너가 폴더를 지운 뒤 그 에이전트의 런이 깨진다
    assertNotArchiving(input.runnerProjectId);
    await assertHandleFree(tx, input.workspaceId, input.handle);
    const row = await sole(
      tx
        .insert(agents)
        .values({
          ...commonValues(input),
          provider: "runner",
          providerAgentId: await newRunnerAgentId(tx, input.workspaceId),
          program: input.program,
          sessionDefaultModel: input.sessionDefaults?.model ?? null,
          sessionDefaultEffort: input.sessionDefaults?.effort ?? null,
          runnerTokenId: project.runnerTokenId,
          runnerProjectId: input.runnerProjectId,
          disallowedToolsJson: fields.data.disallowedTools,
        })
        .returning(),
    );
    return apiAgent(tx, row);
  });
}

/**
 * 봇 만들기(러너 봇 스펙 B2) — 같은 워크스페이스의 폐기하지 않은 러너 토큰에 묶는다. 봇 폴더는 러너가 providerAgentId 로 만든다 —
 * 서버는 경로를 모른다
 */
async function createRunnerBot(
  db: Db,
  input: CreateRunnerAgentInput & { runnerTokenId: string; bot: RunnerBotDefinition },
): Promise<Agent> {
  const fields = RunnerAgentFields.pick({ disallowedTools: true, bot: true }).safeParse({
    disallowedTools: input.disallowedTools ?? [],
    bot: input.bot,
  });
  if (!fields.success) throw invalidRunnerField(fields.error);
  return db.tx(async (tx) => {
    const token = await one(
      tx
        .select({ revokedAt: runnerTokens.revokedAt })
        .from(runnerTokens)
        .where(
          and(eq(runnerTokens.id, input.runnerTokenId), eq(runnerTokens.workspaceId, input.workspaceId)),
        ),
    );
    if (!token) throw apiError("VALIDATION", "runner not found", { field: "runnerTokenId" });
    if (token.revokedAt !== null)
      throw apiError("VALIDATION", "runner is revoked", { field: "runnerTokenId" });
    await assertHandleFree(tx, input.workspaceId, input.handle);
    const row = await sole(
      tx
        .insert(agents)
        .values({
          ...commonValues({ ...input, basePrompt: undefined }),
          provider: "runner",
          providerAgentId: await newRunnerAgentId(tx, input.workspaceId),
          program: input.program,
          sessionDefaultModel: input.sessionDefaults?.model ?? null,
          sessionDefaultEffort: input.sessionDefaults?.effort ?? null,
          runnerTokenId: input.runnerTokenId,
          runnerProjectId: null,
          runnerBot: botToStore(fields.data.bot, null),
          disallowedToolsJson: fields.data.disallowedTools,
        })
        .returning(),
    );
    return apiAgent(tx, row);
  });
}

/**
 * OpenClaw 에이전트를 다른 Gateway 로 옮긴다(멀티 Gateway 스펙 「에이전트 API」 절, owner). 대상에 같은 id 가 있으면 409, 러너 에이전트는 400.
 * 도는 런은 맡은 연결(runs.connection_id)에서 끝까지 가고, 아직 보내지 않은 런은 디스패치 때 닫힌다(runs/orchestrator.ts dispatch).
 * previousGatewayId 는 채널 프롬프트 동기화가 새로 들어온 Gateway 를 가를 때 쓴다.
 * 그 에이전트 세션 행들의 전달 커서(delivered_up_to)는 비운다 — 커서는 옛 Gateway 에서의 턴까지 올라 있고, 새(또는 되돌아온) Gateway 의
 * 전사에는 그 턴들이 없을 수 있다. 다음 런은 최근 대화를 전부 싣는다
 */
export async function moveAgentGateway(
  db: Db,
  input: { workspaceId: string; agentId: string; gatewayId: string },
): Promise<{ agent: Agent; previousGatewayId: string | null }> {
  return db.tx(async (tx) => {
    const current = await one(
      tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.workspaceId, input.workspaceId))),
    );
    if (!current) throw apiError("NOT_FOUND", "agent not found");
    if (current.provider !== "openclaw")
      throw apiError("VALIDATION", "only OpenClaw agents belong to a gateway", { field: "gatewayId" });
    await assertWorkspaceGateway(tx, input.workspaceId, input.gatewayId);
    if (current.gatewayId === input.gatewayId)
      return { agent: await apiAgent(tx, current), previousGatewayId: current.gatewayId };
    await assertFreeOnGateway(tx, {
      workspaceId: input.workspaceId,
      gatewayId: input.gatewayId,
      providerAgentId: current.providerAgentId,
      exceptAgentId: current.id,
    });
    const row = await one(
      tx.update(agents).set({ gatewayId: input.gatewayId }).where(eq(agents.id, current.id)).returning(),
    );
    if (!row) throw apiError("NOT_FOUND", "agent not found");
    await tx.update(agentSessions).set({ deliveredUpTo: null }).where(eq(agentSessions.agentId, current.id));
    return { agent: await apiAgent(tx, row), previousGatewayId: current.gatewayId };
  });
}

export async function updateAgent(db: Db, id: string, patch: AgentPatch): Promise<Agent> {
  return db.tx(async (tx) => {
    const current = await one(tx.select().from(agents).where(eq(agents.id, id)));
    if (!current) throw apiError("NOT_FOUND", "agent not found");
    if (patch.handle !== undefined && patch.handle !== current.handle) {
      await assertHandleFree(tx, current.workspaceId, patch.handle);
    }
    if (patch.program !== undefined) {
      if (current.provider !== "runner")
        throw apiError("VALIDATION", "only runner agents have a program definition", { field: "program" });
      // 먼저 바꾼다 — 아래의 새 세션 시작값은 새 프로그램의 것이다
      await changeAgentProgram(tx, id, patch.program);
    }
    const set: Partial<AgentRow> = {};
    if (patch.handle !== undefined) set.handle = patch.handle;
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.avatarUrl !== undefined) set.avatarUrl = patch.avatarUrl;
    if (patch.basePrompt !== undefined) {
      // 봇은 기본 지시를 쓰지 않는다 — 정의가 그 자리(러너 봇 스펙 B3)
      if (isBotRow(current) && patch.basePrompt !== null)
        throw apiError("VALIDATION", "a bot uses its definition instead of instructions", {
          field: "basePrompt",
        });
      set.basePrompt = patch.basePrompt;
      // 지시가 실제로 바뀔 때만 — 러너 세션이 이 값으로 새로 열린다(계획 판정 PR2). 빈 지시는 없는 것과 같다
      if ((patch.basePrompt ?? null) !== (current.basePrompt ?? null))
        set.instructionsRevision = current.instructionsRevision + 1;
    }
    if (patch.enabled !== undefined) set.enabled = patch.enabled;
    if (patch.dmAccess !== undefined) set.dmAccess = patch.dmAccess;
    if (patch.runTimeoutMinutes !== undefined) set.runTimeoutMinutes = patch.runTimeoutMinutes;
    const runnerFields = RUNNER_AGENT_FIELDS.filter((key) => patch[key] !== undefined);
    if (runnerFields.length > 0) {
      if (current.provider !== "runner")
        throw apiError("VALIDATION", "only runner agents have a program definition", {
          field: runnerFields[0],
        });
      const fields = RunnerAgentFields.partial().safeParse(
        Object.fromEntries(runnerFields.map((key) => [key, patch[key]])),
      );
      if (!fields.success) throw invalidRunnerField(fields.error);
      const defaults = fields.data.sessionDefaults;
      if (defaults?.model !== undefined) set.sessionDefaultModel = defaults.model;
      if (defaults?.effort !== undefined) set.sessionDefaultEffort = defaults.effort;
      if (defaults?.permissionMode !== undefined) set.sessionDefaultPermissionMode = defaults.permissionMode;
      if (fields.data.disallowedTools !== undefined) set.disallowedToolsJson = fields.data.disallowedTools;
      if (fields.data.allowOutsideWorkdir !== undefined)
        set.allowOutsideWorkdir = fields.data.allowOutsideWorkdir;
      const bot = fields.data.bot;
      if (bot !== undefined) {
        if (!isBotRow(current))
          throw apiError("VALIDATION", "only bots have a bot definition", { field: "bot" });
        // 정의가 실제로 바뀔 때만 — 그 봇의 세션이 새 정의로 새로 열린다(B10). MCP·자동 허용·내장 도구도 같다 — 도구 목록은
        // 세션 중에 바뀌지 않는다(T11)
        const next = botToStore(bot, current.runnerBot);
        if (!sameBot(current.runnerBot, next)) {
          set.runnerBot = next;
          set.instructionsRevision = (set.instructionsRevision ?? current.instructionsRevision) + 1;
        }
      }
    }
    if (Object.keys(set).length === 0)
      return apiAgent(tx, (await one(tx.select().from(agents).where(eq(agents.id, id)))) ?? current);
    const row = await one(tx.update(agents).set(set).where(eq(agents.id, id)).returning());
    if (!row) throw apiError("NOT_FOUND", "agent not found");
    return apiAgent(tx, row);
  });
}

export type ArchiveDeps = {
  /** 사람 「중지」와 같은 길(run.abort) — 진행 런은 어댑터에 중단을 보내고, 대기 런은 보내지 않고 닫는다. 걸린 승인은 cancelled 로 닫힌다 */
  orchestrator: Pick<Orchestrator, "abort">;
};

/**
 * 보관(스펙 「에이전트 보관」 절) — archived_at 을 쓰고 그 에이전트의 열린 런을 멈춘다. 이미 보관했으면 그대로(멱등), 행·핸들·채널
 * 참여·세션은 남는다. 새 런은 런 관문이 막는다(ops/budget.ts) — 쓰기가 끝난 뒤 들어온 멘션은 런을 만들지 않고, 쓰기 전에 만든 런은
 * 아래 훑기가 닫는다. 대기 런을 보내지 않는 것은 두 겹이다 — 훑기는 대기 런(뒤)부터 거꾸로 닫아 진행 런이 끝난 뒤 pump 가 꺼낼 런을
 * 남기지 않고, 그래도 꺼낸 런은 디스패치 가드(runs/orchestrator.ts dispatch)가 보관을 보고 보내지 않은 채 닫는다
 */
export async function archiveAgent(
  db: Db,
  deps: ArchiveDeps,
  id: string,
  workspaceId: string,
): Promise<Agent> {
  const row = await one(
    db
      .update(agents)
      .set({ archivedAt: new Date() })
      .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId), isNull(agents.archivedAt)))
      .returning(),
  );
  const current =
    row ??
    (await one(
      db
        .select()
        .from(agents)
        .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId))),
    ));
  if (!current) throw apiError("NOT_FOUND", "agent not found");
  const open = await listOpenRuns(db, { agentId: id });
  for (const run of open.reverse()) await deps.orchestrator.abort(run.id);
  return apiAgent(db, current);
}

/** 프로젝트가 없는 러너 에이전트(0031 이 보관)를 되살리려 할 때 — 화면 문구와 같다 */
export const RUNNER_AGENT_WITHOUT_PROJECT = "프로젝트가 없어 복원할 수 없습니다. 새로 만드세요";

/**
 * 되살리기 — archived_at 을 비운다. 살아 있으면 그대로. 핸들은 보관 중에도 이 에이전트 몫이라 겹칠 수 없다.
 * 자동 응답은 채널당 하나다 — 보관 중에는 멤버 응답이 이 에이전트를 걸러 웹이 다른 에이전트를 켤 때 이 행을 끌 수 없으므로, 같은
 * 채널에 살아 있는 다른 에이전트의 자동 응답이 켜져 있으면 되살린 쪽을 끈다. 끈 채널은 호출자가 channel.member.changed 로 알린다
 */
/** 보관한 워크트리의 에이전트 되살리기(W11) */
export const RUNNER_AGENT_ARCHIVED_WORKTREE =
  "워크트리를 보관해 폴더가 없으므로 에이전트를 복원할 수 없습니다";

export async function restoreAgent(
  db: Db,
  id: string,
  workspaceId: string,
): Promise<{ agent: Agent; autoRespondOffChannelIds: string[] }> {
  return db.tx(async (tx) => {
    const archived = await one(
      tx
        .select({
          provider: agents.provider,
          runnerProjectId: agents.runnerProjectId,
          runnerBot: agents.runnerBot,
        })
        .from(agents)
        .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId), isNotNull(agents.archivedAt))),
    );
    // 「보관되지 않은 러너 에이전트는 프로젝트가 있다」(계획 판정 PR4) — 0031 이 보관한 옛 러너 에이전트는 되살리지 않는다. 봇은
    // 프로젝트 없이 되살린다 — 폴더는 러너에 남아 있다(러너 봇 스펙 B6·B11)
    if (archived?.provider === "runner" && archived.runnerProjectId === null && !isBotRow(archived))
      throw apiError("VALIDATION", RUNNER_AGENT_WITHOUT_PROJECT, { field: "runnerProjectId" });
    // 보관한 워크트리는 폴더가 지워졌다 — 되살리면 다음 런이 천장 검사 path 로 깨진다(워크트리 스펙 W11)
    if (archived?.runnerProjectId && (await isArchivedWorktree(tx, archived.runnerProjectId)))
      throw apiError("CONFLICT", RUNNER_AGENT_ARCHIVED_WORKTREE, { field: "runnerProjectId" });
    if (archived?.runnerProjectId) assertNotArchiving(archived.runnerProjectId);
    // 되살린 에이전트는 보관 목록의 「지우기」 표시도 비운다 — 다시 보관하면 다시 보여야 한다(비활성 항목 숨김 스펙 4.2)
    const row = await one(
      tx
        .update(agents)
        .set({ archivedAt: null, hiddenAt: null })
        .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId), isNotNull(agents.archivedAt)))
        .returning(),
    );
    const current =
      row ??
      (await one(
        tx
          .select()
          .from(agents)
          .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId))),
      ));
    if (!current) throw apiError("NOT_FOUND", "agent not found");
    const autoRespondOffChannelIds = row === undefined ? [] : await clearContestedAutoRespond(tx, id);
    return { agent: await apiAgent(tx, current), autoRespondOffChannelIds };
  });
}

/** 보관한 에이전트 하나를 보관 목록에서 지운다(비활성 항목 숨김 스펙 4.2) — 살아 있으면 409 */
export async function hideAgent(db: DbOrTx, id: string, workspaceId: string): Promise<void> {
  await hideInactiveRow(
    db,
    agents,
    agents.archivedAt,
    and(eq(agents.id, id), eq(agents.workspaceId, workspaceId))!,
    "agent not found",
  );
}

/** 보관한 에이전트 모두 지우기 — ids 를 주면 그 안에서만(부르는 사람이 다룰 수 있는 것). 지운 수 */
export async function hideArchivedAgents(
  db: DbOrTx,
  workspaceId: string,
  ids?: readonly string[],
): Promise<number> {
  if (ids !== undefined && ids.length === 0) return 0;
  return hideAllInactive(
    db,
    agents,
    agents.archivedAt,
    and(eq(agents.workspaceId, workspaceId), ids === undefined ? undefined : inArray(agents.id, [...ids]))!,
  );
}

/** 그 에이전트가 자동 응답을 켠 채널 가운데 살아 있는 다른 에이전트도 켠 채널에서 그 에이전트의 자동 응답을 끄고 채널 id 를 돌려준다 */
async function clearContestedAutoRespond(tx: DbOrTx, agentId: string): Promise<string[]> {
  const other = alias(channelMembers, "other");
  const contested = (
    await tx
      .selectDistinct({ channelId: channelMembers.channelId })
      .from(channelMembers)
      .innerJoin(
        other,
        and(
          eq(other.channelId, channelMembers.channelId),
          eq(other.memberType, "agent"),
          ne(other.memberId, agentId),
          eq(other.autoRespond, true),
        ),
      )
      .innerJoin(agents, and(eq(agents.id, other.memberId), agentNotArchived))
      .where(
        and(
          eq(channelMembers.memberType, "agent"),
          eq(channelMembers.memberId, agentId),
          eq(channelMembers.autoRespond, true),
        ),
      )
  ).map((r) => r.channelId);
  if (contested.length === 0) return [];
  await tx
    .update(channelMembers)
    .set({ autoRespond: false })
    .where(
      and(
        eq(channelMembers.memberType, "agent"),
        eq(channelMembers.memberId, agentId),
        inArray(channelMembers.channelId, contested),
      ),
    );
  return contested;
}

/** REST 목록 — 묶인 러너 토큰(라벨·폐기 여부)과 Gateway(이름)를 붙인다. 보관한 에이전트도 싣는다(archivedAt 으로 가른다) */
export async function listAgents(db: DbOrTx, workspaceId: string): Promise<Agent[]> {
  return (
    await db
      .select({
        agent: agents,
        token: runnerTokenColumns,
        gateway: gatewayNameColumns,
        project: projectLabelColumns,
      })
      .from(agents)
      .leftJoin(runnerTokens, eq(runnerTokens.id, agents.runnerTokenId))
      .leftJoin(gateways, eq(gateways.id, agents.gatewayId))
      .leftJoin(runnerProjects, eq(runnerProjects.id, agents.runnerProjectId))
      .leftJoin(parentProjects, eq(parentProjects.id, runnerProjects.parentProjectId))
      .where(eq(agents.workspaceId, workspaceId))
      .orderBy(asc(agents.createdAt), asc(agents.id))
  ).map(({ agent, token, gateway, project }) => toApiAgent(agent, token, gateway, project));
}

/** 러너 에이전트가 묶인 러너·프로그램 — REST 의 천장 대조가 쓴다. 다른 워크스페이스·없는 에이전트면 undefined */
export async function runnerPlacement(
  db: DbOrTx,
  id: string,
  workspaceId: string,
): Promise<{ provider: string; runnerTokenId: string | null; program: RunnerProgram | null } | undefined> {
  return one(
    db
      .select({ provider: agents.provider, runnerTokenId: agents.runnerTokenId, program: agents.program })
      .from(agents)
      .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId))),
  );
}

/** workspaceId 를 주면 그 워크스페이스 것만 찾는다(REST 는 항상 준다). */
export async function getAgent(db: DbOrTx, id: string, workspaceId?: string): Promise<Agent | undefined> {
  const row = await one(
    db
      .select()
      .from(agents)
      .where(
        and(eq(agents.id, id), workspaceId === undefined ? undefined : eq(agents.workspaceId, workspaceId)),
      ),
  );
  return row ? rowToAgent(row) : undefined;
}
