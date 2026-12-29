import { Popover, PopoverContent, PopoverTrigger } from "@develma/ui";
import { type Message, RUNNER_PROGRAM_NAME } from "@dodok/shared";
import { Button } from "react-aria-components";
import { ProgramBadge } from "@/features/runners/ProgramBadge";
import { cn } from "@/lib/utils";

type By = NonNullable<Message["answeredBy"]>;

/** 화면을 읽어 주는 글 — 이름을 따로 짓는 버튼 안에서 쓴다 */
export const answeredByText = (by: By) =>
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

/** 좁으면 이름이 줄임표로 줄어든다 — 손가락 화면에는 title 이 없어, 누르면 전체 이름을 띄운다 */
export function AnsweredByButton({ by }: { by: Message["answeredBy"] }) {
  if (!by) return null;
  const text = answeredByText(by);
  return (
    <Popover>
      <PopoverTrigger>
        <Button
          aria-label={text}
          className="relative -my-1 flex max-w-48 min-w-14 shrink-[8] cursor-pointer items-center self-center rounded-ui-sm py-1 outline-none focus-visible:ring-2 focus-visible:ring-ui-focus [@media(hover:none)]:after:absolute [@media(hover:none)]:after:-inset-y-2 [@media(hover:none)]:after:inset-x-0"
        >
          <AnsweredBy by={by} />
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label="답한 프로그램과 모델" className="min-w-0 px-3 py-2 text-sm">
        {text}
      </PopoverContent>
    </Popover>
  );
}
