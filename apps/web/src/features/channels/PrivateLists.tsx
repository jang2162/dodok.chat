import { Alert, Button } from "@develma/ui";
import type { AbandonedChannels as Abandoned, MarkedChannels as Marked } from "@dodok/shared";
import { HashIcon, LockIcon } from "lucide-react";
import { useRef, useState } from "react";
import { usePeople } from "@/api/queries";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { privateChannelsOpen } from "./private";
import { useAbandonedChannels, useChangeVisibility, useDropAbandoned, useMarkedChannels } from "./visibility";
import { MakePrivateDialog } from "./VisibilityDialogs";

const DAY = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium" });
const LIST = "flex flex-col rounded-ui border [&>*:nth-last-child(n+2)]:border-b";
const ROW = "flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5";

/**
 * 앞 버전에서 비공개 표시만 남은 채널 — 어느 쪽인지 하나씩 고른다. 저절로 바꾸지 않는다: 읽기만 하던 사람은 참여자 목록에 없어 까닭을
 * 모른 채 채널을 잃는다. 모두 고르면 이 자리는 사라진다
 */
export function MarkedChannels() {
  const list = useMarkedChannels(privateChannelsOpen()).data ?? [];
  if (list.length === 0) return null;
  return (
    <section aria-label="공개 범위를 선택할 채널" className="flex flex-col gap-2">
      <Alert color="warn">
        {`비공개로 만들었지만 모든 멤버가 볼 수 있는 채널이 ${list.length}개 있습니다. 비공개로 변경하면 참여자만 볼 수 있습니다.`}
      </Alert>
      <ul className={LIST}>
        {list.map((c) => (
          <MarkedRow key={c.id} channel={c} />
        ))}
      </ul>
    </section>
  );
}

function MarkedRow({ channel }: { channel: Marked["channels"][number] }) {
  const people = usePeople().data;
  const keep = useChangeVisibility(channel.id);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const names = channel.participants.map((id) => {
    const person = people?.find((p) => p.id === id);
    return person ? person.displayName || person.handle : "알 수 없는 사람";
  });
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          <HashIcon className="size-3.5 shrink-0 opacity-60" aria-hidden />
          <span className="truncate">{channel.name}</span>
        </span>
        <span className="text-xs text-ui-muted">{`참여자 ${names.join(", ") || "없음"}`}</span>
      </span>
      <Button
        size="sm"
        color="neutral"
        buttonStyle="plain"
        aria-label={`${channel.name} 공개로 유지`}
        disabled={keep.isPending}
        onClick={() => keep.mutate({ visibility: "public" })}
      >
        공개로 유지
      </Button>
      <Button
        size="sm"
        color="neutral"
        ref={opener}
        aria-label={`${channel.name} 비공개로 변경`}
        onClick={() => setOpen(true)}
      >
        비공개로 변경
      </Button>
      <MakePrivateDialog channel={channel} open={open} onOpenChange={setOpen} returnFocus={opener} />
    </li>
  );
}

/** 참여자가 없는 비공개 채널 — 관리자도 이름을 보지 않는다. 할 수 있는 것은 삭제 하나다 */
export function AbandonedChannels() {
  const list = useAbandonedChannels(true).data ?? [];
  if (list.length === 0) return null;
  return (
    <section aria-label="참여자가 없는 비공개 채널" className="flex flex-col gap-2">
      <h2 className="text-sm font-semibold">참여자가 없는 비공개 채널 {list.length}</h2>
      <p className="text-sm text-ui-muted">
        참여하던 사람이 모두 나갔거나 비활성 상태입니다. 비활성 멤버를 다시 활성화하면 그 사람이 볼 수
        있습니다.
      </p>
      <ul className={LIST}>
        {list.map((c) => (
          <AbandonedRow key={c.id} channel={c} />
        ))}
      </ul>
    </section>
  );
}

function AbandonedRow({ channel }: { channel: Abandoned["channels"][number] }) {
  const drop = useDropAbandoned();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const created = DAY.format(new Date(channel.createdAt));
  const facts = [
    `${created} 생성`,
    ...(channel.lastActivityAt ? [`마지막 활동 ${DAY.format(new Date(channel.lastActivityAt))}`] : []),
    `메시지 ${channel.messages}개`,
  ].join(" · ");
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          <LockIcon className="size-3.5 shrink-0 opacity-60" aria-hidden />
          비공개 채널
        </span>
        <span className="text-xs text-ui-muted">{facts}</span>
      </span>
      <Button
        size="sm"
        color="neutral"
        ref={opener}
        aria-label={`${created}에 만든 비공개 채널 삭제`}
        onClick={() => setOpen(true)}
      >
        삭제
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="비공개 채널을 삭제할까요?"
        description={`${facts}. 참여하던 사람을 다시 활성화해도 볼 수 없게 되며 되돌릴 수 없습니다.`}
        confirmLabel="삭제"
        pendingLabel="삭제하는 중…"
        pending={drop.isPending}
        destructive
        returnFocus={opener}
        onConfirm={() =>
          void drop.mutateAsync(channel.id).then(
            () => setOpen(false),
            () => setOpen(false),
          )
        }
      />
    </li>
  );
}
