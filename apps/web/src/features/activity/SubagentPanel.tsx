import type { BackgroundTask, RunEvent } from "@dodok/shared";
import { useParams } from "@tanstack/react-router";
import { BotIcon } from "lucide-react";
import { type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef } from "react";
import { ApiRequestError } from "@/api/http";
import { useRunEvents } from "@/api/queries";
import { TERMINAL, useRunStore } from "@/features/runs/runStore";
import { Elapsed, KIND_LABEL, RUNNER_DISCONNECTED_TEXT, StopTaskButton } from "./BackgroundTasks";
import { Notice } from "./Notice";
import { RunCardLink } from "./SubagentLink";
import { SubagentRows, useSubagentRows } from "./SubagentRows";
import { SUBAGENT_STATUS_LABEL, subagentLive, subagentsOf, subagentStatus } from "./subagents";
import { useBackgroundTasks, useBackgroundTaskStore } from "./useBackgroundTasks";
import { useOwnedRunEvents } from "./useLiveRunEvents";
import { useLinger } from "./useLinger";
import { useStickToEnd } from "./useStickToEnd";

export const SUBAGENT_NOT_FOUND = "서브에이전트를 찾을 수 없습니다.";
export const LEGACY_RUNNER_NOTE = "이 러너 판은 서브에이전트 활동을 보내지 않습니다";

const NO_EVENTS: readonly RunEvent[] = [];

type Params = { channelId: string; runId: string; subagentRunId: string };

/** 오른쪽 패널의 「서브에이전트」 탭 내용(서브에이전트 보기 스펙 5.1) — 경로 `sa/$runId/$subagentRunId` */
export function SubagentPanel() {
  const params = useParams({ strict: false }) as Params;
  return <SubagentBody key={`${params.runId}/${params.subagentRunId}`} {...params} />;
}

/**
 * 기록은 늘 처음부터 받아(`useRunEvents`) 실시간과 seq 로 합친다 — 런 스토어에는 안의 활동이 처음부터 있지 않다.
 * 띄운 실행이 끝난 뒤에도 백그라운드 서브에이전트의 활동이 이어 온다
 */
function SubagentBody({ channelId, runId, subagentRunId }: Params) {
  const rest = useRunEvents(runId);
  // 이 서브에이전트의 것만 — 함께 도는 다른 서브에이전트의 이벤트에는 참조가 그대로다
  const events = useOwnedRunEvents(runId, rest.data).owned.bySubagent.get(subagentRunId) ?? NO_EVENTS;
  const info = useMemo(
    () => subagentsOf(events).find((s) => s.subagentRunId === subagentRunId),
    [events, subagentRunId],
  );
  const rows = useSubagentRows(events, subagentRunId);
  const { tasks, runnerConnected } = useBackgroundTasks(channelId).byRun(runId);
  const task = tasks.find((t) => t.subagentRunId === subagentRunId);
  const runActive = useRunStore((s) => {
    const run = s.runs[runId];
    return run !== undefined && !TERMINAL.has(run.state.status);
  });
  // 작업 목록이 시작 이벤트보다 먼저 올 수 있다
  const settled = info ? subagentStatus(info, { runActive, tasks }) : task ? "running" : "unknown";
  // 끝날 때는 작업 목록에서 먼저 빠지고 끝 이벤트가 뒤따른다 — 그 사이를 「알 수 없음」으로 그리지 않는다
  const status = useLinger(settled, settled === "unknown");
  const scroll = useStickToEnd(events);
  const heading = useRef<HTMLHeadingElement>(null);

  if (rest.data === undefined) {
    if (rest.isPending) return <Notice>불러오는 중…</Notice>;
    // 없는 실행·볼 수 없는 실행(404)과 틀린 주소(400)를 가르지 않는다
    if (rest.error instanceof ApiRequestError && rest.error.status < 500 && rest.error.status !== 429)
      return <Notice>{SUBAGENT_NOT_FOUND}</Notice>;
    return (
      <Notice onRetry={() => void rest.refetch()} retrying={rest.isFetching}>
        활동 기록을 불러오지 못했습니다.
      </Notice>
    );
  }
  if (!info && !task) return <Notice>{SUBAGENT_NOT_FOUND}</Notice>;

  const name = info?.name ?? task?.subagentType ?? task?.description ?? "";
  const description = info?.description ?? task?.description;
  const truncated = info?.truncated ?? false;
  const startedAt = info?.startedAt ?? task?.startedAt;

  return (
    <div data-slot="subagent-panel" data-status={status} className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-col gap-1 border-b px-4 py-3 text-sm">
        <div className="flex min-h-6 items-center gap-2">
          <BotIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <h3
            ref={heading}
            tabIndex={-1}
            title={name}
            className="min-w-0 flex-1 truncate rounded font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {name}
          </h3>
          {task && status === "running" && runnerConnected && (
            <KeepFocus to={heading}>
              <StopTaskButton
                originRunId={task.originRunId}
                taskId={task.taskId}
                label={`서브에이전트 ${name}`}
                onGone={() => useBackgroundTaskStore.getState().drop(channelId, task.taskId)}
              />
            </KeepFocus>
          )}
        </div>
        <p className="text-xs break-words text-muted-foreground">
          {KIND_LABEL.subagent} ·{" "}
          {status === "running" ? (
            startedAt && <Elapsed startedAt={startedAt} />
          ) : (
            <span className={status === "failed" ? "text-destructive" : undefined}>
              {SUBAGENT_STATUS_LABEL[status]}
              {status === "failed" && info?.message ? ` — ${info.message}` : ""}
            </span>
          )}
          {task && !runnerConnected && ` · ${RUNNER_DISCONNECTED_TEXT}`}
        </p>
        {description !== undefined && description !== name && <p className="break-words">{description}</p>}
        <RunCardLink
          runId={runId}
          className="self-start text-xs text-muted-foreground underline underline-offset-2"
        >
          띄운 실행 보기
        </RunCardLink>
      </header>
      <div ref={scroll.ref} onScroll={scroll.onScroll} className="min-h-0 flex-1 overflow-y-auto py-1">
        {rows.length === 0 && !truncated ? (
          <EmptyActivity legacy={info?.legacy ?? false} running={status === "running"} task={task} />
        ) : (
          <SubagentRows
            rows={rows}
            runId={runId}
            live={subagentLive(status, truncated)}
            truncated={truncated}
            label="서브에이전트 활동"
          />
        )}
      </div>
    </div>
  );
}

/** 안의 단추가 초점을 쥔 채 사라지면 초점을 `to` 로 — body 로 떨어지지 않게 */
function KeepFocus({ to, children }: { to: RefObject<HTMLElement | null>; children: ReactNode }) {
  const root = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    return () => {
      if (el?.contains(document.activeElement)) to.current?.focus({ preventScroll: true });
    };
  }, [to]);
  return (
    <span ref={root} className="contents">
      {children}
    </span>
  );
}

function EmptyActivity({
  legacy,
  running,
  task,
}: {
  legacy: boolean;
  running: boolean;
  task: BackgroundTask | undefined;
}) {
  if (!legacy) return <Notice>{running ? "아직 활동이 없습니다." : "활동 기록이 없습니다."}</Notice>;
  const summary = [task?.summary, task?.lastToolName].filter(Boolean).join(" · ");
  return (
    <>
      {summary !== "" && <p className="px-4 pt-3 text-sm break-words">{summary}</p>}
      <Notice>{LEGACY_RUNNER_NOTE}</Notice>
    </>
  );
}
