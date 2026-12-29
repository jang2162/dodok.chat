import { TextInput } from "@develma/ui";
import { type RefObject, useState } from "react";
import { formError } from "@/api/formErrors";
import { useCachedMe, usePeople } from "@/api/queries";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { IdentityAvatar } from "@/ui/identity-avatar";
import { revealed } from "./private";
import { useChangeVisibility, useVisibilityInfo } from "./visibility";

type DialogProps = {
  channel: { id: string; name: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus: RefObject<HTMLElement | null>;
  /** 바꾼 뒤 — 여는 단추가 사라지는 목록이 초점을 옮긴다 */
  onDone?: () => void;
};

/** 창이 열린 동안 받은 값으로 확인받는다. 닫혔다 다시 열면 새로 그린다 */
export function MakePrivateDialog(props: DialogProps) {
  const info = useVisibilityInfo(props.channel.id, props.open);
  const change = useChangeVisibility(props.channel.id);
  const people = usePeople().data ?? [];
  const meId = useCachedMe()?.user.id;
  const [error, setError] = useState<string>();
  const data = info.data;
  // 바꾸는 사람은 늘 남는다 — 참여하지 않던 관리자도 들어간다
  const stay = data && meId !== undefined ? [...new Set([meId, ...data.participants])] : [];
  const others = data ? Math.max(0, data.people - stay.length) : 0;
  return (
    <ConfirmDialog
      open={props.open}
      onOpenChange={(next) => {
        setError(undefined);
        props.onOpenChange(next);
      }}
      title={`‘${props.channel.name}’ 채널을 비공개로 변경할까요?`}
      description={`아래 참여자만 계속 볼 수 있습니다. 다른 멤버 ${others}명은 지난 대화도 볼 수 없습니다.`}
      confirmLabel="비공개로 변경"
      pendingLabel="변경하는 중…"
      pending={change.isPending}
      blocked={!data || info.isFetching}
      error={error ?? (info.isError ? "불러오지 못했습니다. 다시 열어 주세요" : undefined)}
      returnFocus={props.returnFocus}
      onConfirm={() => {
        setError(undefined);
        change
          .mutateAsync({ visibility: "private", participants: stay })
          .then(() => {
            props.onOpenChange(false);
            props.onDone?.();
          })
          .catch((e: unknown) => {
            setError(formError(e));
            // 그사이 멤버가 바뀌었다 — 바뀐 사람들로 다시 확인받는다
            void info.refetch();
          });
      }}
    >
      {data ? (
        <div className="grid gap-3 text-sm">
          <ul
            aria-label="계속 볼 참여자"
            className="grid max-h-48 gap-1.5 overflow-y-auto rounded-ui bg-ui-sunken px-3 py-2"
          >
            {stay.map((id) => {
              const person = people.find((p) => p.id === id);
              const name = person ? person.displayName || person.handle : "알 수 없는 사람";
              return (
                <li key={id} className="flex min-w-0 items-center gap-2">
                  <IdentityAvatar kind="person" id={id} name={name} avatarUrl={person?.avatarUrl} size={24} />
                  <span className="truncate">{name}</span>
                  {id === meId && <span className="shrink-0 text-ui-muted">나</span>}
                </li>
              );
            })}
          </ul>
          {data.sharedDocuments > 0 && (
            <p className="text-ui-muted">
              {`링크로 공개한 문서 ${data.sharedDocuments}개의 공개가 중지됩니다.`}
            </p>
          )}
        </div>
      ) : (
        <Loading failed={info.isError} />
      )}
    </ConfirmDialog>
  );
}

export function MakePublicDialog({ channel, open, onOpenChange, returnFocus, onDone }: DialogProps) {
  const query = useVisibilityInfo(channel.id, open);
  const info = query.data;
  const failed = query.isError;
  const change = useChangeVisibility(channel.id);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string>();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        setTyped("");
        setError(undefined);
        onOpenChange(next);
      }}
      title={`‘${channel.name}’ 채널을 공개로 변경할까요?`}
      description={`${info ? `멤버 ${info.people}명 모두가` : "모든 멤버가"} 지난 대화까지 볼 수 있습니다. 다시 비공개로 변경해도 이미 본 내용은 되돌릴 수 없습니다.`}
      confirmLabel="공개로 변경"
      pendingLabel="변경하는 중…"
      pending={change.isPending}
      destructive
      blocked={!info || typed !== channel.name}
      error={error ?? (failed ? "불러오지 못했습니다. 다시 열어 주세요" : undefined)}
      returnFocus={returnFocus}
      onConfirm={() => {
        setError(undefined);
        change
          .mutateAsync({ visibility: "public", name: typed })
          .then(() => {
            setTyped("");
            onOpenChange(false);
            onDone?.();
          })
          .catch((e: unknown) => setError(formError(e)));
      }}
    >
      {info ? (
        <div className="grid gap-3 text-sm">
          <p className="rounded-ui bg-ui-sunken px-3 py-2">{revealed(info)}</p>
          <label className="grid gap-1.5">
            <span>확인하려면 채널 이름을 입력하세요</span>
            <TextInput
              value={typed}
              placeholder={channel.name}
              autoComplete="off"
              onChange={(e) => setTyped(e.target.value)}
            />
          </label>
        </div>
      ) : (
        <Loading failed={failed} />
      )}
    </ConfirmDialog>
  );
}

const Loading = ({ failed }: { failed: boolean }) =>
  failed ? null : (
    <p role="status" className="text-sm text-ui-muted">
      불러오는 중…
    </p>
  );
