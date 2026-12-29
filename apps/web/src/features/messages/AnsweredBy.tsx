import { type Message, RUNNER_PROGRAM_NAME } from "@dodok/shared";
import { ProgramBadge } from "@/features/runners/ProgramBadge";
import { cn } from "@/lib/utils";

/** 화면을 읽어 주는 글 — 이름을 따로 짓는 버튼 안에서 쓴다 */
export const answeredByText = (by: NonNullable<Message["answeredBy"]>) =>
  by.model === undefined ? RUNNER_PROGRAM_NAME[by.program] : `${RUNNER_PROGRAM_NAME[by.program]} ${by.model}`;

/** 이 답을 쓴 프로그램과 모델(실행 프로그램 스펙 7장) — 모델을 모르면 배지만, 러너의 답이 아니면 아무것도 그리지 않는다 */
export function AnsweredBy({
  by,
  className,
  compact = false,
}: {
  by: Message["answeredBy"];
  className?: string;
  /** 좁은 화면에서는 배지만 — 답 묶음의 한 줄처럼 자리가 없는 곳 */
  compact?: boolean;
}) {
  if (!by) return null;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1 text-xs text-ui-muted", className)}>
      <ProgramBadge program={by.program} />
      {by.model !== undefined && (
        <span className={cn("truncate", compact && "max-sm:hidden")} title={by.model}>
          {by.model}
        </span>
      )}
    </span>
  );
}
