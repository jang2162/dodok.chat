import { Button } from "@develma/ui";
import type { Approval } from "@dodok/shared";
import { type ReactElement, useEffect, useState } from "react";
import { useAuthors } from "@/features/messages/useAuthors";
import { useNowTick } from "@/hooks/useNowTick";
import { remainingLabel, remainingMs } from "./countdown";

/**
 * 작성기 위 알림 줄(대화 화면 다듬기 스펙 4.1) — 카드가 화면 밖이거나 닫아 둔 스레드에 있는 승인이 나를 기다린다. 먼저 만료되는 것 하나와 나머지 수를 보이고,
 * 「보기」가 그 카드로 간다. 시계로 이미 만료된 것은 답할 수 없으므로 세지 않는다
 */
export function ApprovalBar({
  approvals,
  onGo,
  inThread,
}: {
  /** 화면 밖이고 내가 결정할 수 있는 대기 승인 */
  approvals: readonly Approval[];
  onGo: (approvalId: string) => void;
  /** 카드가 닫아 둔 스레드에 있는가 */
  inThread?: (approval: Approval) => boolean;
}): ReactElement | null {
  const now = useNowTick(approvals.length > 0);
  const { author } = useAuthors();
  // 만료 시각을 읽을 수 없으면(NaN) 만료로 치지 않는다(`remainingLabel` 과 같은 규칙)
  const left = approvals
    .filter((a) => !(remainingMs(a.expiresAt, now) <= 0))
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  const [first] = left;
  if (!first) return null;
  const agent = author({ authorType: "agent", authorId: first.agentId });
  const more = left.length > 1 ? ` 외 ${left.length - 1}` : "";
  const remaining = remainingLabel(first.expiresAt, now);
  return (
    <div
      data-slot="approval-bar"
      className="flex items-center gap-2 border-t border-ui-warn-text/40 bg-ui-warn-soft py-1 pr-2 pl-4 text-sm"
    >
      <Announced
        text={`${inThread?.(first) ? "스레드에서 " : ""}${agent.handle ? `@${agent.handle}` : agent.name} 승인 대기${more}`}
      />
      {/* 1초마다 바뀐다 — 라이브 영역 안이면 스크린 리더가 매초 읽는다 */}
      {remaining && <span className="shrink-0 text-xs text-ui-muted tabular-nums">{remaining} 남음</span>}
      <Button
        size="sm"
        color="neutral"
        className="ml-auto max-md:h-11 max-md:min-w-11"
        onClick={() => onGo(first.id)}
      >
        보기
      </Button>
    </div>
  );
}

/** 뜰 때 읽히는 글 — 글과 함께 생긴 라이브 영역은 읽지 않는 스크린 리더가 있어, 빈 영역을 먼저 두고 채운다 */
function Announced({ text }: { text: string }) {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return (
    <p role="status" className="min-w-0 truncate font-medium">
      {ready ? text : ""}
    </p>
  );
}
