import {
  Button,
  Drawer,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchInput,
  Slider,
} from "@develma/ui";
import { RUNNER_PROGRAM_NAME, type RunnerProgram, type SessionProgram } from "@dodok/shared";
import { CheckIcon, ChevronDownIcon, InfoIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Header, ListBox, ListBoxItem, ListBoxSection, ToggleButton } from "react-aria-components";
import { effortLabel } from "@/features/conversations/agentSettings";
import { ProgramBadge } from "@/features/runners/ProgramBadge";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { josa } from "@/lib/josa";
import { cn } from "@/lib/utils";
import {
  choiceText,
  DEFAULT_LABEL,
  EFFORT_UNSUPPORTED,
  effortChoices,
  groupChoices,
  MODEL_LIST_NOTE,
  modelChoices,
  modelLabelOf,
  type ProgramChoice,
  resolvedDefault,
} from "./models";
import { blockCopy, type ProgramRow, programRows } from "./programState";

export const PICKER_TITLE = "모델 선택";
export const REFRESHED = "모델 목록을 새로고침했습니다";
export const RUNNING_NOTE = "실행 중입니다. 다음 실행부터 적용됩니다.";
/** 다음 실행이 대화를 넘겨받는다 — 무엇이 넘어가고 무엇이 아닌지 */
export const handoffNote = (from: string) =>
  `${from}에서 바뀝니다. 최근 대화 20개를 넘기고, 읽은 파일과 도구 결과는 넘기지 않습니다. ${from}로 돌아오면 이어서 합니다.`;
export const defaultMovedNote = (from: string, to: string) =>
  `기본 모델이 ${from}에서 ${to}${/[178l]$/i.test(to) ? "로" : josa(to, "으로", "로")} 바뀌었습니다.`;
export const tasksNote = (count: number, to: string) =>
  `백그라운드 작업 ${count}개가 남아 있습니다. ${to}로 변경하면 다음 실행을 시작할 때 종료됩니다.`;

export type ModelPickerProps = {
  handle: string;
  value: ProgramChoice;
  /** 러너가 알린 프로그램과 이 자리가 프로그램마다 기억하는 값. 러너가 끊겼으면 빈 목록 */
  programs: readonly SessionProgram[];
  /** 고르면 바로 저장한다. 프로그램을 바꾸면 셋을 함께 보낸다. 저장하지 못했으면 거짓 */
  onChange: (patch: Partial<ProgramChoice>) => Promise<boolean> | boolean;
  /** 실패하면 보일 글을 던진다. quiet 는 창이 열릴 때 스스로 묻는 것 */
  onRefresh: (quiet?: boolean) => Promise<void>;
  /** 어디까지 적용되는지 한 줄 */
  scope: string;
  error?: string | undefined;
  /** 이 세션에서 마지막으로 실행한 프로그램 */
  lastProgram?: RunnerProgram | undefined;
  running?: boolean;
  /** 앞 프로그램이 쥔 백그라운드 작업 수 — 바꾸기 전에 묻는다 */
  tasks?: number;
  disabled?: boolean;
  /** 폼의 한 칸 */
  field?: boolean;
  /** 좁은 화면 시트에 세로로 쌓은 칸 */
  stacked?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/**
 * 프로그램과 모델, 추론 강도를 고르는 버튼과 창(실행 프로그램 스펙 7장). 넓은 화면은 팝오버, 좁은 화면은 아래에서 올라오는 시트다.
 * 프로그램을 누르면 그 모델 목록을 볼 뿐이고, 모델을 골라야 바뀐다
 */
export function ModelPicker(props: ModelPickerProps) {
  const { handle, value, programs, field = false, stacked = false, disabled = false } = props;
  const narrow = useIsNarrow();
  const [open, setOpen] = useState(false);
  const models = programs.find((p) => p.program === value.program)?.models ?? [];
  const text = choiceText(value, models);
  const offLimits = value.effort !== null && !effortChoices(models, value.model).includes(value.effort);
  const change = (next: boolean) => {
    setOpen(next);
    props.onOpenChange?.(next);
  };
  const trigger = (
    <Button
      size={field || stacked ? "md" : "sm"}
      color="neutral"
      buttonStyle="outline"
      {...(field ? {} : { shape: "pill" as const })}
      className={cn(
        "min-w-0 font-normal",
        field
          ? "w-full max-w-sm justify-start"
          : stacked
            ? "w-full justify-start"
            : "max-w-[min(18rem,100%)]",
      )}
      disabled={disabled}
      aria-label={`${handle} 모델: ${RUNNER_PROGRAM_NAME[value.program]} ${text}${offLimits ? `, ${EFFORT_UNSUPPORTED}` : ""}`}
    >
      <span className={cn("inline-flex min-w-0 items-center gap-1.5", field && "w-72 max-w-full")}>
        <ProgramBadge program={value.program} />
        {offLimits && <TriangleAlertIcon className="size-3 shrink-0 text-ui-warn-text" aria-hidden />}
        <span className="truncate">{text}</span>
        <ChevronDownIcon className={cn("size-3 shrink-0 opacity-60", field && "ml-auto")} aria-hidden />
      </span>
    </Button>
  );
  const body = <PickerBody {...props} narrow={narrow} />;
  if (narrow)
    return (
      <Drawer
        placement="bottom"
        className="h-auto max-h-[88dvh]"
        isDismissable
        isOpen={open}
        onOpenChange={change}
        trigger={trigger}
        title={PICKER_TITLE}
      >
        <div className="pb-[env(safe-area-inset-bottom)]">{body}</div>
      </Drawer>
    );
  return (
    <Popover isOpen={open} onOpenChange={change}>
      <PopoverTrigger>{trigger}</PopoverTrigger>
      <PopoverContent
        placement={field ? "bottom start" : "top start"}
        aria-label={PICKER_TITLE}
        className="w-[27rem] max-w-[calc(100vw-2rem)]"
      >
        {body}
      </PopoverContent>
    </Popover>
  );
}

/** 목록 항목의 id — 모델 이름에 「:」 이 들 수 있어 첫 「:」 에서만 가른다. 「기본」은 빈 이름이다 */
const keyOf = (program: RunnerProgram, model: string | null) => `${program}:${model ?? ""}`;
const choiceOf = (key: string): { program: RunnerProgram; model: string | null } => {
  const at = key.indexOf(":");
  return { program: key.slice(0, at) as RunnerProgram, model: key.slice(at + 1) || null };
};

const GROUP_HEAD = "px-2.5 pt-2 pb-1 text-xs text-ui-muted";
const NOTE = "rounded-ui bg-ui-sunken px-2.5 py-2 text-xs";

function PickerBody({
  value,
  programs,
  onChange,
  onRefresh,
  scope,
  error,
  lastProgram,
  running = false,
  tasks = 0,
  narrow,
}: ModelPickerProps & { narrow: boolean }) {
  const [tab, setTab] = useState(value.program);
  const [query, setQuery] = useState("");
  const [asking, setAsking] = useState<ProgramChoice>();
  const [refresh, setRefresh] = useState<{ busy: boolean; done?: string; failed?: string }>({ busy: false });
  const list = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // 좁은 화면에서는 화면 자판이 목록을 가린다
    if (narrow) return;
    // 창이 다 열린 뒤에 — 여는 중에 초점을 옮기면 바깥 창(설정 패널)이 닫힌다
    const timer = setTimeout(() => search.current?.focus());
    return () => clearTimeout(timer);
  }, [narrow]);
  const ask = useRef(onRefresh);
  // 「기본」이 저절로 바뀌는 프로그램이 있으면 연 때의 것을 본다. 실패해도 말하지 않는다 — 쥔 목록은 그대로 쓸 수 있다
  const follows = programs.some((p) => p.program === "opencode" && p.available);
  useEffect(() => {
    if (follows) void ask.current(true).catch(() => undefined);
  }, [follows]);
  useEffect(() => {
    if (!asking) return;
    // 누른 항목이 초점을 다 받은 뒤에 옮긴다
    const timer = setTimeout(() => cancel.current?.focus());
    return () => clearTimeout(timer);
  }, [asking]);

  const rows = programRows(programs, value.program);
  const saved = (program: RunnerProgram) =>
    program === value.program ? value : programs.find((p) => p.program === program);
  const modelsOf = (program: RunnerProgram) => programs.find((p) => p.program === program)?.models ?? [];
  const choices = (program: RunnerProgram) =>
    modelChoices(
      program,
      modelsOf(program),
      saved(program)?.model ?? null,
      programs.find((p) => p.program === program)?.kept,
    );

  const q = query.trim();
  const found = rows.flatMap((row) => {
    if (q === "" || row.state !== "ok") return [];
    const hits = choices(row.program).filter((c) =>
      [c.label, c.value ?? "", c.group ?? ""].some((s) => s.toLowerCase().includes(q.toLowerCase())),
    );
    return hits.length === 0 ? [] : [{ program: row.program, hits }];
  });
  // 목록에 없는 모델은 지금 보는 프로그램의 이름으로 쓴다
  const custom =
    q !== "" && found.length === 0 && rows.some((r) => r.program === tab && r.state === "ok") ? q : undefined;

  async function apply(next: ProgramChoice) {
    setAsking(undefined);
    if (next.program !== value.program) return onChange(next);
    if (next.model === value.model && next.effort === value.effort) return true;
    return onChange({
      ...(next.model === value.model ? {} : { model: next.model }),
      ...(next.effort === value.effort ? {} : { effort: next.effort }),
    });
  }

  function pick(program: RunnerProgram, model: string | null) {
    const remembered = saved(program)?.effort ?? null;
    const fits = remembered !== null && effortChoices(modelsOf(program), model).includes(remembered);
    const next = { program, model, effort: fits ? remembered : null };
    setTab(program);
    setQuery("");
    // 앞에서 쓰던 프로그램으로 돌아가면 그 작업은 그대로 이어진다
    if (program !== value.program && tasks > 0 && program !== lastProgram) setAsking(next);
    else void apply(next);
  }

  async function doRefresh() {
    if (refresh.busy) return;
    setRefresh({ busy: true });
    try {
      await onRefresh();
      setRefresh({ busy: false, done: REFRESHED });
    } catch (e) {
      setRefresh({ busy: false, failed: e instanceof Error ? e.message : String(e) });
    }
  }

  /** 검색 칸에서 ↓ 로 목록에 들어간다. 한글을 조합하는 중의 키는 입력기의 것이다 */
  function toList(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "ArrowDown" || e.nativeEvent.isComposing || e.keyCode === 229) return;
    const option =
      list.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
      list.current?.querySelector<HTMLElement>('[role="option"]');
    if (!option) return;
    e.preventDefault();
    option.focus();
  }

  /** note 는 같은 이름의 모델을 가르는 말 — 묶음의 머리가 보이지 않는 자리(검색)에서만 */
  const option = (key: string, label: string, note?: string, detail?: string) => (
    <ListBoxItem
      key={key}
      id={key}
      textValue={note === undefined ? label : `${label}, ${note}`}
      className={cn(
        "flex cursor-default items-center gap-2 rounded-ui px-2.5 py-1 text-sm text-ui-fg outline-none data-[focus-visible]:ring-2 data-[focus-visible]:ring-ui-focus data-[focus-visible]:ring-inset data-[focused]:bg-ui-hover data-[hovered]:bg-ui-hover data-[selected]:bg-ui-hover data-[selected]:font-medium",
        narrow ? "min-h-11" : "min-h-8",
      )}
    >
      {({ isSelected }) => (
        <>
          <span className="min-w-0 flex-1 break-words">
            {label}
            {note !== undefined && (
              <>
                {" "}
                <span className="font-normal text-ui-muted">{note}</span>
              </>
            )}
            {detail !== undefined && (
              <span className="mt-0.5 block text-xs font-normal text-ui-muted">{detail}</span>
            )}
          </span>
          {isSelected && <CheckIcon className="size-4 shrink-0" aria-hidden />}
        </>
      )}
    </ListBoxItem>
  );
  const listBox = (label: string, children: ReactNode) => (
    <ListBox
      aria-label={label}
      selectionMode="single"
      disallowEmptySelection
      // Esc 는 고른 것을 지우지 않고 창을 닫는다
      escapeKeyBehavior="none"
      selectedKeys={[keyOf(value.program, value.model)]}
      className="outline-none"
      onSelectionChange={(keys) => {
        const [key] = keys;
        if (key === undefined) return;
        const { program, model } = choiceOf(String(key));
        pick(program, model);
      }}
    >
      {children}
    </ListBox>
  );

  const nowDefault = resolvedDefault(modelsOf("opencode"));
  const [openedWith] = useState(nowDefault);
  const moved =
    tab === "opencode" && openedWith !== undefined && nowDefault !== undefined && openedWith !== nowDefault;
  const current = rows.find((r) => r.program === tab);
  // 유지하던 모델이 사라졌다 — 모델부터 골라야 한다
  const lost = value.model === null && programs.find((p) => p.program === value.program)?.kept === "gone";
  const blocked = q === "" && current ? blockCopy(current) : undefined;
  const switched = lastProgram !== undefined && lastProgram !== value.program;
  const to = asking && RUNNER_PROGRAM_NAME[asking.program];

  return (
    <div className="flex flex-col gap-2.5 text-sm">
      <div className="flex items-center gap-1.5">
        <SearchInput
          className="min-w-0 flex-1"
          aria-label="모델 검색"
          ref={search}
          placeholder="모든 프로그램에서 모델 검색"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          maxLength={128}
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          onClear={() => setQuery("")}
          onKeyDown={toList}
        />
        <IconButton
          label="모델 목록 새로고침"
          icon={<RefreshCwIcon className={cn(refresh.busy && "motion-safe:animate-spin")} />}
          size={narrow ? "md" : "sm"}
          aria-busy={refresh.busy}
          onClick={() => void doRefresh()}
        />
      </div>
      <p role="status" className="sr-only">
        {refresh.busy ? "모델 목록을 새로고침하는 중입니다" : refresh.done}
      </p>
      {refresh.failed !== undefined && (
        <p role="alert" className="text-xs text-ui-danger-text">
          {refresh.failed}
        </p>
      )}
      <div className={cn("flex min-h-0 gap-2", narrow && "flex-col")}>
        {q === "" && (
          <div
            role="group"
            aria-label="프로그램"
            className={cn(
              "shrink-0 gap-1",
              narrow ? "grid auto-cols-fr grid-flow-col" : "flex w-36 flex-col",
            )}
          >
            {rows.map((row) => (
              <ProgramTab
                key={row.program}
                row={row}
                selected={tab === row.program}
                narrow={narrow}
                onSelect={() => setTab(row.program)}
              />
            ))}
          </div>
        )}
        <div
          ref={list}
          className={cn(
            "min-w-0 flex-1 overflow-y-auto",
            narrow
              ? "max-h-[40dvh] min-h-48 border-t border-ui-border pt-2"
              : cn("h-56", q === "" && "border-l border-ui-border pl-2"),
          )}
        >
          {q !== "" ? (
            found.length > 0 ? (
              listBox(
                "검색한 모델",
                found.map(({ program, hits }) => (
                  <ListBoxSection key={program}>
                    <Header className={GROUP_HEAD}>{RUNNER_PROGRAM_NAME[program]}</Header>
                    {hits.map((c) => option(keyOf(program, c.value), c.label, c.group))}
                  </ListBoxSection>
                )),
              )
            ) : (
              <>
                <p className="px-2.5 py-2 text-ui-muted">검색 결과가 없습니다</p>
                {custom !== undefined &&
                  listBox(
                    "직접 입력",
                    option(keyOf(tab, custom), `${RUNNER_PROGRAM_NAME[tab]} 모델 이름으로 ‘${custom}’ 사용`),
                  )}
              </>
            )
          ) : blocked ? (
            <div className="flex flex-col gap-1.5 p-2.5">
              <p className="font-medium">{blocked.title}</p>
              <p className="text-ui-muted">{blocked.body}</p>
              {blocked.command !== undefined && (
                <code className="rounded-ui bg-ui-sunken px-2 py-1.5 font-mono text-xs break-all">
                  {blocked.command}
                </code>
              )}
              {blocked.detail !== undefined && (
                <p className="rounded-ui bg-ui-sunken px-2 py-1.5 text-xs">{blocked.detail}</p>
              )}
            </div>
          ) : (
            <>
              {listBox(
                `${RUNNER_PROGRAM_NAME[tab]} 모델`,
                groupChoices(choices(tab)).map(({ group, items }) =>
                  group === undefined ? (
                    items.map((c) => option(keyOf(tab, c.value), c.label, undefined, c.detail))
                  ) : (
                    <ListBoxSection key={group}>
                      <Header className={GROUP_HEAD}>{group}</Header>
                      {items.map((c) => option(keyOf(tab, c.value), c.label))}
                    </ListBoxSection>
                  ),
                ),
              )}
              {MODEL_LIST_NOTE[tab] !== undefined && (
                <p className="px-2.5 pt-2 pb-1 text-xs text-ui-muted">{MODEL_LIST_NOTE[tab]}</p>
              )}
            </>
          )}
        </div>
      </div>
      {asking ? (
        <div role="alertdialog" aria-label={`${to}로 변경`} className={cn(NOTE, "flex flex-col gap-2")}>
          <p>{tasksNote(tasks, to ?? "")}</p>
          <div className="flex justify-end gap-2">
            <Button
              ref={cancel}
              size={narrow ? "md" : "sm"}
              color="neutral"
              onClick={() => setAsking(undefined)}
            >
              취소
            </Button>
            <Button size={narrow ? "md" : "sm"} onClick={() => void apply(asking)}>
              {to}로 변경
            </Button>
          </div>
        </div>
      ) : (
        <>
          {!blocked && !lost && (
            <EffortRow
              value={value}
              efforts={effortChoices(modelsOf(value.program), value.model)}
              name={modelLabelOf(value, modelsOf(value.program))}
              onChange={(effort) => apply({ ...value, effort })}
            />
          )}
          {moved && !blocked && (
            <p role="status" className={cn(NOTE, "flex gap-1.5")}>
              <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>{defaultMovedNote(openedWith, nowDefault)}</span>
            </p>
          )}
          {switched && !blocked && (
            <p className={cn(NOTE, "flex gap-1.5")}>
              <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>{handoffNote(RUNNER_PROGRAM_NAME[lastProgram])}</span>
            </p>
          )}
        </>
      )}
      {error !== undefined && (
        <p role="alert" className="text-xs text-ui-danger-text">
          {error}
        </p>
      )}
      {!blocked && <p className="text-xs text-ui-muted">{running ? RUNNING_NOTE : scope}</p>}
    </div>
  );
}

function ProgramTab({
  row,
  selected,
  narrow,
  onSelect,
}: {
  row: ProgramRow;
  selected: boolean;
  narrow: boolean;
  onSelect: () => void;
}) {
  const name = RUNNER_PROGRAM_NAME[row.program];
  const chip = blockCopy(row)?.chip;
  return (
    <ToggleButton
      isSelected={selected}
      onChange={onSelect}
      aria-label={chip === undefined ? name : `${name}, ${chip}`}
      className={cn(
        "flex rounded-ui text-xs text-ui-fg outline-none data-[focus-visible]:ring-2 data-[focus-visible]:ring-ui-focus data-[hovered]:bg-ui-hover data-[selected]:bg-ui-hover data-[selected]:font-medium",
        narrow
          ? "min-h-18 flex-col items-center justify-center gap-1 text-center"
          : "min-h-9 items-center gap-2 px-2 py-1.5 text-left",
      )}
    >
      <ProgramBadge program={row.program} className={cn(chip !== undefined && "opacity-50")} />
      <span className="flex min-w-0 flex-col">
        <span className={cn(chip !== undefined && "text-ui-muted")}>{name}</span>
        {chip !== undefined && <span className="font-normal text-ui-muted">{chip}</span>}
      </span>
    </ToggleButton>
  );
}

/** 추론 강도의 막대 — 맨 왼쪽이 「기본」이다. 끄는 동안은 글만 바뀌고 놓을 때 저장한다 */
function EffortRow({
  value,
  efforts,
  name,
  onChange,
}: {
  value: ProgramChoice;
  efforts: readonly string[];
  name: string;
  onChange: (effort: string | null) => Promise<boolean>;
}) {
  const labelId = useId();
  const steps = [null, ...efforts];
  const at = Math.max(0, steps.indexOf(value.effort));
  const [drag, setDrag] = useState<number>();
  const saves = useRef(0);
  // 저장될 때까지 고른 자리에 둔다 — 놓자마자 옛 자리로 튀지 않게. 그사이 또 고르면 나중 것이 끝날 때까지
  async function save(next: number) {
    const n = ++saves.current;
    setDrag(next);
    await onChange(steps[next] ?? null);
    if (n === saves.current) setDrag(undefined);
  }
  const off = value.effort !== null && !efforts.includes(value.effort);
  const shown = drag === undefined ? value.effort : (steps[drag] ?? null);
  const label = shown === null ? DEFAULT_LABEL : effortLabel(shown);
  return (
    <div className="flex flex-col gap-1 border-t border-ui-border pt-2.5">
      <div className="flex min-h-9 items-center gap-3">
        {efforts.length === 0 && !off ? (
          <p className="text-xs text-ui-muted">{name}: 추론 강도를 선택할 수 없는 모델입니다</p>
        ) : (
          <>
            <span id={labelId} className="w-32 shrink-0 text-xs">
              <span className="text-ui-muted">추론 강도</span> <span className="font-medium">{label}</span>
            </span>
            {efforts.length > 0 ? (
              <Slider
                className="min-w-0 flex-1"
                aria-labelledby={labelId}
                minValue={0}
                maxValue={efforts.length}
                step={1}
                value={drag ?? at}
                onChange={(v: number) => setDrag(v)}
                onChangeEnd={(v: number) => void save(v)}
              />
            ) : (
              <Button size="sm" color="neutral" onClick={() => void onChange(null)}>
                {DEFAULT_LABEL}으로 변경
              </Button>
            )}
          </>
        )}
      </div>
      {off && drag === undefined && <p className="text-xs text-ui-warn-text">{EFFORT_UNSUPPORTED}입니다</p>}
    </div>
  );
}
