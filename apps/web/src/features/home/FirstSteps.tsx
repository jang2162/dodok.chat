import { Button } from "@develma/ui";
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useAgents, useCanManage } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { CreateChannelDialog } from "@/features/channels/CreateChannelDialog";
import { cn } from "@/lib/utils";
import { LinkButton } from "@/ui/link-button";

/** 채널이 하나도 없는 사람에게 보이는 차례 */
export function FirstSteps() {
  const connected = useAgents().data?.some((a) => !isArchived(a)) === true;
  const manager = useCanManage();
  const steps: { title: string; text: string; done?: boolean; action: ReactNode }[] = [
    {
      title: "에이전트 연결",
      text: "OpenClaw Gateway나 내 컴퓨터의 러너를 연결합니다.",
      done: connected,
      action: (
        <LinkButton size="sm" to="/settings/connection/new">
          연결 추가
        </LinkButton>
      ),
    },
    {
      title: "채널 만들기",
      text: "에이전트와 사람이 함께 대화하는 곳입니다.",
      action: (
        <CreateChannelDialog>
          <Button size="sm" color={connected ? "primary" : "neutral"}>
            채널 만들기
          </Button>
        </CreateChannelDialog>
      ),
    },
    ...(manager
      ? [
          {
            title: "사람 초대",
            text: "초대 링크를 만들어 보냅니다. 나중에 해도 됩니다.",
            action: (
              <LinkButton size="sm" color="neutral" to="/settings/members">
                멤버로 이동
              </LinkButton>
            ),
          },
        ]
      : []),
  ];
  return (
    <section className="mx-auto flex w-full max-w-xl flex-col gap-4 py-6">
      <h2 className="text-xl font-semibold">시작하기</h2>
      <ol aria-label="시작하기" className="flex flex-col divide-y rounded-ui border bg-ui-card">
        {steps.map(({ title, text, done, action }, n) => (
          <li key={title} className="flex items-center gap-3 p-4">
            <span
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                done ? "bg-ui-success-soft text-ui-success-text" : "bg-ui-sunken text-ui-muted",
              )}
            >
              {done ? (
                <CheckIcon role="img" aria-hidden={false} aria-label="완료" className="size-3.5" />
              ) : (
                n + 1
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{title}</p>
              <p className="text-xs text-ui-muted">{text}</p>
            </div>
            {!done && action}
          </li>
        ))}
      </ol>
    </section>
  );
}
