import { Button } from "@develma/ui";
import type { Channel } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useCachedMembers, useCanManage } from "@/api/queries";
import { ChannelIcon, useSeat } from "@/features/channels/private";
import { useVisibilityInfo } from "@/features/channels/visibility";
import { MakePrivateDialog, MakePublicDialog } from "@/features/channels/VisibilityDialogs";
import { Section } from "./Section";

/** 채널 설정 「공개 범위」 — 지금 누가 볼 수 있는지와, 바꿀 수 있는 사람에게만 단추. 바꿀 수 있는지는 서버가 알려 준다 */
export function VisibilitySection({ channel }: { channel: Channel }) {
  const { isPrivate, channelAdmin } = useSeat(channel.id);
  const manager = useCanManage();
  const info = useVisibilityInfo(channel.id, true).data;
  const people = (useCachedMembers(channel.id) ?? []).filter((m) => m.memberType === "user").length;
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const Dialog = isPrivate ? MakePublicDialog : MakePrivateDialog;
  return (
    <Section title="공개 범위">
      <div className="flex items-start justify-between gap-3">
        <p className="flex min-w-0 items-start gap-2 text-sm">
          <ChannelIcon channel={channel} className="mt-0.5 size-4 shrink-0 opacity-70" />
          <span className="flex flex-col">
            <span className="font-medium">{isPrivate ? "비공개" : "공개"}</span>
            <span className="text-ui-muted">
              {isPrivate ? `참여자 ${people}명만 볼 수 있습니다.` : "모든 멤버가 볼 수 있습니다."}
            </span>
          </span>
        </p>
        {info?.mayChange && (
          <Button size="sm" color="neutral" ref={opener} className="shrink-0" onClick={() => setOpen(true)}>
            {isPrivate ? "공개로 변경" : "비공개로 변경"}
          </Button>
        )}
      </div>
      {/* 자동화 탭은 워크스페이스 관리자에게만 있다 — 채널 관리자는 여기서 이 채널의 것을 연다 */}
      {channelAdmin && !manager && (
        <Link
          to="/settings/automations"
          className="self-start text-sm text-ui-accent-text underline-offset-4 hover:underline"
        >
          이 채널의 자동화
        </Link>
      )}
      <Dialog channel={channel} open={open} onOpenChange={setOpen} returnFocus={opener} />
    </Section>
  );
}
