import { z } from "zod";
import { Id } from "../common";
import {
  RunnerContextBreakdown,
  EffortName,
  RunnerModelEntry,
  RunnerPermissionMode,
  RunnerProgram,
  RunnerProgramIssue,
  RunnerProgramLogin,
  SessionDefaults,
} from "../domain";

// 러너 에이전트의 세션 설정(세션 설정 스펙 5장) — 대화 × 러너 에이전트마다 모델·effort·권한 모드. null 은 「기본」이다:
// 모델·effort 는 프로그램 기본, 권한은 실행 때 min(default, 그 러너의 상한)

const SettingModel = z.string().min(1).max(128);

/**
 * 그 에이전트 러너가 hello 로 알린 그 프로그램의 권한 상한 — 러너가 끊겼거나 모르면 null. 화면은 이 위의 권한 모드를 누구에게나
 * 고르지 못하게 한다(스펙 5.3)
 */
const PermissionCeiling = RunnerPermissionMode.nullable();

/**
 * 그 에이전트의 러너가 알린 프로그램 하나와 이 세션이 그 프로그램에 기억하는 모델·추론 강도(실행 프로그램 스펙 5장). 처음이면 둘 다
 * null(「기본」)이다. available 이 false 면 고를 수 없고 reason 이 까닭이다
 */
export const SessionProgram = z.object({
  program: RunnerProgram,
  available: z.boolean(),
  reason: z.string().optional(),
  issue: RunnerProgramIssue.optional(),
  /** missing 이면 그 컴퓨터에서 로그인해야 한다 */
  auth: z.enum(["ok", "missing", "unknown"]).optional(),
  login: RunnerProgramLogin.optional(),
  ceiling: PermissionCeiling,
  models: z.array(RunnerModelEntry),
  /**
   * 이 세션이 「기본」으로 쓸 때 앞의 실행에서 쓴 모델을 유지한다 — models 의 default 줄이 그 모델이다. gone 이면 그 모델을 이제 쓸 수 없어
   * 「기본」으로는 실행되지 않는다. 없으면 새 세션과 같은 기본이다
   */
  kept: z.enum(["ok", "gone"]).optional(),
  model: z.string().nullable(),
  effort: EffortName.nullable(),
});
export type SessionProgram = z.infer<typeof SessionProgram>;

/**
 * GET /conversations/:id/agent-settings 의 한 줄. model·effort·ceiling·models·context 는 모두 program 의 것이다. contextPercent 는 그 세션에서 그 에이전트의 마지막 실행 — 없으면 null.
 * ceiling 은 그 대화를 읽을 수 있는 누구에게나 싣는다
 */
export const ConversationAgentSettings = SessionDefaults.extend({
  agentId: Id,
  /** 다음 실행의 프로그램. 옛 서버는 싣지 않는다 */
  program: RunnerProgram.optional(),
  /** 고를 수 있는 프로그램 — 러너가 끊겼으면 빈 목록. 옛 서버는 싣지 않는다 */
  programs: z.array(SessionProgram).optional(),
  /** 이 세션에서 마지막으로 실행한 프로그램 — program 과 다르면 다음 실행이 대화를 넘겨받는다. 실행한 적이 없으면 없다 */
  lastProgram: RunnerProgram.optional(),
  contextPercent: z.int().min(0).max(100).nullable(),
  ceiling: PermissionCeiling,
  /** contextPercent 와 같은 실행의 컨텍스트 세부 — 그 실행이 세부를 싣지 않았으면(옛 러너·받기 실패) null */
  context: RunnerContextBreakdown.nullable(),
  /** 그 에이전트 러너가 알린 그 프로그램의 모델 — 러너가 끊겼거나 옛 러너면 빈 목록(화면은 고정 목록으로) */
  models: z.array(RunnerModelEntry),
});
export type ConversationAgentSettings = z.infer<typeof ConversationAgentSettings>;

/** GET /channels/:id/agent-ceilings 의 한 줄 — 대화가 아직 없는 새 세션 창이 쓴다. 계산은 ConversationAgentSettings.ceiling 과 같다 */
export const AgentCeiling = z.object({
  agentId: Id,
  program: RunnerProgram.optional(),
  programs: z.array(SessionProgram).optional(),
  ceiling: PermissionCeiling,
  models: z.array(RunnerModelEntry),
});
export type AgentCeiling = z.infer<typeof AgentCeiling>;

const PATCH_FIELDS = {
  /** 이 세션의 프로그램. 함께 온 model·effort 는 이 프로그램의 것이다. 없으면 지금 프로그램의 것 */
  program: RunnerProgram.optional(),
  model: SettingModel.nullable().optional(),
  effort: EffortName.nullable().optional(),
  permissionMode: RunnerPermissionMode.nullable().optional(),
};
const hasField = (v: Record<string, unknown>) => Object.keys(PATCH_FIELDS).some((k) => v[k] !== undefined);
const NEEDS_FIELD = { message: "program, model, effort, permissionMode 중 하나는 있어야 합니다" };

/** PATCH /conversations/:id/agent-settings/:agentId — 보낸 필드만 바꾼다. null 은 「기본」으로 되돌린다 */
export const AgentSettingsPatch = z.object(PATCH_FIELDS).refine(hasField, NEEDS_FIELD);
export type AgentSettingsPatch = z.infer<typeof AgentSettingsPatch>;

/** 새 세션의 첫 글과 함께 오는 에이전트 하나의 설정(S11) */
export const AgentSettingsEntry = z.object({ agentId: Id, ...PATCH_FIELDS }).refine(hasField, NEEDS_FIELD);
export type AgentSettingsEntry = z.infer<typeof AgentSettingsEntry>;
export * from "./invited-agents";
