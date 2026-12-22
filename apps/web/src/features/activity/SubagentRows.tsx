import type { RunEvent } from "@dodok/shared";
import { MessageSquareTextIcon } from "lucide-react";
import { memo, useMemo } from "react";
import { cn } from "@/lib/utils";
import { ReasoningLine } from "./InlineActivity";
import { SubagentStartedLine } from "./SubagentLink";
import { toSubagentRows } from "./subagents";
import type { ActivityRow, TextRow } from "./timeline";
import { RowMarker, ToolCallRow } from "./ToolCallRow";
import { useReusedRows } from "./useLiveRunEvents";

/** 상한(2,000개)에 닿은 서브에이전트의 맨 끝 줄 */
export const SUBAGENT_TRUNCATED_NOTE = "이후 활동은 생략됨";

/** 그 서브에이전트의 행 — `events` 는 그것의 목록(`OwnedEvents.bySubagent`) */
export function useSubagentRows(events: readonly RunEvent[], subagentRunId: string): readonly ActivityRow[] {
  return useReusedRows(useMemo(() => toSubagentRows(events, subagentRunId), [events, subagentRunId]));
}

/**
 * 서브에이전트 하나의 활동 줄들 — 패널과 활동 탭의 펼친 줄이 함께 쓴다. 활동이 없으면 아무것도 그리지 않는다.
 * `live` 는 결과가 아직 올 수 있는가(`subagentLive`) — 아니면 끝나지 않은 도구·생각을 도는 것으로 그리지 않는다
 */
export function SubagentRows({
  rows,
  runId,
  live,
  truncated,
  label,
  className,
}: {
  rows: readonly ActivityRow[];
  runId: string;
  live: boolean;
  truncated: boolean;
  label: string;
  className?: string;
}) {
  if (rows.length === 0 && !truncated) return null;
  return (
    <>
      <ol aria-label={label} className={cn("flex flex-col text-sm", className)}>
        {rows.map((row) => (
          <li key={row.key}>
            <Row row={row} runId={runId} live={live} />
          </li>
        ))}
      </ol>
      {truncated && (
        <p data-slot="subagent-truncated" className="px-3 py-1.5 text-xs text-muted-foreground">
          {SUBAGENT_TRUNCATED_NOTE}
        </p>
      )}
    </>
  );
}

/** 활동이 2,000개까지 쌓인다 — 이벤트마다 바뀐 줄만 다시 그린다 */
const Row = memo(function Row({ row, runId, live }: { row: ActivityRow; runId: string; live: boolean }) {
  switch (row.kind) {
    case "tool":
      return <ToolCallRow row={row} live={live} />;
    case "reasoning":
      return <ReasoningLine row={row} live={live} />;
    case "text":
      return <TextLine row={row} />;
    case "subagent":
      return <SubagentStartedLine runId={runId} subagentRunId={row.subagentRunId} name={row.name} />;
    case "step":
      return <p className="px-3 py-1 text-xs text-muted-foreground">{row.name}</p>;
    // 승인과 실행 오류에는 소속 칸이 없다 — 본 실행의 타임라인에만 선다
    case "approval":
    case "error":
      return null;
  }
});

/** 서브에이전트가 쓴 글 — 마크다운 해석 없이 그대로(줄바꿈만 살린다) */
function TextLine({ row }: { row: TextRow }) {
  return (
    <div data-slot="subagent-text" className="flex gap-2 px-3 py-1.5">
      <RowMarker>
        <MessageSquareTextIcon role="img" aria-label="글" className="size-3 shrink-0 text-muted-foreground" />
      </RowMarker>
      <p className="min-w-0 flex-1 px-1 pt-0.5 break-words whitespace-pre-wrap">{row.text}</p>
    </div>
  );
}
