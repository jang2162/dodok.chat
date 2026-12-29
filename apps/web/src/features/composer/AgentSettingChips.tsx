import { Button, MenuItem, MenuSection, MenuSeparator, TextInput } from "@develma/ui";
import {
  type AgentSettingsPatch,
  type ConversationAgentSettings,
  permissionModeRank,
  RUNNER_EFFORTS,
  RUNNER_PERMISSION_MODES,
  appliedPermissionMode,
  type RunnerModelEntry,
  type RunnerPermissionMode,
  type RunnerProgram,
  resolvePermissionMode,
} from "@dodok/shared";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { effortLabel as effortName } from "@/features/conversations/agentSettings";
import { cn } from "@/lib/utils";
import { AppMenu, AppMenuItem } from "@/ui/app-menu";

/** 「기본」 — 모델·effort 는 프로그램 기본, 권한은 실행 때 min(default, 러너 상한)(세션 설정 스펙 S5) */
export const DEFAULT_LABEL = "기본";
/**
 * 노력치 「기본」 — SDK 가 모델의 기본 노력치를 알리지 않고, 고정표는 판이 바뀌면 틀린 값을 보여서 두지 않는다(채널 UI·권한 모드 스펙
 * 2장)
 */
export const EFFORT_DEFAULT_LABEL = `${DEFAULT_LABEL}`;
/** 러너가 모델 목록을 알리지 않을 때(옛 러너·끊김)의 고정 목록 — 그 밖은 「직접 입력」(작성기 칩 스펙 C4) */
export const MODEL_PRESETS = ["sonnet", "opus", "haiku"] as const;
/** default 보다 높은 권한(acceptEdits)은 러너 주인·admin 만(S2) */
export const RAISE_LOCKED = "러너 소유자와 관리자만 더 높은 권한을 선택할 수 있습니다";
export const ABOVE_CEILING = (ceiling: RunnerPermissionMode) =>
  `러너의 최대 권한(${ceiling})보다 높은 권한은 선택할 수 없습니다`;
/** 지금 노력치를 고른 모델이 받지 않는다 — 값은 그대로 둔다(작성기 칩 스펙 5.4) */
export const EFFORT_UNSUPPORTED = "이 모델에서 지원하지 않는 추론 강도";
const CUSTOM_LABEL = "직접 입력";
/** supportedModels 의 「기본」 줄 — 따로 보이지 않고 「기본」(null)에 합친다(C9) */
const DEFAULT_MODEL_VALUE = "default";

export type ModelChoice = { value: string | null; label: string };

/**
 * 모델 「기본」의 글 — 러너가 default 줄에 지금 도는 모델(resolvedLabel)을 실었으면 「기본 · <이름>」, 옛 러너·끊김·고정 목록이면
 * 「기본」(채널 UI·권한 모드 스펙 2장)
 */
export function defaultModelLabel(models: readonly RunnerModelEntry[]): string {
  const resolved = models.find((m) => m.value === DEFAULT_MODEL_VALUE)?.resolvedLabel;
  return resolved ? `${DEFAULT_LABEL} · ${resolved}` : DEFAULT_LABEL;
}

/** 권한 「기본」의 글 — 실행 때 쓰는 값(min(default, 상한) — runner-adapter 와 같은 계산)을 붙인다 */
export function defaultPermissionLabel(ceiling: RunnerPermissionMode | undefined): string {
  return `${DEFAULT_LABEL} · ${resolvePermissionMode(null, ceiling)}`;
}

/** 권한 선택지의 글 — 그 프로그램이 다른 모드로 실행하면 그것까지 */
export function permissionName(program: RunnerProgram, mode: RunnerPermissionMode): string {
  const applied = appliedPermissionMode(program, mode);
  return applied === mode ? mode : `${mode}(${applied}로 실행)`;
}

/** 권한 선택지 하나가 막힌 사유 — 상한 위가 먼저(누구도 못 고른다), 그다음 올리기 권한 */
export function permissionLock(
  mode: RunnerPermissionMode,
  opts: { canRaise: boolean; ceiling: RunnerPermissionMode | undefined },
): string | undefined {
  if (opts.ceiling !== undefined && permissionModeRank(mode) > permissionModeRank(opts.ceiling))
    return ABOVE_CEILING(opts.ceiling);
  if (!opts.canRaise && permissionModeRank(mode) > permissionModeRank("default")) return RAISE_LOCKED;
  return undefined;
}

/**
 * 모델 칩의 선택지 — 「기본」(null) + 러너가 알린 모델(표시 이름). default 줄은 「기본」에 합친다(C9). 목록이 비면(옛 러너·끊김)
 * 고정 목록(C4). 저장된 값이 목록에 없으면(직접 입력했던 값·다른 러너로 옮긴 프로젝트) 맨 위에 그 값 그대로 — 사라지게 두지 않는다
 */
export function modelChoices(models: readonly RunnerModelEntry[], saved: string | null): ModelChoice[] {
  const listed: ModelChoice[] =
    models.length === 0
      ? MODEL_PRESETS.map((m) => ({ value: m, label: m }))
      : models
          .filter((m) => m.value !== DEFAULT_MODEL_VALUE)
          .map((m) => ({ value: m.value, label: m.displayName || m.value }));
  const choices: ModelChoice[] = [{ value: null, label: defaultModelLabel(models) }, ...listed];
  if (saved !== null && !choices.some((c) => c.value === saved))
    return [{ value: saved, label: saved }, ...choices];
  return choices;
}

/**
 * 노력치 칩의 선택지 — 고른 모델이 받는 단계, 「기본」이면 default 줄의 것. 그 줄이 있으면 빈 목록도 그대로(그 모델은 노력치를 안
 * 받는다 — 칩은 「기본」만, 저장된 값은 범위 밖 경고 — 스펙 5.4). 줄이 없으면(목록이 없는 옛 러너·끊김, 목록에 없는 모델) 다섯 단계
 * 전부(C4)
 */
export function effortChoices(models: readonly RunnerModelEntry[], model: string | null): string[] {
  const row = models.find((m) => m.value === (model ?? DEFAULT_MODEL_VALUE));
  return row ? row.efforts : [...RUNNER_EFFORTS];
}

/**
 * 칩이 보이는 모델 값 — 「기본」(null)이면 defaultModelLabel, 러너가 알린 표시 이름, 목록에 없으면 저장값 그대로(알약도 같은 값 —
 * 작성기 도구 줄 스펙 T3)
 */
export function modelLabelOf(row: ConversationAgentSettings, models: readonly RunnerModelEntry[]): string {
  if (row.model === null) return defaultModelLabel(models);
  return modelChoices(models, row.model).find((c) => c.value === row.model)?.label ?? row.model;
}

/** 칩 안의 보이는 글 — 「이름 값」, 이름은 흐린 색(칩 셋이 모두 「기본」이어도 어느 칩인지 보이게 — 작성기 도구 줄 스펙 T2) */
function ChipText({ name, value }: { name: string; value: string }) {
  return (
    <>
      <span className="shrink-0 text-ui-muted">{name}</span> <span className="truncate">{value}</span>
    </>
  );
}

// 최대폭은 12rem 과 칸 폭 가운데 작은 쪽 — 패널 grid 의 열이 좁으면 칸 안에서 줄임표(채널 UI·권한 모드 스펙 2장)
const CHIP = "min-w-0 max-w-[min(12rem,100%)] font-normal";
/** 좁은 화면 시트에서 세로로 쌓을 때 — 폭을 채우고 글은 왼쪽 */
const STACKED = "w-full min-w-0 justify-start font-normal";
/** 「기본」(null)의 메뉴 항목 id */
const DEFAULT_KEY = "+default";

/**
 * 작성기 위 칩 셋(작성기 칩 스펙 5.4) — 모델·노력치(effort)·권한. 칩을 누르면 그 칩의 선택지만 뜨고, 고르면 바로 저장한다(부르는 쪽이 대화면
 * PATCH, 새 세션 창이면 보류 값). 실패·잠금 사유는 부르는 쪽이 그린다. 내는 요소는 셋(모델 칸 — 직접 입력 칸을 품는다·노력·권한) —
 * 설정 패널의 grid 가 이 셋을 한 칸씩 열로 맞춘다(채널 UI·권한 모드 스펙 2장)
 */
export function AgentSettingChips({
  handle,
  row,
  program,
  models,
  canRaise,
  saving = false,
  onSave,
  stacked = false,
}: {
  handle: string;
  row: ConversationAgentSettings;
  program: RunnerProgram;
  /** 그 에이전트 러너가 알린 모델 — 비면 고정 목록 */
  models: readonly RunnerModelEntry[];
  canRaise: boolean;
  saving?: boolean;
  onSave: (patch: AgentSettingsPatch) => Promise<boolean>;
  /** 칩을 세로로 쌓아 폭을 채운다(좁은 화면 시트의 1명) */
  stacked?: boolean;
}) {
  const [custom, setCustom] = useState<string | null>(null);
  const ceiling = row.ceiling ?? undefined;
  const choices = modelChoices(models, row.model);
  const modelLabel = modelLabelOf(row, models);
  const efforts = effortChoices(models, row.model);
  const effortOff = row.effort !== null && !efforts.includes(row.effort);
  const locks = RUNNER_PERMISSION_MODES.map((mode) => ({
    mode,
    lock: permissionLock(mode, { canRaise, ceiling }),
  }));
  const effortLabel = row.effort === null ? EFFORT_DEFAULT_LABEL : effortName(row.effort);
  const permissionDefault = defaultPermissionLabel(ceiling);
  const permissionLabel =
    row.permissionMode === null ? permissionDefault : permissionName(program, row.permissionMode);

  const pick = (patch: AgentSettingsPatch) => void onSave(patch);
  // 메뉴 항목의 id 는 문자열이다 — 「기본」(null)은 이 이름으로 싣는다
  const toValue = (v: string | null) => v ?? DEFAULT_KEY;
  const fromValue = (v: string) => (v === DEFAULT_KEY ? null : v);

  async function saveCustom(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const model = custom?.trim() ?? "";
    if (model === "") return setCustom(null);
    if (model === row.model || (await onSave({ model }))) setCustom(null);
  }

  return (
    <>
      <span className={cn("flex min-w-0 items-center gap-1", stacked && "w-full")}>
        <AppMenu
          align="start"
          trigger={
            <Button
              size={stacked ? "md" : "sm"}
              color="neutral"
              buttonStyle="outline"
              shape="pill"
              className={stacked ? STACKED : CHIP}
              disabled={saving}
              aria-label={`@${handle} 모델: ${modelLabel}`}
            >
              <ChipText name="모델" value={modelLabel} />
              <ChevronDownIcon className="size-3 opacity-60" aria-hidden />
            </Button>
          }
        >
          <MenuSection
            aria-label="모델"
            selectionMode="single"
            selectedKeys={[toValue(row.model)]}
            onSelectionChange={(keys) => {
              const [key] = keys;
              // 고른 것을 다시 고르면 빈 묶음이 온다
              if (key === undefined) return;
              const v = String(key);
              const next = fromValue(v);
              if (next !== row.model) pick({ model: next });
            }}
          >
            {choices.map((c) => (
              <MenuItem key={toValue(c.value)} id={toValue(c.value)}>
                {c.label}
              </MenuItem>
            ))}
          </MenuSection>
          <MenuSeparator />
          <AppMenuItem returnFocus={false} onSelect={() => setCustom(row.model ?? "")}>
            {CUSTOM_LABEL}
          </AppMenuItem>
        </AppMenu>
        {custom !== null && (
          <form className="flex items-center gap-1" onSubmit={(e) => void saveCustom(e)}>
            <TextInput
              aria-label="모델 이름"
              className="w-36"
              value={custom}
              maxLength={128}
              autoFocus
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setCustom(null);
              }}
            />
            <Button size="sm" type="submit" disabled={saving}>
              저장
            </Button>
          </form>
        )}
      </span>

      <AppMenu
        align="start"
        trigger={
          <Button
            size={stacked ? "md" : "sm"}
            color="neutral"
            buttonStyle="outline"
            shape="pill"
            className={stacked ? STACKED : CHIP}
            disabled={saving}
            aria-label={`@${handle} 추론 강도: ${effortLabel}${effortOff ? `, ${EFFORT_UNSUPPORTED}` : ""}`}
            aria-invalid={effortOff || undefined}
          >
            {effortOff && <TriangleAlertIcon className="size-3 text-ui-warn-text" aria-hidden />}
            <ChipText name="추론 강도" value={effortLabel} />
            <ChevronDownIcon className="size-3 opacity-60" aria-hidden />
          </Button>
        }
      >
        <MenuSection
          aria-label="추론 강도"
          selectionMode="single"
          selectedKeys={[toValue(row.effort)]}
          onSelectionChange={(keys) => {
            const [key] = keys;
            // 고른 것을 다시 고르면 빈 묶음이 온다
            if (key === undefined) return;
            const v = String(key);
            const next = v === DEFAULT_KEY ? null : v;
            if (next !== row.effort) pick({ effort: next });
          }}
        >
          <MenuItem id={DEFAULT_KEY}>{EFFORT_DEFAULT_LABEL}</MenuItem>
          {efforts.map((level) => (
            <MenuItem key={level} id={level}>
              {effortName(level)}
            </MenuItem>
          ))}
          {effortOff && row.effort !== null && (
            <MenuItem id={row.effort} isDisabled>
              {effortName(row.effort)}: {EFFORT_UNSUPPORTED}
            </MenuItem>
          )}
        </MenuSection>
      </AppMenu>

      <AppMenu
        align="start"
        trigger={
          <Button
            size={stacked ? "md" : "sm"}
            color="neutral"
            buttonStyle="outline"
            shape="pill"
            className={stacked ? STACKED : CHIP}
            disabled={saving}
            aria-label={`@${handle} 권한: ${permissionLabel}`}
          >
            <ChipText name="권한" value={permissionLabel} />
            <ChevronDownIcon className="size-3 opacity-60" aria-hidden />
          </Button>
        }
      >
        <MenuSection
          aria-label="권한"
          selectionMode="single"
          selectedKeys={[toValue(row.permissionMode)]}
          onSelectionChange={(keys) => {
            const [key] = keys;
            // 고른 것을 다시 고르면 빈 묶음이 온다
            if (key === undefined) return;
            const v = String(key);
            const next = v === DEFAULT_KEY ? null : (v as RunnerPermissionMode);
            if (next !== row.permissionMode) pick({ permissionMode: next });
          }}
        >
          <MenuItem id={DEFAULT_KEY}>{permissionDefault}</MenuItem>
          {locks.map(({ mode, lock }) => (
            <MenuItem
              key={mode}
              id={mode}
              {...(lock === undefined ? {} : { isDisabled: true, disabledReason: lock })}
            >
              {permissionName(program, mode)}
            </MenuItem>
          ))}
        </MenuSection>
      </AppMenu>
    </>
  );
}
