import type { Conversation, Message } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useAgents } from "@/api/queries";
import { useSubsessions } from "@/features/conversations/queries";
import { SubsessionStateDot } from "@/features/conversations/SubsessionHeader";
import { IconTooltip } from "@/ui/icon-tooltip";

/**
 * 서브세션이 있는 세션의 id — 세션 화면(ChannelPage)이 그 세션의 `subsessionCount` 를 보고 내려 준다. 사람이 연 앵커 글은 시스템 글이라
 * 위임 요약(`delegation.subsessions`)이 없다 — 이 값이 있을 때만 그 세션의 자식 목록에서 앵커를 찾는다(글마다 묻지 않게). 화면 밖의 기본값은 없음
 */
export const SubsessionParentContext = createContext<string | undefined>(undefined);

/**
 * 이 글이 연 서브세션들(연 순서) — 앵커 글이 아니면 undefined. 에이전트가 연 앵커는 위임 요약의 표지(`delegation.subsessions`)로,
 * 사람이 연 앵커는 세션 화면의 표지(`SubsessionParentContext`)로 자식 목록을 받는다. 목록은 세션 목록의 펼친 줄과 같은 캐시다
 */
function useAnchorRows(message: Message): Conversation[] | undefined {
  const parentWithChildren = useContext(SubsessionParentContext);
  const enabled = message.delegation?.subsessions === true || parentWithChildren === message.conversationId;
  const children = useSubsessions(message.channelId, message.conversationId, { enabled }).data;
  return useMemo(
    () => (enabled ? children?.filter((c) => c.subsession?.originMessageId === message.id) : undefined),
    [enabled, children, message.id],
  );
}

/** 서버가 지은 기본 제목(`@핸들 · 브리프 앞부분`)의 핸들 머리 — 줄 앞에 핸들이 이미 있어 두 번 보이지 않게 뺀다. 링크 이름은 제목 그대로 */
function withoutHandleHead(title: string, handle: string | undefined): string {
  const head = `@${handle} · `;
  return handle !== undefined && title.startsWith(head) && title.length > head.length
    ? title.slice(head.length)
    : title;
}

/**
 * 본 세션의 앵커 글 카드(서브세션 스펙 「화면」) — 대상마다 한 줄: 핸들 · 제목 · 상태(진행 중·확인 필요·닫는 중·닫힘) · 그 서브세션으로
 * 가는 링크. 앵커 글의 본문(서버가 쓴 「서브세션 n개로 맡김」과 대상 목록)은 카드가 대신하고, 아직 못 받았거나 앵커가 아니면 `children`
 * (본문)을 그대로 그린다. 맡은 에이전트는 서브세션 참여자 가운데 연 에이전트(위임자)가 아닌 쪽이다. 모으는 중 상태 줄은 글 아래 따로 선다
 */
export function SubsessionAnchor({ message, children }: { message: Message; children: ReactNode }) {
  const rows = useAnchorRows(message);
  const agents = useAgents().data;
  if (!rows || rows.length === 0) return <>{children}</>;
  const handleOf = new Map((agents ?? []).map((a) => [a.id, a.handle]));
  return (
    <div
      data-slot="subsession-anchor"
      className="my-1 flex flex-col gap-1 rounded-md border px-2.5 py-1.5 text-sm"
    >
      <p className="text-xs font-medium text-muted-foreground">서브세션 {rows.length}개로 맡김</p>
      <ul aria-label={`서브세션 ${rows.length}개`} className="flex flex-col gap-0.5">
        {rows.map((c) => {
          const ids = c.subsession?.agentIds ?? [];
          // 에이전트가 연 서브세션의 참여자에는 위임자(연 에이전트)가 든다 — 맡은 쪽은 그 밖의 에이전트
          const delegator = c.createdBy.type === "agent" ? c.createdBy.id : undefined;
          const assignee = ids.find((id) => id !== delegator) ?? ids[0];
          const handle = assignee === undefined ? undefined : handleOf.get(assignee);
          return (
            <li key={c.id} className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 font-medium">@{handle ?? "?"}</span>
              <span className="min-w-0 flex-1 truncate">{withoutHandleHead(c.title, handle)}</span>
              {c.subsession && <SubsessionStateDot state={c.subsession.state} label />}
              <IconTooltip label={`「${c.title}」 서브세션으로 가기`}>
                <Link
                  to="/c/$channelId/s/$conversationId"
                  params={{ channelId: c.channelId, conversationId: c.id }}
                  aria-label={`「${c.title}」 서브세션으로 가기`}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <ArrowRightIcon aria-hidden className="size-3.5" />
                </Link>
              </IconTooltip>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
