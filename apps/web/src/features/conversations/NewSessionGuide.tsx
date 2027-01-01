import { Button } from "@develma/ui";
import { useAgents, useMembers } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { requestMention } from "@/features/profile/openProfile";
import { IdentityAvatar } from "@/ui/identity-avatar";

/**
 * 새 세션 창의 빈 자리 — 이 채널에서 부를 수 있는 에이전트. 누르면 작성기에 멘션을 넣고 초점을 준다. 부를 에이전트가 없으면(사람만 있는 채널)
 * 고를 것이 없으니 비었다는 말만 둔다
 */
export function NewSessionGuide({ channelId }: { channelId: string }) {
  const members = useMembers(channelId).data;
  const all = useAgents().data;
  if (!members || !all) return null;
  const here = new Set(members.flatMap((m) => (m.memberType === "agent" ? [m.memberId] : [])));
  const agents = all.filter((a) => here.has(a.id) && a.enabled && !isArchived(a));
  if (agents.length === 0) return <p className="p-6 text-center text-sm text-ui-muted">메시지가 없습니다</p>;
  return (
    <div data-testid="new-session-guide" className="flex flex-col items-center gap-3 px-6 pt-16 text-center">
      <div className="flex flex-col gap-1">
        <p className="text-base font-semibold">새 세션</p>
        <p className="text-sm text-ui-muted">
          에이전트를 선택해 첫 메시지를 보내세요. 다른 세션의 대화는 이어지지 않습니다.
        </p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        {agents.map((agent) => (
          <Button
            key={agent.id}
            color="neutral"
            onClick={() => requestMention({ kind: "a", id: agent.id, handle: agent.handle })}
          >
            <IdentityAvatar
              kind="agent"
              id={agent.id}
              name={agent.name}
              handle={agent.handle}
              avatarUrl={agent.avatarUrl}
              size={24}
            />
            <span className="max-w-40 truncate">{agent.name}</span>
            <span className="max-w-32 truncate font-normal text-ui-muted">@{agent.handle}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}
