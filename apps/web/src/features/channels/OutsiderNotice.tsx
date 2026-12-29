import { Button } from "@develma/ui";
import { PLAIN_MENTION_RE, resolveMentionRun } from "@dodok/shared";
import { useState } from "react";
import { useCachedChannel, useCachedMe, useCachedMembers, usePeople } from "@/api/queries";
import { isDeactivated } from "@/features/members/deactivated";
import type { Timeline } from "@/features/messages/timeline";
import { useAddMember } from "@/features/settings/mutations";
import { isPrivateChannel } from "./private";

/**
 * 비공개 채널에서 방금 내가 참여자가 아닌 사람을 @ 로 적었다 — 그 사람에게는 알림이 가지 않는다. 멘션으로 들어오지 않으므로 초대를 권한다.
 * 다른 글이 오면 내려간다
 */
export function OutsiderNotice({
  channelId,
  timeline,
}: {
  channelId: string;
  timeline: Timeline | undefined;
}) {
  const isPrivate = isPrivateChannel(useCachedChannel(channelId));
  const meId = useCachedMe()?.user.id;
  const members = useCachedMembers(channelId);
  const people = usePeople().data;
  const add = useAddMember(channelId);
  const [dismissed, setDismissed] = useState<string>();
  const last = timeline?.items.at(-1);
  if (!isPrivate || !members || !people || !last || last.id === dismissed) return null;
  if (last.authorType !== "user" || last.authorId !== meId || last.deletedAt !== undefined) return null;
  const inside = new Set(members.filter((m) => m.memberType === "user").map((m) => m.memberId));
  const handles = new Set(people.map((p) => p.handle));
  const written = new Set(
    [...last.bodyMd.matchAll(PLAIN_MENTION_RE)].flatMap(
      (m) => resolveMentionRun(m[2] ?? "", (handle) => handles.has(handle))?.handle ?? [],
    ),
  );
  const outsiders = people.filter(
    (p) => p.role !== undefined && !isDeactivated(p) && !inside.has(p.id) && written.has(p.handle),
  );
  if (outsiders.length === 0) return null;
  const names = outsiders.map((p) => p.displayName || p.handle).join(", ");
  return (
    <p role="status" className="flex flex-wrap items-center gap-2 px-5 pb-3 text-xs text-ui-muted">
      {`${names} 님은 참여자가 아니라 알림을 받지 않습니다.`}
      <Button
        size="sm"
        color="neutral"
        buttonStyle="plain"
        disabled={add.isPending}
        onClick={() => {
          void (async () => {
            for (const p of outsiders) await add.mutateAsync({ memberType: "user", memberId: p.id });
            setDismissed(last.id);
          })().catch(() => {});
        }}
      >
        초대
      </Button>
    </p>
  );
}
