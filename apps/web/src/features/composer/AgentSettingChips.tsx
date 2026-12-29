import { Button, MenuItem, MenuSection } from "@develma/ui";
import {
  type AgentSettingsPatch,
  type ConversationAgentSettings,
  permissionModeRank,
  RUNNER_PERMISSION_MODES,
  appliedPermissionMode,
  type RunnerPermissionMode,
  type RunnerProgram,
  resolvePermissionMode,
} from "@dodok/shared";
import { ChevronDownIcon } from "lucide-react";
import { ModelPicker, type ModelPickerProps } from "@/features/programs/ModelPicker";
import { DEFAULT_LABEL } from "@/features/programs/models";
import { cn } from "@/lib/utils";
import { AppMenu } from "@/ui/app-menu";

/** default 보다 높은 권한(acceptEdits)은 러너 주인·admin 만(S2) */
export const RAISE_LOCKED = "러너 소유자와 관리자만 더 높은 권한을 선택할 수 있습니다";
export const ABOVE_CEILING = (ceiling: RunnerPermissionMode) =>
  `러너의 최대 권한(${ceiling})보다 높은 권한은 선택할 수 없습니다`;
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

/** 칩 안의 보이는 글 — 「이름 값」, 이름은 흐린 색(작성기 도구 줄 스펙 T2) */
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

/** 러너가 알린 프로그램이 없을 때(끊김) 창이 보는 지금 프로그램의 목록 */
const programsOf = (row: ConversationAgentSettings, program: RunnerProgram) => {
  if (row.programs !== undefined && row.programs.length > 0) return row.programs;
  if (row.models.length === 0) return [];
  const { ceiling, models, model, effort } = row;
  return [{ program, available: true, ceiling, models, model, effort }];
};

/**
 * 작성기 위의 두 칸 — 프로그램과 모델과 추론 강도를 함께 고르는 버튼, 그리고 권한. 고르면 바로 저장한다(부르는 쪽이 대화면 PATCH, 새 세션
 * 창이면 보류 값). 설정 패널의 grid 가 이 둘을 한 칸씩 열로 맞춘다(채널 UI·권한 모드 스펙 2장)
 */
export function AgentSettingChips({
  handle,
  row,
  program,
  picker,
  canRaise,
  onSave,
  stacked = false,
}: {
  handle: string;
  row: ConversationAgentSettings;
  program: RunnerProgram;
  picker: Pick<
    ModelPickerProps,
    "onRefresh" | "scope" | "error" | "lastProgram" | "running" | "tasks" | "onOpenChange"
  >;
  canRaise: boolean;
  onSave: (patch: AgentSettingsPatch) => Promise<boolean>;
  /** 칩을 세로로 쌓아 폭을 채운다(좁은 화면 시트의 1명) */
  stacked?: boolean;
}) {
  const ceiling = row.ceiling ?? undefined;
  const locks = RUNNER_PERMISSION_MODES.map((mode) => ({
    mode,
    lock: permissionLock(mode, { canRaise, ceiling }),
  }));
  const permissionDefault = defaultPermissionLabel(ceiling);
  const permissionLabel =
    row.permissionMode === null ? permissionDefault : permissionName(program, row.permissionMode);

  return (
    <>
      <span className={cn("flex min-w-0 items-center", stacked && "w-full")}>
        <ModelPicker
          handle={`@${handle}`}
          value={{ program, model: row.model, effort: row.effort }}
          programs={programsOf(row, program)}
          stacked={stacked}
          onChange={onSave}
          {...picker}
        />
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
          selectedKeys={[row.permissionMode ?? DEFAULT_KEY]}
          onSelectionChange={(keys) => {
            const [key] = keys;
            // 고른 것을 다시 고르면 빈 묶음이 온다
            if (key === undefined) return;
            const v = String(key);
            const next = v === DEFAULT_KEY ? null : (v as RunnerPermissionMode);
            if (next !== row.permissionMode) void onSave({ permissionMode: next });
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
