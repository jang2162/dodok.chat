import type { MessageDelegation } from "@dodok/shared";
import { useNowTick } from "@/hooks/useNowTick";

const MINUTE_MS = 60_000;

/** 모으는 중의 남은 시간 — 1분 미만(마감이 지났는데 서버가 아직 닫지 않은 때 포함)은 「곧 마감」 */
function remaining(deadline: string, now: number): string {
  const minutes = Math.floor((Date.parse(deadline) - now) / MINUTE_MS);
  return minutes < 1 ? "곧 마감" : `${minutes}분 남음`;
}

function label(delegation: MessageDelegation, handle: string, now: number): string {
  switch (delegation.status) {
    case "gathering":
      // 마감이 없는 위임(채널 정책에 모아 받기 시간이 없다)은 남은 시간을 싣지 않는다
      return delegation.deadline === undefined
        ? `모으는 중 ${delegation.finished}/${delegation.total}`
        : `모으는 중 ${delegation.finished}/${delegation.total} · ${remaining(delegation.deadline, now)}`;
    case "summarizing":
      return `${delegation.timedOut ? "시간 초과" : "모두 끝남"} · @${handle} 정리 중`;
    case "done":
      return "정리 완료";
    case "failed":
      return "정리 실패";
    case "stopped":
      return "중지됨 — 정리하지 않음";
    case "no_delegator":
      return "정리할 에이전트가 없어 끝남";
    case "wake_blocked":
      return "한도에 막혀 정리하지 못함";
  }
}

/**
 * 위임 글 아래 위임 상태 줄(위임 모아 받기 스펙 「진행 상태」). 상태는 서버가 정본이고 바뀌면 message.updated 로 온다 — 여기서는 모으는
 * 중의 남은 분만 앱 시계(`useNowTick`)로 다시 그린다
 */
export function DelegationStatus({
  delegation,
  delegatorHandle,
}: {
  delegation: MessageDelegation;
  delegatorHandle: string;
}) {
  const now = useNowTick(delegation.status === "gathering");
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {label(delegation, delegatorHandle, now)}
    </p>
  );
}
