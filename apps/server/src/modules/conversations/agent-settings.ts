/**
 * 대화 × 러너 에이전트의 세션 설정(세션 설정 스펙 5.1) — 저장·조회. 행이 없으면 에이전트의 「새 세션 시작값」(S5·S10)이다.
 * 권한 판정(누가 무엇을 고르나)은 호출자(REST·첫 글) 몫이다 — 여기는 값만 다룬다
 */
import { keepsModel, permissionModeRank, programModels, RUNNER_PROGRAM_NAME } from "@dodok/shared";
import type {
  AgentSettingsPatch,
  ConversationAgentSettings,
  RunnerContextBreakdown,
  RunnerModelEntry,
  RunnerPermissionMode,
  RunnerProgram,
  RunUsage,
  SessionProgram,
  TeamRole,
} from "@dodok/shared";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { authorizeSessionSettings } from "../../auth/policies";
import { type DbOrTx, one, sole } from "../../db/client";
import { agents, agentSessions, conversationAgentSettings, runs } from "../../db/schema";
import { apiError } from "../../http/errors";
import { listMembers } from "../channels/service";
import { sessionAgentIds } from "./invited-agents";
import { agentActor } from "../connections/owner";
import { runnerProgramsOf, type RunnerLiveApi } from "../runners/live";

export type ConversationAgentSettingsRow = typeof conversationAgentSettings.$inferSelect;

export type EffectiveSettings = {
  /** 다음 실행의 프로그램 — OpenClaw 에이전트면 null */
  program: RunnerProgram | null;
  /** 그 프로그램이 쓸 값 */
  model: string | null;
  effort: string | null;
  permissionMode: RunnerPermissionMode | null;
};

const NO_SETTINGS: EffectiveSettings = { program: null, model: null, effort: null, permissionMode: null };
const NO_CHOICE = { model: null, effort: null };

/** 그 에이전트의 프로그램과 「새 세션 시작값」 — 에이전트가 없으면 모두 기본 */
export async function sessionDefaultsOf(db: DbOrTx, agentId: string): Promise<EffectiveSettings> {
  const row = await one(
    db
      .select({
        program: agents.program,
        model: agents.sessionDefaultModel,
        effort: agents.sessionDefaultEffort,
        permissionMode: agents.sessionDefaultPermissionMode,
      })
      .from(agents)
      .where(eq(agents.id, agentId)),
  );
  return row ?? { ...NO_SETTINGS };
}

export async function getSettingsRow(
  db: DbOrTx,
  key: { conversationId: string; agentId: string },
): Promise<ConversationAgentSettingsRow | undefined> {
  return one(
    db
      .select()
      .from(conversationAgentSettings)
      .where(
        and(
          eq(conversationAgentSettings.conversationId, key.conversationId),
          eq(conversationAgentSettings.agentId, key.agentId),
        ),
      ),
  );
}

/** 이 세션이 그 프로그램에 기억하는 모델과 추론 강도 */
function choiceOf(
  row: ConversationAgentSettingsRow | undefined,
  defaults: EffectiveSettings,
  program: RunnerProgram | null,
): { model: string | null; effort: string | null } {
  if (program === defaults.program) {
    const { model, effort } = row ?? defaults;
    return { model, effort };
  }
  return (program === null ? undefined : row?.programChoices?.[program]) ?? NO_CHOICE;
}

/**
 * 그 대화에서 그 에이전트가 도는 값 — 행이 있으면 그 값, 없으면 에이전트 시작값. program 을 주면 그 프로그램으로 돌 때의 값이다(보내기로
 * 정한 뒤 설정이 바뀌어도 그 실행은 정한 프로그램으로 돈다)
 */
export async function getEffectiveSettings(
  db: DbOrTx,
  key: { conversationId: string; agentId: string },
  program?: RunnerProgram,
): Promise<EffectiveSettings> {
  const row = await getSettingsRow(db, key);
  const defaults = await sessionDefaultsOf(db, key.agentId);
  const at = program ?? row?.program ?? defaults.program;
  return {
    program: at,
    ...choiceOf(row, defaults, at),
    permissionMode: (row ?? defaults).permissionMode,
  };
}

/**
 * 보낸 필드만 바꾼다. 행이 없으면 시작값에서 출발한 행을 만든다 — 한 필드만 바꿔도 나머지가 「기본」으로 떨어지지 않게. 모델과 추론 강도는
 * 함께 온 프로그램(없으면 지금 프로그램)의 것으로 저장한다 — 다른 사람이 그사이 프로그램을 바꿨어도 남의 프로그램에 모델이 들어가지 않는다
 */
export async function upsertSettings(
  db: DbOrTx,
  input: { conversationId: string; agentId: string; patch: AgentSettingsPatch; userId: string | null },
): Promise<ConversationAgentSettingsRow> {
  const { patch } = input;
  const row = await getSettingsRow(db, input);
  const defaults = await sessionDefaultsOf(db, input.agentId);
  const program = patch.program ?? row?.program ?? defaults.program;
  const before = choiceOf(row, defaults, program);
  const choice = {
    model: patch.model === undefined ? before.model : patch.model,
    effort: patch.effort === undefined ? before.effort : patch.effort,
  };
  const own = program === defaults.program;
  const values = {
    ...(own ? choice : choiceOf(row, defaults, defaults.program)),
    permissionMode:
      patch.permissionMode === undefined ? (row ?? defaults).permissionMode : patch.permissionMode,
    program: patch.program ?? row?.program ?? null,
    programChoices:
      own || program === null ? (row?.programChoices ?? null) : { ...row?.programChoices, [program]: choice },
    updatedBy: input.userId,
    updatedAt: new Date(),
  };
  return sole(
    db
      .insert(conversationAgentSettings)
      .values({ conversationId: input.conversationId, agentId: input.agentId, ...values })
      .onConflictDoUpdate({
        target: [
          conversationAgentSettings.workspaceId,
          conversationAgentSettings.conversationId,
          conversationAgentSettings.agentId,
        ],
        set: values,
      })
      .returning(),
  );
}

/**
 * 상태 줄에 오르는 에이전트(S13) — 그 채널의 러너 에이전트 멤버(DM 이면 그 DM 의 에이전트도 멤버다). 보관한 에이전트는 빠진다.
 * conversationId 를 주면 그 대화에 초대한 러너 에이전트도 뒤에 든다(세션 에이전트 초대 스펙 5.2) — 새 세션 창(대화 없음)은 주지 않는다
 */
export async function settingsAgentsOf(
  db: DbOrTx,
  channelId: string,
  conversationId?: string,
): Promise<Array<{ id: string; runnerTokenId: string | null; program: RunnerProgram | null }>> {
  const ids =
    conversationId === undefined
      ? (await listMembers(db, channelId)).filter((m) => m.memberType === "agent").map((m) => m.memberId)
      : await sessionAgentIds(db, { channelId, conversationId });
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: agents.id, runnerTokenId: agents.runnerTokenId, program: agents.program })
    .from(agents)
    .where(and(inArray(agents.id, ids), eq(agents.provider, "runner")));
  // 멤버 차례(들어온 순)를 지킨다
  return ids.flatMap((id) => rows.filter((r) => r.id === id));
}

/** 세션 설정이 러너에 묻는 것 — 상한은 runnerProgramsOf(앱 설정 러너는 마지막 보고의 실효 상한)를 지난다 */
export type SessionSettingsRunners = Pick<RunnerLiveApi, "runnerInfo" | "hasCapability" | "settingsReport">;

/**
 * 그 러너가 그 프로그램에 대해 알린 지금 권한 상한(runnerProgramsOf — hello, 앱 설정 러너는 그 위에 마지막 보고의 실효 상한) — 러너가
 * 붙어 있지 않거나 모르면 null(대조를 건너뛴다). 끊긴 러너의 상한을 서버는 모르지만 실행은 그 러너가 붙어야 돌고, 그때 러너가 자기
 * 천장으로 RUNNER_CEILING 거절한다 — 저장을 막지 않아도 상한 위로 돌지 않는다
 */
export function runnerPermissionCeiling(
  runners: SessionSettingsRunners | null,
  agent: { runnerTokenId: string | null; program: RunnerProgram | null },
): RunnerPermissionMode | null {
  if (!runners || agent.runnerTokenId === null || agent.program === null) return null;
  return (
    runnerProgramsOf(runners, agent.runnerTokenId).find((p) => p.program === agent.program)?.ceiling
      .maxPermissionMode ?? null
  );
}

/**
 * 그 러너가 그 프로그램에 대해 hello 로 알린 모델 목록(작성기 칩 스펙 C3) — 러너가 붙어 있지 않거나 옛 러너면 빈 목록(화면은 고정
 * 목록으로 — C4). member 는 남의 러너가 GET /runners 에 없으므로 상한처럼 대화 설정 응답·agent-ceilings 에 싣는다(5.3)
 */
export function runnerModels(
  runners: Pick<RunnerLiveApi, "runnerInfo"> | null,
  agent: { runnerTokenId: string | null; program: RunnerProgram | null },
): RunnerModelEntry[] {
  if (!runners || agent.runnerTokenId === null || agent.program === null) return [];
  const live = runners.runnerInfo(agent.runnerTokenId);
  return programModels(live?.programs.find((p) => p.program === agent.program));
}

/**
 * 그 세션에서 고를 수 있는 프로그램 — 러너가 알린 차례대로. 드라이버가 없는 프로그램도 쓸 수 없는 것으로 싣는다. 러너가 끊겼으면 빈 목록
 */
export function sessionPrograms(
  runners: SessionSettingsRunners | null,
  agent: { runnerTokenId: string | null },
  choice: (program: RunnerProgram) => { model: string | null; effort: string | null },
): SessionProgram[] {
  if (!runners || agent.runnerTokenId === null) return [];
  return runnerProgramsOf(runners, agent.runnerTokenId).map((p) => ({
    program: p.program,
    available: p.available,
    ...(p.reason === undefined ? {} : { reason: p.reason }),
    ...(p.issue === undefined ? {} : { issue: p.issue }),
    auth: p.auth,
    ...(p.login === undefined ? {} : { login: p.login }),
    ceiling: p.ceiling.maxPermissionMode,
    models: programModels(p),
    ...choice(p.program),
  }));
}

type SessionKey = { conversationId: string; agentId: string; threadRootId?: string };

/**
 * 그 세션에서 그 에이전트의 사용량이 실린 마지막 실행(S7) — 스레드면 그 스레드 런만, 아니면 대화 세션(스레드 아닌) 런만, 최근 20행
 * 안에서. 「실렸다」는 contextTokens·contextWindow 가 둘 다 있거나 세부(contextBreakdown)가 있는 것. 퍼센트와 세부는 이 한 런에서
 * 나온다 — 게이지와 팝오버가 같은 런을 말하게(작성기 칩 스펙 2장)
 */
async function lastContextRun(
  db: DbOrTx,
  key: SessionKey,
  /** 프로그램마다 세션이 따로라 컨텍스트도 따로다 — 그 프로그램의 실행만 본다 */ program?: RunnerProgram | null,
): Promise<RunUsage | null> {
  const rows = await db
    .select({ usage: runs.usage })
    .from(runs)
    .where(
      and(
        eq(runs.conversationId, key.conversationId),
        eq(runs.agentId, key.agentId),
        key.threadRootId === undefined ? isNull(runs.threadRootId) : eq(runs.threadRootId, key.threadRootId),
        // 빈 것은 0.8.0 까지의 서버가 만든 실행이라 에이전트의 프로그램이다
        program == null
          ? undefined
          : eq(
              sql`coalesce(${runs.program}, (select ${agents.program} from ${agents} where ${agents.id} = ${runs.agentId} and ${agents.workspaceId} = ${runs.workspaceId}))`,
              program,
            ),
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(20);
  for (const { usage } of rows) {
    if (!usage) continue;
    if (usage.contextBreakdown !== undefined) return usage;
    const window = usage.contextWindow;
    if (usage.contextTokens !== undefined && window !== undefined && window > 0) return usage;
  }
  return null;
}

type KeptModel = { model: string; label: string };

/**
 * 「기본」으로 이어 가는 이 대화가 유지할 모델 — 그 프로그램으로 한 마지막 실행이 실제로 쓴 것. 직접 고른 것이었어도 같다. 러너에 보내는 값과
 * 화면의 이름이 모두 여기서 나온다. 그 실행이 쓴 모델을 모르면(앞 버전의 러너) null — 다음 실행은 그때의 기본으로 하고, 그것부터 유지한다
 */
export async function keptModelOf(
  db: DbOrTx,
  key: SessionKey,
  program: RunnerProgram | null,
): Promise<KeptModel | null> {
  if (!keepsModel(program)) return null;
  const rows = await db
    .select({ usage: runs.usage, label: runs.modelLabel, status: runs.status })
    .from(runs)
    .where(
      and(
        eq(runs.conversationId, key.conversationId),
        eq(runs.agentId, key.agentId),
        key.threadRootId === undefined ? isNull(runs.threadRootId) : eq(runs.threadRootId, key.threadRootId),
        eq(runs.program, program),
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(20);
  for (const { usage, label, status } of rows) {
    if (usage?.model !== undefined) return { model: usage.model, label: label ?? usage.model };
    if (status === "done") return null;
  }
  return null;
}

/** 유지할 모델을 그 프로그램의 「기본」 자리에 얹는다 */
export function withKeptModel(status: SessionProgram, kept: KeptModel | null): SessionProgram {
  if (kept === null || status.models.length === 0) return status;
  const basic = status.models.find((m) => m.value === "default");
  const hit = status.models.find((m) => m.value === kept.model);
  const label = (hit?.displayName || kept.label).slice(0, 80);
  // Codex 는 목록에 없는 모델도 실행한다. 새 세션과 같은 기본이면 따로 말할 것이 없다
  if (status.program === "codex" && basic?.resolvedLabel === label) return status;
  const efforts = hit?.efforts ?? (status.program === "codex" ? (basic?.efforts ?? []) : []);
  return {
    ...status,
    models: [
      { value: "default", displayName: "Default", efforts, resolvedLabel: label },
      ...status.models.filter((m) => m !== basic),
    ],
    kept: hit || status.program === "codex" ? "ok" : "gone",
  };
}

/** 그 세션에서 마지막으로 시작한 실행의 프로그램 — 화면이 「다음 실행이 넘겨받는다」 를 알린다 */
async function lastProgramOf(
  db: DbOrTx,
  key: SessionKey,
  own: RunnerProgram | null,
): Promise<RunnerProgram | null> {
  const row = await one(
    db
      .select({ program: runs.program })
      .from(runs)
      .where(
        and(
          eq(runs.conversationId, key.conversationId),
          eq(runs.agentId, key.agentId),
          key.threadRootId === undefined
            ? isNull(runs.threadRootId)
            : eq(runs.threadRootId, key.threadRootId),
          isNotNull(runs.startedAt),
        ),
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1),
  );
  return row === undefined ? null : (row.program ?? own);
}

/**
 * 마지막 실행 컨텍스트 사용률 — 그 런에 세부가 있으면 세부의 percentage(창 초과는 100 으로 자른다 — C8), 없으면(옛 러너·세부 받기
 * 실패) round(contextTokens / contextWindow × 100). 없으면 null
 */
export async function contextPercentOf(db: DbOrTx, key: SessionKey): Promise<number | null> {
  return percentOf(await lastContextRun(db, key));
}

/**
 * 마지막 실행의 컨텍스트 세부 — contextPercentOf 와 같은 런. 그 런이 세부를 싣지 않았으면(옛 러너) 그 런의 contextTokens·contextWindow
 * 로 항목 없는 세부를 채운다 — 팝오버가 `사용/창` 한 줄을 보인다(작성기 칩 스펙 C4). 둘 다 없으면 null
 */
export async function contextOf(db: DbOrTx, key: SessionKey): Promise<RunnerContextBreakdown | null> {
  return contextOfUsage(await lastContextRun(db, key));
}

function contextOfUsage(usage: RunUsage | null): RunnerContextBreakdown | null {
  if (!usage) return null;
  if (usage.contextBreakdown !== undefined) return usage.contextBreakdown;
  const tokens = usage.contextTokens;
  const window = usage.contextWindow;
  if (tokens === undefined || window === undefined || window <= 0) return null;
  // percentage 는 자르지 않는다 — 세부처럼 100 을 넘으면 팝오버가 「창 초과」를 보인다(게이지 퍼센트는 percentOf 가 자른다)
  return {
    model: (usage.model ?? "").slice(0, 128),
    totalTokens: tokens,
    maxTokens: window,
    percentage: (tokens / window) * 100,
    categories: [],
  };
}

const clampPercent = (n: number) => Math.min(100, Math.max(0, Math.round(n)));

function percentOf(usage: RunUsage | null): number | null {
  if (!usage) return null;
  if (usage.contextBreakdown !== undefined) return clampPercent(usage.contextBreakdown.percentage);
  const tokens = usage.contextTokens;
  const window = usage.contextWindow;
  if (tokens === undefined || window === undefined || window <= 0) return null;
  return clampPercent((tokens / window) * 100);
}

export async function toConversationAgentSettings(
  db: DbOrTx,
  key: { conversationId: string; agentId: string; threadRootId?: string },
  runners: SessionSettingsRunners | null,
): Promise<ConversationAgentSettings> {
  const { program, ...settings } = await getEffectiveSettings(db, key);
  const last = await lastContextRun(db, key, program);
  const row = await getSettingsRow(db, key);
  const defaults = await sessionDefaultsOf(db, key.agentId);
  const placed = await one(
    db.select({ runnerTokenId: agents.runnerTokenId }).from(agents).where(eq(agents.id, key.agentId)),
  );
  const agent = { runnerTokenId: placed?.runnerTokenId ?? null, program };
  const lastProgram = await lastProgramOf(db, key, defaults.program);
  const keeps =
    agent.runnerTokenId !== null && (runners?.hasCapability(agent.runnerTokenId, "keepModel") ?? false);
  const programs: SessionProgram[] = [];
  for (const p of sessionPrograms(runners, agent, (of) => choiceOf(row, defaults, of)))
    programs.push(keeps ? withKeptModel(p, await keptModelOf(db, key, p.program)) : p);
  return {
    agentId: key.agentId,
    ...(program === null ? {} : { program }),
    ...(lastProgram === null ? {} : { lastProgram }),
    programs,
    ...settings,
    contextPercent: percentOf(last),
    ceiling: runnerPermissionCeiling(runners, agent),
    context: contextOfUsage(last),
    models: programs.find((p) => p.program === program)?.models ?? runnerModels(runners, agent),
  };
}

/**
 * 그 대화의 그 에이전트 설정을 바꿀 수 있는가(S2·5.3) — 상태 줄에 오르는 에이전트가 아니면(OpenClaw·채널 밖) 404, 그 밖은
 * authorizeSessionSettings. 채널을 읽을 수 있는지는 호출자가 먼저 본다
 */
export async function assertSettingsWritable(
  db: DbOrTx,
  input: {
    workspaceId: string;
    channelId: string;
    /** 이미 있는 대화면 그 대화 — 초대한 러너 에이전트도 고른다. 새 세션의 첫 글은 없다(아직 초대가 없다) */
    conversationId?: string;
    agentId: string;
    user: { id: string; role: TeamRole | undefined };
    patch: Pick<AgentSettingsPatch, "program" | "permissionMode">;
    runners: SessionSettingsRunners | null;
  },
  notFound: () => Error,
): Promise<void> {
  const agent = (await settingsAgentsOf(db, input.channelId, input.conversationId)).find(
    (a) => a.id === input.agentId,
  );
  if (!agent) throw notFound();
  const { patch } = input;
  const now =
    input.conversationId === undefined
      ? await sessionDefaultsOf(db, agent.id)
      : await getEffectiveSettings(db, { conversationId: input.conversationId, agentId: agent.id });
  const program = patch.program ?? now.program;
  authorizeSessionSettings({
    canRead: true,
    ownsConnection: (await agentActor(db, input.workspaceId, input.agentId, input.user)).ownsConnection,
    role: input.user.role,
    permissionMode: patch.permissionMode,
    ceiling: runnerPermissionCeiling(input.runners, { ...agent, program }),
  });
  if (patch.program !== undefined && patch.program !== now.program)
    await assertProgramSelectable(db, {
      agentId: agent.id,
      program: patch.program,
      // 되돌아가는 길은 막지 않는다 — 에이전트의 프로그램은 고르지 않은 세션이 이미 쓰는 것이다
      goingHome: patch.program === agent.program,
      permissionMode: patch.permissionMode === undefined ? now.permissionMode : patch.permissionMode,
      runners: input.runners,
    });
}

/**
 * 그 에이전트가 그 프로그램으로 돌 수 있는가 — 세션의 전환과 에이전트의 프로그램 바꾸기가 같이 쓴다. 러너가 알리지 않았거나 꺼 둔 프로그램,
 * 그 프로그램의 상한보다 넓은 권한이면 VALIDATION, 러너가 끊겨 알 수 없으면 ADAPTER_UNAVAILABLE. 고른 권한을 말없이 바꾸지 않는다
 */
export async function assertProgramSelectable(
  db: DbOrTx,
  input: {
    agentId: string;
    program: RunnerProgram;
    goingHome?: boolean;
    permissionMode: RunnerPermissionMode | null;
    runners: SessionSettingsRunners | null;
  },
): Promise<void> {
  const label = RUNNER_PROGRAM_NAME[input.program];
  const agent = await one(
    db
      .select({
        runnerTokenId: agents.runnerTokenId,
        bot: agents.runnerBot,
        allowOutsideWorkdir: agents.allowOutsideWorkdir,
      })
      .from(agents)
      .where(eq(agents.id, input.agentId)),
  );
  if (!agent) throw apiError("NOT_FOUND", "agent not found");
  // 봇의 외부 MCP 를 붙이는 드라이버는 Claude Code 뿐이다 — 도구가 말없이 사라지지 않게
  if (input.program !== "claude" && Object.keys(agent.bot?.mcpServers ?? {}).length > 0)
    throw apiError("VALIDATION", `MCP 서버를 쓰는 봇은 ${label}로 실행할 수 없습니다`, {
      field: "mcpServers",
    });
  const status = agent.runnerTokenId === null ? [] : runnerProgramsOf(input.runners, agent.runnerTokenId);
  if (status.length === 0) {
    if (input.goingHome) return;
    throw apiError(
      "ADAPTER_UNAVAILABLE",
      `러너가 연결되어 있지 않아 ${label}를 쓸 수 있는지 확인하지 못했습니다`,
    );
  }
  const at = status.find((p) => p.program === input.program);
  if (!at?.available) {
    if (input.goingHome) return;
    throw apiError(
      "VALIDATION",
      `이 러너에서 ${label}를 쓸 수 없습니다${at?.reason === undefined ? "" : `: ${at.reason}`}`,
      { field: "program" },
    );
  }
  if (
    input.permissionMode !== null &&
    permissionModeRank(input.permissionMode) > permissionModeRank(at.ceiling.maxPermissionMode)
  )
    throw apiError(
      "VALIDATION",
      `이 러너에서 ${label}의 최대 권한은 ${at.ceiling.maxPermissionMode}입니다. 권한을 낮춘 뒤 프로그램을 변경하세요`,
      { field: "permissionMode" },
    );
  if (agent.allowOutsideWorkdir && at.ceiling.allowOutsideWorkdir !== true)
    throw apiError("VALIDATION", `이 러너는 ${label}에 작업 디렉터리 밖 접근을 허용하지 않습니다`, {
      field: "outsideWorkdir",
    });
}

/**
 * 에이전트의 프로그램을 바꾼다 — 그 뒤에 여는 세션부터다. 지금 있는 세션은 옛 프로그램에 고정한다. 모델·추론 강도 열은 늘 에이전트의
 * 프로그램 것이라(db/schema.ts) 옛 것을 program_choices 로 옮기고 새 프로그램이 기억하던 것을 꺼내 놓는다. 새 세션 시작값의 모델과 추론
 * 강도도 옛 프로그램의 것이라 비운다
 */
export async function changeAgentProgram(db: DbOrTx, agentId: string, to: RunnerProgram): Promise<void> {
  const from = (await sessionDefaultsOf(db, agentId)).program;
  if (from === null || from === to) return;
  const t = conversationAgentSettings;
  // 설정을 고른 적 없이 실행만 한 세션 — 행이 없으면 바뀐 프로그램을 따라간다
  const ran = await db
    .selectDistinct({ conversationId: agentSessions.conversationId })
    .from(agentSessions)
    .leftJoin(
      t,
      and(eq(t.conversationId, agentSessions.conversationId), eq(t.agentId, agentSessions.agentId)),
    )
    .where(and(eq(agentSessions.agentId, agentId), isNull(t.agentId)));
  for (const { conversationId } of ran)
    await upsertSettings(db, { conversationId, agentId, patch: { program: from }, userId: null });
  // 0.8.0 까지의 서버가 만든 세션 — 빈 것은 에이전트의 프로그램이라는 뜻이라 바꾸기 전에 적는다
  await db
    .update(agentSessions)
    .set({ program: from })
    .where(and(eq(agentSessions.agentId, agentId), isNull(agentSessions.program)));
  await db
    .update(t)
    .set({
      program: sql`coalesce(${t.program}, ${from})`,
      model: sql`${t.programChoices} -> ${to}::text ->> 'model'`,
      effort: sql`${t.programChoices} -> ${to}::text ->> 'effort'`,
      programChoices: sql`(coalesce(${t.programChoices}, '{}'::jsonb) - ${to}::text) || jsonb_build_object(${from}::text, jsonb_build_object('model', ${t.model}, 'effort', ${t.effort}))`,
    })
    .where(eq(t.agentId, agentId));
  await db
    .update(agents)
    .set({ program: to, sessionDefaultModel: null, sessionDefaultEffort: null })
    .where(eq(agents.id, agentId));
}
