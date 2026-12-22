import type { BackgroundTask, RunEvent } from "@dodok/shared";
import { ChevronUpIcon, LoaderIcon } from "lucide-react";
import { type RefObject, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { selectChannelRuns, TERMINAL, useRunStore } from "@/features/runs/runStore";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { cn } from "@/lib/utils";
import { KIND_LABEL, RUNNER_DISCONNECTED_TEXT, taskLabels, TaskRow } from "./BackgroundTasks";
import { RunCardLink, SubagentLink } from "./SubagentLink";
import { type ActiveWork, activeWork, countWork } from "./subagents";
import { useBackgroundTaskStore } from "./useBackgroundTasks";
import { useLinger } from "./useLinger";

const NO_EVENTS: readonly RunEvent[] = [];
const NO_TASKS: readonly BackgroundTask[] = [];

/** 「서브에이전트 2 · 셸 1」 — 0 인 칸은 뺀다 */
function pillText(items: readonly ActiveWork[]): string {
  const counts = countWork(items);
  return (["subagent", "shell", "other"] as const)
    .filter((kind) => counts[kind] > 0)
    .map((kind) => `${KIND_LABEL[kind]} ${counts[kind]}`)
    .join(" · ");
}

/**
 * 작성기 위 알약(서브에이전트 보기 스펙 5.1) — 그 대화(스레드 포함)에서 지금 도는 서브에이전트와 백그라운드 작업(`activeWork`). 하나도 없으면
 * 그리지 않는다 — 다만 하나가 끝나고 다음이 시작하는 사이에 사라졌다 접힌 채로 다시 서지 않게 잠깐 남긴다(`useLinger`). 목록과 함께 작성기 위 흐름에 서므로 「새 메시지」 단추를 가리지 않고, 위로 올려 읽던 메시지 목록은 아래만 줄어든다.
 * 수가 바뀔 때마다 읽히지 않게 라이브 영역이 아니다
 */
export function SubagentPill(props: { channelId: string; conversationId: string }) {
  // 대화를 옮기면 앞 대화의 것을 남기지 않고, 접힌 채로 시작한다
  return <ConversationPill key={props.conversationId} {...props} />;
}

function ConversationPill({ channelId, conversationId }: { channelId: string; conversationId: string }) {
  const running = useRunStore(
    useShallow((s) =>
      selectChannelRuns(channelId)(s)
        .filter((v) => v.state.conversationId === conversationId && !TERMINAL.has(v.state.status))
        .map((v) => s.activity[v.state.id]?.events ?? NO_EVENTS),
    ),
  );
  const background = useBackgroundTaskStore((s) => s.byChannel[channelId]?.[conversationId]);
  const active = useMemo(() => activeWork(running, background?.tasks ?? NO_TASKS), [running, background]);
  const items = useLinger(active, active.length === 0);
  if (items.length === 0) return null;
  return <Pill channelId={channelId} items={items} runnerConnected={background?.runnerConnected ?? true} />;
}

function Pill({
  channelId,
  items,
  runnerConnected,
}: {
  channelId: string;
  items: readonly ActiveWork[];
  runnerConnected: boolean;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const narrow = useIsNarrow();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const labels = taskLabels(items.map((i) => i.task));

  // 마지막 일이 끝나 알약이 사라질 때 초점이 여기 있었으면 메시지 목록으로(body 로 떨어지지 않게 — 버블의 「중지」와 같다)
  useLayoutEffect(() => {
    const el = root.current;
    return () => {
      if (!el?.contains(document.activeElement)) return;
      const list = el.closest("section")?.querySelector("[data-scroller]");
      if (list instanceof HTMLElement) list.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div
      ref={root}
      data-slot="subagent-pill"
      className="flex flex-col items-center gap-1 px-4 pt-1"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
    >
      {open && (
        <ul
          id={listId}
          aria-label="지금 도는 일"
          className="flex max-h-40 w-full flex-col gap-0.5 overflow-y-auto rounded-md border bg-background p-2 text-xs"
        >
          {!runnerConnected && <li className="text-muted-foreground">{RUNNER_DISCONNECTED_TEXT}</li>}
          {items.map((item, i) => (
            <WorkRow
              key={item.key}
              channelId={channelId}
              item={item}
              label={labels[i] ?? ""}
              runnerConnected={runnerConnected}
              pill={button}
            />
          ))}
        </ul>
      )}
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "inline-flex max-w-full items-center gap-1.5 rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground",
          "hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          !runnerConnected && "opacity-60",
          narrow && "min-h-11",
        )}
      >
        <LoaderIcon
          aria-hidden
          className={cn("size-3 shrink-0", runnerConnected && "animate-spin motion-reduce:animate-none")}
        />
        <span className="truncate tabular-nums">{pillText(items)}</span>
        <ChevronUpIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </button>
    </div>
  );
}

/** 서브에이전트 줄은 그 패널을, 그 밖(과 어느 서브에이전트인지 모르는 작업)은 활동 탭의 그 실행 카드를 연다 */
function WorkRow({
  channelId,
  item,
  label,
  runnerConnected,
  pill,
}: {
  channelId: string;
  item: ActiveWork;
  label: string;
  runnerConnected: boolean;
  pill: RefObject<HTMLButtonElement | null>;
}) {
  const { task, runId, subagentRunId, background } = item;
  // 줄이 끝나 사라질 때 초점이 그 안에 있었으면 알약으로
  const row = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const el = row.current;
    return () => {
      if (el?.contains(document.activeElement)) pill.current?.focus();
    };
  }, [pill]);
  const className = cn("flex min-w-0 flex-1 items-center gap-2", useIsNarrow() ? "min-h-11" : "min-h-6");
  return (
    <TaskRow
      ref={row}
      channelId={channelId}
      originRunId={runId}
      task={task}
      label={label}
      runnerConnected={runnerConnected}
      stoppable={background}
      className={background && !runnerConnected ? "opacity-60" : undefined}
      open={(line) =>
        subagentRunId === undefined ? (
          <RunCardLink runId={runId} label={`${label} — 활동 탭에서 보기`} className={className}>
            {line}
          </RunCardLink>
        ) : (
          <SubagentLink
            runId={runId}
            subagentRunId={subagentRunId}
            returnTo={pill}
            label={`${label} — 활동 보기`}
            className={className}
          >
            {line}
          </SubagentLink>
        )
      }
    />
  );
}
