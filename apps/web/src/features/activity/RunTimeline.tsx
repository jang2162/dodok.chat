import { type BackgroundTask, type RunEvent, subagentRunIdOf } from "@dodok/shared";
import { BotIcon, ChevronRightIcon, LayersIcon, ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import { type ComponentProps, memo, useId, useMemo, useState } from "react";
import { useRunEvents } from "@/api/queries";
import { cn } from "@/lib/utils";
import { ReasoningLine } from "./InlineActivity";
import { Notice } from "./Notice";
import { SubagentLink } from "./SubagentLink";
import { SubagentRows, useSubagentRows } from "./SubagentRows";
import {
  type JoinedRow,
  joinSubagentTools,
  SUBAGENT_STATUS_LABEL,
  subagentLive,
  subagentsOf,
  type SubagentStatus,
  subagentStatus,
} from "./subagents";
import {
  type ApprovalLookup,
  type ApprovalRow,
  type ErrorRow,
  type StepRow,
  type SubagentRow,
  type ToolRow,
  approvalOutcomeLabel,
  toActivityRows,
  toolNameByCallId,
} from "./timeline";
import { RowMarker, ToolCallRow } from "./ToolCallRow";
import { useOwnedRunEvents, useReusedRows } from "./useLiveRunEvents";
import { useLinger } from "./useLinger";
import { useStickToEnd } from "./useStickToEnd";

const NO_TASKS: readonly BackgroundTask[] = [];
const NO_EVENTS: readonly RunEvent[] = [];

/** 펼친 런 카드 안 타임라인의 승인 줄 — 답하는 카드는 패널 맨 위에 있다(재설계 스펙 「정한 것」) */
export const APPROVAL_PENDING_HINT = "승인 대기 — 위 카드에서 답하세요";

/**
 * 펼친 런 카드의 타임라인(설계 5.2·재설계 스펙 목표 7). REST 바탕(`GET /runs/:id/events`)에 실시간 `run.event` 를 합쳐 그린다 —
 * 펼친 카드에만 서므로 접힌 카드는 이벤트를 부르지 않는다. 줄 앞 상태 원을 세로 선이 잇는다(생각 · 도구 · 승인).
 * 높이를 묶고 제 안에서 스크롤한다 — 진행 중이면 끝에 붙어 따라가고, 스스로 위로 올린 사람은 끌어내리지 않는다
 */
export function RunTimeline({
  runId,
  running,
  approval,
  tasks = NO_TASKS,
}: {
  runId: string;
  /** 아직 끝나지 않은 런인가 — 빈 기록의 문구와 결과 없는 도구 줄의 상태를 가른다 */
  running: boolean;
  /** 승인 레코드 조회(Ruling 2). 태스크 8 의 승인 스토어가 이 자리에 붙는다 */
  approval?: ApprovalLookup;
  /** 이 런이 띄운 백그라운드 작업 — 끝난 런의 서브에이전트가 아직 도는지 가른다 */
  tasks?: readonly BackgroundTask[];
}) {
  const rest = useRunEvents(runId);
  const { events, owned } = useOwnedRunEvents(runId, rest.data);
  const { main } = owned;
  const rows = useMemo(() => toActivityRows(main, approval ? { approval } : {}), [main, approval]);
  const joined = useReusedRows(useMemo(() => joinSubagentTools(rows), [rows]));
  const toolNames = useMemo(() => toolNameByCallId(rows), [rows]);
  const approvedTools = useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) if (row.kind === "approval" && row.toolCallId) ids.add(row.toolCallId);
    return ids;
  }, [rows]);

  // 펼친 서브에이전트 안에 쌓이는 줄도 따라간다
  const scroll = useStickToEnd(events);

  // 다시 받기만 실패했으면 이미 받은 것을 그대로 보인다
  if (rest.isError && rest.data === undefined) {
    return (
      <Notice onRetry={() => void rest.refetch()} retrying={rest.isFetching}>
        활동 기록을 불러오지 못했습니다.
      </Notice>
    );
  }
  if (rest.isPending) return <Notice>불러오는 중…</Notice>;

  return (
    <div
      ref={scroll.ref}
      data-slot="run-timeline"
      onScroll={scroll.onScroll}
      /* 카드 목록 전체가 한 스크롤이라 눌리지 않는다(D10) — 긴 런이 목록을 통째로 차지하지 않게 높이만 묶는다 */
      className="max-h-96 overflow-y-auto"
    >
      {rows.length === 0 ? (
        <Notice>{running ? "아직 도구를 쓰지 않았습니다." : "도구 기록이 없습니다."}</Notice>
      ) : (
        <ol
          aria-label="활동 기록"
          // 세로 선 — 상태 원(px-3 + 원 반지름 10px)의 가운데를 지난다. 원이 바탕을 칠해 선은 원 뒤로 지나간다
          className="relative py-1 text-sm before:absolute before:inset-y-3 before:left-[22px] before:w-px before:bg-border"
        >
          {joined.map((row) => (
            <li key={row.key}>
              {row.kind === "subagent" ? (
                <SubagentLine
                  row={row}
                  events={owned.bySubagent.get(row.subagentRunId) ?? NO_EVENTS}
                  runId={runId}
                  running={running}
                  status={subagentStatus(row, { runActive: running, tasks })}
                  approved={"tool" in row && approvedTools.has(row.tool.toolCallId)}
                />
              ) : (
                <Row
                  row={row}
                  running={running}
                  approved={row.kind === "tool" && approvedTools.has(row.toolCallId)}
                  toolName={
                    row.kind === "approval" && row.toolCallId !== undefined
                      ? toolNames.get(row.toolCallId)
                      : undefined
                  }
                />
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** 이벤트마다 바뀐 줄만 다시 그린다 */
const Row = memo(function Row({
  row,
  running,
  approved,
  toolName,
}: {
  row: Exclude<JoinedRow, SubagentRow>;
  running: boolean;
  /** 도구 줄 — 승인을 요구한 도구인가 */
  approved: boolean;
  /** 승인 줄 — 그 승인이 가리키는 도구 */
  toolName: string | undefined;
}) {
  switch (row.kind) {
    case "tool":
      return <ToolCallRow row={row} live={running} approved={approved} />;
    case "step":
      return <StepLine row={row} />;
    case "approval":
      return <ApprovalLine row={row} tool={toolName} />;
    case "error":
      return <ErrorLine row={row} />;
    case "reasoning":
      return <ReasoningLine row={row} live={running} />;
    // 본 실행의 글은 대화가 보여 준다 — 서브에이전트의 글만 행이 된다
    case "text":
      return null;
  }
});

function StepLine({ row }: { row: StepRow }) {
  return (
    <p className="flex items-center gap-2 px-3 py-1.5 text-muted-foreground">
      <RowMarker>
        <LayersIcon className="size-3 shrink-0" aria-hidden />
      </RowMarker>
      <span className="min-w-0 flex-1 truncate px-1">{row.name}</span>
      {row.state === "started" && <span className="shrink-0 text-xs">진행 중</span>}
    </p>
  );
}

/**
 * 서브에이전트 한 줄 — 그것을 띄운 도구 줄이 있으면 합쳐져 있다(`row.tool`). 누르면 아래에 그 안의 활동이 들여 쌓이고, 도구의
 * 인자·결과도 거기서 편다. 펼칠 것이 없으면(안의 활동을 보내지 않던 옛 기록) 단추가 아니다
 */
const SubagentLine = memo(function SubagentLine({
  row,
  events,
  runId,
  running,
  status: settled,
  approved,
}: {
  row: SubagentRow & { tool?: ToolRow };
  /** 그 서브에이전트의 것(`OwnedEvents.bySubagent`) */
  events: readonly RunEvent[];
  runId: string;
  running: boolean;
  status: SubagentStatus;
  /** 띄운 도구가 승인을 요구했는가 */
  approved: boolean;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  // 작업 목록에서 빠지고 끝 이벤트가 오기까지 잠깐 비는 사이(패널과 같다)
  const status = useLinger(settled, settled === "unknown");
  const { subagentRunId, tool } = row;
  const { truncated, hasActivity } = useMemo(
    () => ({
      truncated: subagentsOf(events).find((s) => s.subagentRunId === subagentRunId)?.truncated ?? false,
      hasActivity: events.some((e) => subagentRunIdOf(e) === subagentRunId),
    }),
    [events, subagentRunId],
  );
  const name = `서브에이전트${row.name ? ` · ${row.name}` : ""}`;
  const line = (
    <>
      <span className="max-w-full shrink-0 truncate font-medium">{name}</span>
      {row.description !== undefined && row.description !== row.name && (
        <span title={row.description} className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {row.description}
        </span>
      )}
    </>
  );
  return (
    <div data-slot="subagent-row" data-status={status} className="flex flex-col gap-1 px-3 py-1.5">
      <div className="flex items-center gap-2">
        <RowMarker>
          <BotIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </RowMarker>
        {tool || hasActivity ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            aria-label={`${name} 자세히`}
            onClick={() => setOpen((v) => !v)}
            className={cn(
              "flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-accent",
              "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            )}
          >
            {line}
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
          </button>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-2 px-1 py-0.5">{line}</span>
        )}
        <span className="shrink-0 text-xs text-muted-foreground">{SUBAGENT_STATUS_LABEL[status]}</span>
      </div>
      {status === "failed" && row.message && (
        <p className="ml-7 px-1 text-xs break-words text-destructive">{row.message}</p>
      )}
      {open && (
        <div id={bodyId} className="ml-7 flex flex-col border-l border-dashed">
          <SubagentLink
            runId={runId}
            subagentRunId={subagentRunId}
            className="self-start px-4 py-1 text-xs text-muted-foreground underline underline-offset-2"
          >
            패널로 열기
          </SubagentLink>
          {tool && <ToolCallRow row={tool} live={running} approved={approved} />}
          <NestedRows
            events={events}
            runId={runId}
            subagentRunId={subagentRunId}
            live={subagentLive(status, truncated)}
            truncated={truncated}
            label={`${name} 활동`}
          />
        </div>
      )}
    </div>
  );
});

/** 펼친 동안에만 접는다 */
function NestedRows({
  events,
  subagentRunId,
  ...rest
}: { events: readonly RunEvent[]; subagentRunId: string } & Omit<
  ComponentProps<typeof SubagentRows>,
  "rows"
>) {
  return <SubagentRows rows={useSubagentRows(events, subagentRunId)} {...rest} />;
}

/**
 * 승인 행. 답하는 카드(버튼·카운트다운)는 패널 맨 위 `data-slot="approval-card"` 자리에 있다 — 여기는 기록 한 줄이고,
 * 아직 답하지 않았으면 그 카드를 가리킨다. 툴 이름은 승인 레코드의 `toolCallId` 로 잇는다(Ruling 2)
 */
function ApprovalLine({ row, tool }: { row: ApprovalRow; tool: string | undefined }) {
  const outcome = approvalOutcomeLabel(row);
  return (
    <p
      data-slot="approval-row"
      data-approval-id={row.approvalId}
      className="flex items-start gap-2 px-3 py-1.5"
    >
      <RowMarker className={outcome === undefined ? "border-warning" : undefined}>
        <ShieldCheckIcon
          className={cn("size-3 shrink-0", outcome === undefined ? "text-warning" : "text-muted-foreground")}
          aria-hidden
        />
      </RowMarker>
      <span className="min-w-0 flex-1 px-1 pt-0.5">
        <span className="font-medium">{row.title}</span>
        {tool && <span className="block text-xs text-muted-foreground">{tool}</span>}
        {outcome === undefined && (
          <span className="block text-xs text-foreground">{APPROVAL_PENDING_HINT}</span>
        )}
      </span>
      {outcome !== undefined && (
        <span className="shrink-0 pt-0.5 text-xs text-muted-foreground">{outcome}</span>
      )}
    </p>
  );
}

function ErrorLine({ row }: { row: ErrorRow }) {
  return (
    <p className="flex items-start gap-2 px-3 py-1.5 text-destructive">
      <RowMarker className="border-destructive/50">
        <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
      </RowMarker>
      <span className="min-w-0 flex-1 px-1 pt-0.5 break-words">{row.message}</span>
    </p>
  );
}
