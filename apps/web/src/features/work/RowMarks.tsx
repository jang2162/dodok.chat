import { Badge, Spinner } from "@develma/ui";
import { useAgents } from "@/api/queries";
import { MENTIONS_MAX } from "@/features/reads/useUnread";
import { COUNT_BADGE } from "@/ui/countBadge";
import { useWork } from "./store";

/**
 * 사이드바 줄의 오른쪽 끝 — 도는 일 하나와 멘션 수. 둘은 뜻이 달라 겹치면 함께 보이고, 멘션 수가 늘 맨 끝이다. 도는 일은 「답 필요」가
 * 「작업 중」보다 먼저다(사람이 답해야 다시 움직인다). 링크 안에 두므로 뜻은 줄의 이름에 글로 붙는다.
 * 아바타의 접속 점(「작업 중」)은 어디에서든 일하는 중이고, 이 표시는 이 대화에서 일하는 중이다
 */
export function RowMarks({ channelIds, mentions = 0 }: { channelIds: readonly string[]; mentions?: number }) {
  const { agentIds, needsReply } = useWork(channelIds);
  if (agentIds.length === 0 && !needsReply && mentions === 0) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
      {needsReply ? (
        <>
          <Badge color="warn" data-work="reply" aria-hidden>
            답 필요
          </Badge>
          <span className="sr-only"> (답 필요)</span>
        </>
      ) : (
        agentIds.length > 0 && <Working agentIds={agentIds} />
      )}
      {mentions > 0 && (
        <>
          <span data-mention-badge aria-hidden className={COUNT_BADGE}>
            {mentions >= MENTIONS_MAX ? `${MENTIONS_MAX}+` : mentions}
          </span>
          <span className="sr-only">
            {mentions >= MENTIONS_MAX ? ` (멘션 ${MENTIONS_MAX}개 이상)` : ` (멘션 ${mentions}개)`}
          </span>
        </>
      )}
    </span>
  );
}

function Working({ agentIds }: { agentIds: readonly string[] }) {
  const agents = useAgents().data;
  const handles = agentIds.flatMap((id) => {
    const handle = agents?.find((a) => a.id === id)?.handle;
    return handle === undefined ? [] : [`@${handle}`];
  });
  // 목록을 아직 못 받았거나 막 등록한 에이전트면 이름 대신 수
  const who = handles.length === agentIds.length ? handles.join(", ") : `에이전트 ${agentIds.length}개`;
  return (
    <>
      <span
        data-work="working"
        aria-hidden
        title={`${who} 작업 중`}
        // 움직임을 줄인 설정에서는 멈춘 모양 — ui 는 회전 대신 밝기를 바꾸는데, 여러 줄이 함께 깜빡인다
        className="flex items-center gap-1 text-xs text-ui-info-text tabular-nums motion-reduce:[--ui-animate-spinner:none]"
      >
        {agentIds.length > 1 && agentIds.length}
        <Spinner size="xs" decorative />
      </span>
      <span className="sr-only"> ({who} 작업 중)</span>
    </>
  );
}
