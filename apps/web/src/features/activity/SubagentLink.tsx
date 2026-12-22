import { Link, useRouterState } from "@tanstack/react-router";
import { BotIcon } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { cn } from "@/lib/utils";
import { RowMarker } from "./ToolCallRow";

/**
 * 서브에이전트 패널을 연 자리 — 패널을 닫으면 초점이 여기로 돌아간다. 채널 화면이 하나뿐이라 모듈에 둔다.
 * 주소로 바로 열었으면 없다
 */
let opener: { subagentRunId: string; el: HTMLElement } | null = null;

/** 패널 안에서 중첩 서브에이전트로 옮겨 가면 그 줄은 곧 사라진다 — 처음 연 자리를 그대로 둔다 */
function noteSubagentOpener(subagentRunId: string, el: HTMLElement): void {
  const inside = el.closest('[data-slot="subagent-panel"]') !== null;
  opener = { subagentRunId, el: inside && opener ? opener.el : el };
}
/** 다른 길(주소·뒤로 가기)로 다른 서브에이전트가 열렸으면 앞의 자리를 잊는다 */
export function keepSubagentOpener(subagentRunId: string): void {
  if (opener?.subagentRunId !== subagentRunId) opener = null;
}
/** 닫을 때 한 번 — 읽으면서 잊는다. 그 자리가 화면에서 사라졌으면 없다 */
export function takeSubagentOpener(): HTMLElement | undefined {
  const el = opener?.el;
  opener = null;
  return el?.isConnected ? el : undefined;
}

/**
 * 지금 보고 있는 세션. `useParams` 는 매치가 없는 문맥에서 던진다 — 라우터 상태에서 읽는다(`useOpenProfile` 과 같다).
 */
function useSession(): { channelId?: string; conversationId?: string } {
  const params = (key: "channelId" | "conversationId") => ({
    select: (s: { matches: readonly { params: unknown }[] }) =>
      (s.matches.at(-1)?.params as Record<string, string | undefined> | undefined)?.[key],
  });
  const channelId = useRouterState(params("channelId"));
  const conversationId = useRouterState(params("conversationId"));
  return { ...(channelId && { channelId }), ...(conversationId && { conversationId }) };
}

const LINK =
  "rounded hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/** 지금 보고 있는 세션의 오른쪽 패널에 그 서브에이전트를 연다. 세션 화면 밖이면 글자일 뿐이다 */
export function SubagentLink({
  runId,
  subagentRunId,
  returnTo,
  className,
  label,
  children,
}: {
  runId: string;
  subagentRunId: string;
  /** 닫을 때 초점이 돌아갈 자리 — 없으면 이 링크 */
  returnTo?: RefObject<HTMLElement | null>;
  className?: string;
  label?: string;
  children: ReactNode;
}) {
  const { channelId, conversationId } = useSession();
  if (channelId === undefined || conversationId === undefined)
    return <span className={className}>{children}</span>;
  return (
    <Link
      to="/c/$channelId/s/$conversationId/sa/$runId/$subagentRunId"
      params={{ channelId, conversationId, runId, subagentRunId }}
      aria-label={label}
      className={cn(LINK, className)}
      onClick={(e) => noteSubagentOpener(subagentRunId, returnTo?.current ?? e.currentTarget)}
    >
      {children}
    </Link>
  );
}

/** 활동 탭의 그 실행 카드를 펼쳐 연다 */
export function RunCardLink({
  runId,
  className,
  label,
  children,
}: {
  runId: string;
  className?: string;
  label?: string;
  children: ReactNode;
}) {
  const { channelId, conversationId } = useSession();
  if (channelId === undefined || conversationId === undefined)
    return <span className={className}>{children}</span>;
  return (
    <Link
      to="/c/$channelId/s/$conversationId/activity"
      params={{ channelId, conversationId }}
      search={{ run: runId }}
      aria-label={label}
      className={cn(LINK, className)}
    >
      {children}
    </Link>
  );
}

/** 「서브에이전트 시작됨 · <이름>」 — 답 버블의 활동과 서브에이전트 안의 중첩 시작. 누르면 그 패널이 열린다 */
export function SubagentStartedLine({
  runId,
  subagentRunId,
  name,
}: {
  runId: string | undefined;
  subagentRunId: string;
  name: string | undefined;
}) {
  const text = `서브에이전트 시작됨${name ? ` · ${name}` : ""}`;
  return (
    <p
      data-slot="subagent-started"
      className="flex items-center gap-2 px-3 py-1 text-xs text-muted-foreground"
    >
      <RowMarker>
        <BotIcon aria-hidden className="size-3 shrink-0" />
      </RowMarker>
      {runId === undefined ? (
        <span className="min-w-0 truncate px-1">{text}</span>
      ) : (
        <SubagentLink
          runId={runId}
          subagentRunId={subagentRunId}
          className="min-w-0 truncate px-1 underline underline-offset-2"
        >
          <span title={text}>{text}</span>
        </SubagentLink>
      )}
    </p>
  );
}
