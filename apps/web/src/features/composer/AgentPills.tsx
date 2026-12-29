import { Drawer, Popover, PopoverContent, PopoverTrigger, SearchInput } from "@develma/ui";
import type { Agent, ConversationAgentSettings } from "@dodok/shared";
import {
  type CSSProperties,
  Fragment,
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import { agentColorVar } from "@/theme/agentColor";
import { ChevronDownIcon, SettingsIcon } from "lucide-react";
import { Button as AriaButton } from "react-aria-components";
import { useAfterClose } from "@/ui/useAfterClose";
import { modelLabelOf } from "@/features/programs/models";
import type { SettingsRequest } from "./insertMention";
import { CONTEXT_WARN_PERCENT, GaugeRing } from "./ContextGauge";

/** 이 수 이상이면 설정 패널 위에 검색 칸(핸들·이름) */
export const SEARCH_FROM = 5;
/** 초안이 부르는 에이전트의 알약 접근 이름 꼬리(T6) */
export const MENTIONED_TAIL = ", 이 메시지에서 멘션";
export const HINT_SAVED = "변경하면 이 세션에 바로 저장됩니다.";
export const HINT_NEW = "첫 메시지를 보낼 때 저장됩니다.";

export type PillItem = { agent: Agent; row: ConversationAgentSettings; invited: boolean };

/**
 * 설정 패널(팝오버)의 열 — 핸들·모델·권한·컨텍스트(채널 UI·권한 모드 스펙 2장). 줄들이 한 grid 의 칸이라 칩 하나가 길면 그 열이
 * 넓어지고, 패널이 최대폭에 닿으면 앞 셋이 줄어 칸 안에서 줄임표 — 게이지 열은 줄지 않는다. `renderLine` 은 칸 넷을 내는 `contents`
 * 줄이어야 한다(AgentSettingsBar SettingsLine)
 */
export const PANEL_COLUMNS = "repeat(3, minmax(0, auto)) auto";
/**
 * 시트(좁은 화면)의 열 — 줄지 않는다. 390px 에서 칩 둘이 한 줄에 다 들어가지 않아 줄이면 「모델 기…」처럼 값이 안 보인다(2026-11-24 화면
 * 확인) — 그래서 표만 가로로 스크롤하고 페이지·시트는 넘치지 않는다
 */
export const SHEET_COLUMNS = "repeat(4, auto)";
/** 시트(좁은 화면)의 줄 높이 — 손가락 44px 이상(T5) */
const SHEET_ROWS = "minmax(2.75rem, auto)";

const percentText = (percent: number | null) => (percent === null ? "—" : `${percent}%`);

/** 컨텍스트가 주의 구간(70%) 이상인가 — 도구 줄에 알약으로 남는 까닭 하나(다른 하나는 초안의 멘션) */
export const contextWarn = (row: ConversationAgentSettings): boolean =>
  row.contextPercent !== null && row.contextPercent >= CONTEXT_WARN_PERCENT;

/** 설정 패널의 제목 — 단추 「⚙ 에이전트 N」이 여는 전원 목록 */
export const panelTitle = (count: number) => `에이전트 설정 · 이 세션 ${count}명`;
/** 「⚙ 에이전트 N」 단추의 접근 이름 */
export const settingsLabel = (count: number) => `에이전트 ${count} 설정`;

/** 좁은 화면에서 1명일 때 그 단추의 접근 이름 — 보이는 글은 「@핸들」 */
export const oneSettingsLabel = (handle: string) => `@${handle} 설정`;

/** 알약·설정 단추의 겉 — 멘션이면 강조 테두리(T6) */
const PILL =
  "inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full border border-ui-control bg-ui-bg px-2 text-xs text-ui-fg outline-none hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus";
const HIGHLIGHT = "border-ui-accent ring-1 ring-ui-accent";

const matches = (item: PillItem, q: string) =>
  q === "" || [item.agent.handle, item.agent.name].some((s) => s.toLowerCase().includes(q));

/**
 * 러너 에이전트 2명 이상의 에이전트 칸(작성기 도구 줄 스펙 T3·T4·T6, UI 시안 01) — 맨 앞에 「⚙ 에이전트 N」 단추를 고정하고, 누르면
 * 설정 패널(넓은 화면 팝오버)을 전원 목록으로 연다(에이전트마다 한 줄 `renderLine` — 저장·잠금·오류는 그 줄이 한다). 5명 이상이면 패널 위에
 * 검색 칸. 도구 줄 알약은 주의가 필요한 것만 — 컨텍스트 70% 이상(`contextWarn`)과 초안이 멘션한 에이전트. 알약을 누르면 그 줄, 단추면
 * 첫 줄의 첫 칩으로 초점이 가고, 닫으면 연 버튼으로 돌아온다. 좁은 화면·스레드 작성기(`compact`)는 알약 없이 같은 단추 하나(가장 높은 %
 * 를 곁들여 — T5), 좁은 화면(`sheet`)이면 패널 대신 아래 시트이고 1명이면 「에이전트 1」 대신 그 핸들(대화 화면 다듬기 스펙 4.3). 순서는 부르는 쪽이 정한다(`items` 그대로 — 멘션으로 바꾸지 않는다).
 * `subscribe` 를 주면 바깥(참여자 목록의 ⚙)이 그 에이전트 줄에 초점을 두고 패널을 열 수 있다
 */
export function AgentPills({
  items,
  mentioned,
  compact,
  sheet = false,
  folded = false,
  isNew,
  renderLine,
  subscribe,
}: {
  items: readonly PillItem[];
  mentioned: ReadonlySet<string>;
  /** 좁은 화면·스레드 작성기 — 알약 없이 설정 단추 하나(T5) */
  compact: boolean;
  /** 좁은 화면 — 패널 대신 아래 시트(T5) */
  sheet?: boolean;
  /** 한 줄로 접힌 작성기 — 입력에 폭을 내주려 단추를 줄인다(핸들은 더 일찍 자르고 화살표는 뺀다) */
  folded?: boolean;
  isNew: boolean;
  renderLine: (item: PillItem) => ReactNode;
  subscribe?: (open: (agentId: string, request?: SettingsRequest) => void) => () => void;
}) {
  /** 어느 단추에서 열었나(`SUMMARY` 나 에이전트 id)와 초점을 줄 줄 */
  const [opener, setOpener] = useState<{ at: string; line: string; menu?: boolean } | null>(null);
  const [query, setQuery] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const open = opener !== null;

  const anyMentioned = items.some((i) => mentioned.has(i.agent.id));
  const percents = items.flatMap((i) => (i.row.contextPercent === null ? [] : [i.row.contextPercent]));
  const top = percents.length === 0 ? null : Math.max(...percents);
  const attention = compact ? [] : items.filter((i) => contextWarn(i.row) || mentioned.has(i.agent.id));

  const openAt = (at: string, line = at, menu = false) => {
    setQuery("");
    setOpener({ at, line, menu });
  };
  // 바깥(참여자 목록)에서 열면 설정 단추에 붙고, 닫으면 그 단추로 간다 — 연 자리는 이미 사라졌다
  const settingsButton = useRef<HTMLButtonElement>(null);
  const later = useAfterClose(open);
  useEffect(
    () =>
      subscribe?.((agentId, request) => {
        openAt(SUMMARY, agentId, request?.menu);
        later(() => settingsButton.current?.focus());
      }),
    [subscribe, later],
  );
  const close = () => {
    setOpener(null);
    setQuery("");
  };
  /** 누른 알약의 줄 — 설정 단추면 첫 줄. 그 줄의 첫 버튼(모델 칩)에 초점 */
  const focusLine = () => {
    const target = items.find((i) => i.agent.id === opener?.line) ?? items[0];
    if (!target) return;
    const line = panel.current?.querySelector<HTMLElement>(
      `[data-testid="agent-settings-${CSS.escape(target.agent.handle)}"]`,
    );
    const model = line?.querySelector<HTMLElement>("button");
    (model ?? line)?.focus();
    // `/model` — 모델을 고르는 창까지 연다
    if (opener?.menu) model?.click();
  };

  const only = sheet && items.length === 1 ? items[0]!.agent : undefined;
  const tail = compact && anyMentioned ? MENTIONED_TAIL : "";
  const settingsFace = (
    <>
      <SettingsIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
      <span className={cn("font-medium whitespace-nowrap", only && "truncate", folded && "max-w-20")}>
        {only ? `@${only.handle}` : `에이전트 ${items.length}`}
      </span>
      {compact && (
        <>
          <GaugeRing percent={top} className="size-3.5" />
          <span className="tabular-nums">{percentText(top)}</span>
        </>
      )}
      {!folded && <ChevronDownIcon className="size-3 shrink-0 opacity-60" aria-hidden />}
    </>
  );
  const highlight = compact && anyMentioned && HIGHLIGHT;
  const settings = (
    <AriaButton
      ref={settingsButton}
      // 좁은 화면은 누르는 자리만 44px — 보이는 알약은 안쪽 span 이 그린다
      className={
        sheet ? "group flex h-11 max-w-full min-w-11 items-center outline-none" : cn(PILL, highlight)
      }
      data-testid="agent-pill-summary"
      aria-label={`${only ? oneSettingsLabel(only.handle) : settingsLabel(items.length)}${tail}`}
    >
      {sheet ? (
        <span
          className={cn(
            PILL,
            "group-hover:bg-ui-hover group-focus-visible:ring-2 group-focus-visible:ring-ui-focus",
            highlight,
          )}
        >
          {settingsFace}
        </span>
      ) : (
        settingsFace
      )}
    </AriaButton>
  );
  const pills = attention.map((item): [string, ReactElement] => {
    const { agent, row } = item;
    const called = mentioned.has(agent.id);
    const model = modelLabelOf(row, row.models);
    return [
      agent.id,
      <AriaButton
        key={agent.id}
        className={cn(PILL, called && HIGHLIGHT)}
        data-testid={`agent-pill-${agent.handle}`}
        aria-label={`@${agent.handle} 설정, 모델 ${model}, 컨텍스트 ${percentText(row.contextPercent)}${called ? MENTIONED_TAIL : ""}`}
      >
        <span
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: agentColorVar(agent.handle) }}
          aria-hidden
        />
        <span className="max-w-32 truncate font-medium">@{agent.handle}</span>
        <span className="max-w-24 truncate text-ui-muted">{model}</span>
        <GaugeRing percent={row.contextPercent} className="size-3.5" />
        <span className="tabular-nums">{percentText(row.contextPercent)}</span>
      </AriaButton>,
    ];
  });
  const q = query.trim().toLowerCase();
  const shown = items.filter((i) => matches(i, q));
  const lines = shown.map((item) => <Fragment key={item.agent.id}>{renderLine(item)}</Fragment>);
  const search = items.length >= SEARCH_FROM && (
    <SearchInput
      className="w-full"
      aria-label="에이전트 검색"
      onClear={() => setQuery("")}
      placeholder="이름, 핸들 검색"
      value={query}
      onChange={(e) => setQuery(e.currentTarget.value)}
    />
  );
  const empty = shown.length === 0 && <p className="text-ui-muted">검색 결과가 없습니다</p>;
  const hint = isNew ? HINT_NEW : HINT_SAVED;
  const title = panelTitle(items.length);
  const grid = (columns: string, className: string, style?: CSSProperties) => (
    <div
      className={cn("grid items-center gap-x-1.5 text-ui-muted", className)}
      style={{ gridTemplateColumns: columns, ...style }}
      data-testid="agent-panel-grid"
    >
      {lines}
    </div>
  );

  // 좁은 화면 — 아래에서 올라오는 시트, 줄 높이 44px 이상(T5)
  if (sheet)
    return (
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        <Drawer
          placement="bottom"
          className="h-auto max-h-[85dvh]"
          isDismissable
          isOpen={open}
          onOpenChange={(next) => (next ? openAt(SUMMARY) : close())}
          trigger={settings}
          title={title}
        >
          <div ref={panel} className="flex flex-col gap-3 pb-[env(safe-area-inset-bottom)] text-xs">
            <p className="text-ui-muted">{hint}</p>
            {search}
            {empty}
            <div className="overflow-x-auto" data-testid="agent-panel-scroll">
              {grid(SHEET_COLUMNS, "w-max min-w-full", { gridAutoRows: SHEET_ROWS })}
            </div>
            <OnMount run={focusLine} />
          </div>
        </Drawer>
      </div>
    );

  // 알약마다 제 자리에서 같은 패널을 연다 — 닫으면 연 단추로 돌아간다
  const withPanel = (at: string, trigger: ReactElement) => (
    <Popover key={at} isOpen={opener?.at === at} onOpenChange={(next) => (next ? openAt(at) : close())}>
      <PopoverTrigger>{trigger}</PopoverTrigger>
      <PopoverContent
        placement="top start"
        aria-label={title}
        className="max-w-[min(40rem,calc(100vw-2rem))]"
      >
        <div ref={panel} className="flex max-h-[min(30rem,66dvh)] flex-col gap-2 overflow-y-auto text-xs">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-medium text-ui-fg">{title}</h2>
            <p className="text-ui-muted">{hint}</p>
          </div>
          {search}
          {empty}
          {grid(PANEL_COLUMNS, "gap-y-1.5")}
          <OnMount run={focusLine} />
        </div>
      </PopoverContent>
    </Popover>
  );
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
      {withPanel(SUMMARY, settings)}
      {pills.map(([id, pill]) => withPanel(id, pill))}
    </div>
  );
}

/** 상자가 열린 뒤 한 번 */
function OnMount({ run }: { run: () => void }) {
  const first = useRef(run);
  useEffect(() => first.current(), []);
  return null;
}

const SUMMARY = "+summary";
