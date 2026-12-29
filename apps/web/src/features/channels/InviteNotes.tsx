import { Alert } from "@develma/ui";
import type { Agent } from "@dodok/shared";
import { useCachedChannel } from "@/api/queries";
import { useConnectionList } from "@/features/connections/queries";
import { cn } from "@/lib/utils";
import { isPrivateChannel } from "./private";

/**
 * 비공개 채널의 초대 창 아래 — 앞의 대화가 보인다는 것과, 에이전트의 대화 기록이 누구의 컴퓨터에 남는지. dodok 이 막을 수 없는 것이라
 * 초대하기 전에 알린다
 */
export function InviteNotes({
  channelId,
  agents,
  className,
}: {
  channelId: string;
  agents: readonly Agent[];
  className?: string;
}) {
  const isPrivate = isPrivateChannel(useCachedChannel(channelId));
  const connections = useConnectionList().data;
  if (!isPrivate) return null;
  const places = new Set(
    agents.map((a) => {
      const connection =
        a.provider === "runner"
          ? connections?.runners.find((r) => r.id === a.runner?.tokenId)
          : connections?.gateways.find((g) => g.id === a.gateway?.id);
      const name =
        a.provider === "runner"
          ? `러너 ‘${a.runner?.label ?? "알 수 없음"}’`
          : `Gateway ‘${a.gateway?.name ?? "알 수 없음"}’`;
      return connection?.owner ? `${connection.owner.name} 님의 컴퓨터(${name})` : `${name}의 컴퓨터`;
    }),
  );
  return (
    <div className={cn("grid gap-2 text-sm", className)}>
      <p className="text-ui-muted">초대하면 지난 대화와 파일도 모두 볼 수 있습니다.</p>
      {agents.length > 0 && (
        <Alert color="warn">
          {`${agents.map((a) => a.name).join(", ")}의 대화 기록은 ${[...places].join(", ")}에 저장됩니다. 그 컴퓨터를 쓰는 사람은 이 채널의 대화를 볼 수 있습니다.`}
        </Alert>
      )}
    </div>
  );
}
