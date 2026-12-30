import {
  type ConversationAgentSettings,
  RUNNER_EFFORTS,
  type RunnerModelEntry,
  type RunnerProgram,
} from "@dodok/shared";
import { effortLabel } from "@/features/conversations/agentSettings";

/** 「기본」 — 모델·추론 강도는 프로그램 기본, 권한은 실행 때 min(default, 러너 상한)(세션 설정 스펙 S5) */
export const DEFAULT_LABEL = "기본";
/** 러너가 Claude Code 의 모델 목록을 알리지 않을 때(옛 러너·끊김)의 고정 목록. 다른 프로그램에는 고정 목록이 없다 */
export const MODEL_PRESETS = ["sonnet", "opus", "haiku"] as const;
/** 지금 추론 강도를 고른 모델이 받지 않는다 — 값은 그대로 둔다 */
export const EFFORT_UNSUPPORTED = "이 모델에서 지원하지 않는 추론 강도";
/** supportedModels 의 「기본」 줄 — 따로 보이지 않고 「기본」(null)에 합친다(C9) */
const DEFAULT_MODEL_VALUE = "default";

/** group 은 묶어 보일 이름 — OpenCode 의 공급자 */
export type ModelChoice = { value: string | null; label: string; group?: string; detail?: string };
/** 이 세션이 「기본」으로 유지하는 모델이 있는가(SessionProgram.kept) */
export type KeptModel = "ok" | "gone" | undefined;
export type ProgramChoice = { program: RunnerProgram; model: string | null; effort: string | null };

/** 「기본」이 지금 무엇인지 — 러너가 알리지 않았으면 undefined */
export const resolvedDefault = (models: readonly RunnerModelEntry[]): string | undefined =>
  models.find((m) => m.value === DEFAULT_MODEL_VALUE)?.resolvedLabel;

const FOLLOWS_LAST = "마지막에 사용한 모델을 따라갑니다(터미널 포함)";
const KEEPS = "이 세션에서 사용하던 모델을 유지합니다";
const KEPT_GONE = "사용하던 모델을 더 이상 사용할 수 없습니다. 아래에서 선택하세요";
const UNKNOWN = "모델을 확인하지 못했습니다. 아래에서 선택하세요";

/** 「기본」이 무엇을 따르는지 — 저절로 바뀌는 프로그램만 말한다 */
function defaultDetail(
  program: RunnerProgram,
  models: readonly RunnerModelEntry[],
  kept: KeptModel,
): string | undefined {
  if (kept !== undefined) return kept === "ok" ? KEEPS : KEPT_GONE;
  if (program !== "opencode" || models.length === 0) return undefined;
  return resolvedDefault(models) === undefined ? UNKNOWN : FOLLOWS_LAST;
}

/** 「기본」의 글 — 러너가 지금 쓰는 모델을 알렸으면 「기본 · <이름>」 */
export function defaultModelLabel(models: readonly RunnerModelEntry[]): string {
  const resolved = resolvedDefault(models);
  return resolved ? `${DEFAULT_LABEL} · ${resolved}` : DEFAULT_LABEL;
}

/**
 * 모델의 선택지 — 「기본」(null)과 러너가 알린 모델. 저장된 값이 목록에 없으면(직접 입력했던 값) 맨 위에 그 값 그대로 —
 * 사라지게 두지 않는다
 */
export function modelChoices(
  program: RunnerProgram,
  models: readonly RunnerModelEntry[],
  saved: string | null,
  kept?: KeptModel,
): ModelChoice[] {
  const presets = program === "claude" ? MODEL_PRESETS : [];
  const listed: ModelChoice[] =
    models.length === 0
      ? presets.map((m) => ({ value: m, label: m }))
      : models
          .filter((m) => m.value !== DEFAULT_MODEL_VALUE)
          .map((m) => ({
            value: m.value,
            label: m.displayName || m.value,
            ...(m.group ? { group: m.group } : {}),
          }));
  const detail = defaultDetail(program, models, kept);
  const choices: ModelChoice[] = [
    { value: null, label: defaultModelLabel(models), ...(detail === undefined ? {} : { detail }) },
    ...listed,
  ];
  if (saved !== null && !choices.some((c) => c.value === saved))
    return [{ value: saved, label: saved }, ...choices];
  return choices;
}

/** 이어지는 같은 묶음끼리 — 묶음이 없는 줄은 이름 없는 묶음이다 */
export function groupChoices(
  choices: readonly ModelChoice[],
): { group: string | undefined; items: ModelChoice[] }[] {
  const out: { group: string | undefined; items: ModelChoice[] }[] = [];
  for (const choice of choices) {
    const last = out.at(-1);
    if (last && last.group === choice.group) last.items.push(choice);
    else out.push({ group: choice.group, items: [choice] });
  }
  return out;
}

/** 목록에 없는 모델이 있을 수 있는 까닭 — 목록 아래 한 줄 */
export const MODEL_LIST_NOTE: Partial<Record<RunnerProgram, string>> = {
  opencode: "로그인한 공급자의 모델입니다. opencode.json에만 적은 모델은 사용할 수 없습니다.",
};

/**
 * 추론 강도의 선택지 — 고른 모델이 받는 단계, 「기본」이면 default 줄의 것. 빈 목록이면 그 모델은 받지 않는다. 줄이 없으면(목록에 없는
 * 모델) 그 프로그램의 모델들이 받는 것, 목록도 없으면 다섯 단계
 */
export function effortChoices(models: readonly RunnerModelEntry[], model: string | null): string[] {
  const row = models.find((m) => m.value === (model ?? DEFAULT_MODEL_VALUE));
  if (row) return row.efforts;
  return models.length > 0 ? [...new Set(models.flatMap((m) => m.efforts))] : [...RUNNER_EFFORTS];
}

/** 모델의 보이는 이름 — 알약과 버튼이 같은 글을 쓴다 */
export function modelLabelOf(
  row: Pick<ConversationAgentSettings, "model">,
  models: readonly RunnerModelEntry[],
) {
  if (row.model === null) return defaultModelLabel(models);
  return models.find((m) => m.value === row.model)?.displayName || row.model;
}

/** 버튼의 글 — 「Opus 5.6 · 매우 높음」. 추론 강도가 「기본」이면 모델만 */
export function choiceText(choice: ProgramChoice, models: readonly RunnerModelEntry[]): string {
  const model = modelLabelOf(choice, models);
  return choice.effort === null ? model : `${model} · ${effortLabel(choice.effort)}`;
}
