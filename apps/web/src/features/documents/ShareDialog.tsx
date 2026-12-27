import { DOCUMENT_LINK_DAYS, type DocumentDetail, type DocumentLinkDays } from "@dodok/shared";
import { Alert, Button, CopyField, Field, NativeSelect } from "@develma/ui";
import { useState } from "react";
import { useCanManage } from "@/api/queries";
import { AppDialog } from "@/ui/app-dialog";
import { useShareDocument } from "./queries";

const UNTIL = new Intl.DateTimeFormat("ko-KR", {
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const DAY_MS = 24 * 3600_000;

/** 공유 — 대화를 볼 수 있는 사람은 늘 같은 주소로 연다. 바깥에 보이는 것은 여기서 사람이 공개한 버전 하나뿐이다 */
export function ShareDialog({
  doc,
  open,
  onOpenChange,
}: {
  doc: DocumentDetail;
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const share = useShareDocument(doc.id);
  return (
    <AppDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) share.reset(); // 다시 열었을 때 지난 오류가 남지 않게
        onOpenChange(next);
      }}
      title="문서 공유"
      size="md"
      busy={share.isPending}
    >
      <div className="flex flex-col gap-5">
        <Field label="대화 멤버용 링크" description="이 대화를 볼 수 있는 사람만 로그인해서 엽니다.">
          <CopyField value={`${window.location.origin}/d/${doc.id}`} />
        </Field>
        <section aria-label="링크로 공개" className="flex flex-col gap-3 border-t pt-4">
          <h3 className="text-sm font-semibold">링크로 공개</h3>
          <PublicLink doc={doc} share={share} />
          {share.isError && (
            <Alert color="danger" live="assertive">
              공개를 변경하지 못했습니다. {share.error.message}
            </Alert>
          )}
        </section>
      </div>
    </AppDialog>
  );
}

function PublicLink({ doc, share }: { doc: DocumentDetail; share: ReturnType<typeof useShareDocument> }) {
  const [days, setDays] = useState<DocumentLinkDays>(7);
  const manager = useCanManage();
  const { link } = doc;
  if (doc.linkState === "archived")
    return <p className="text-sm text-ui-muted">보관한 채널의 문서는 공개할 수 없습니다.</p>;
  if (doc.linkState === "off")
    return (
      <p className="text-sm text-ui-muted">
        {manager
          ? "설정의 ‘운영’ 탭에서 ‘링크로 공개 허용’을 켜면 공개할 수 있습니다."
          : "관리자가 문서 공개를 허용하지 않았습니다."}
      </p>
    );
  if (doc.linkState === "not_allowed")
    return (
      <p className="text-sm text-ui-muted">
        {link && `${UNTIL.format(new Date(link.expiresAt))}까지 누구나 볼 수 있습니다. `}
        문서를 요청한 사람과 관리자만 변경할 수 있습니다.
      </p>
    );
  if (link)
    return (
      <>
        {link.path ? (
          <Field
            label="공개 링크"
            description={`${UNTIL.format(new Date(link.expiresAt))}까지 링크를 아는 누구나 로그인 없이 볼 수 있습니다.`}
          >
            <CopyField value={window.location.origin + link.path} />
          </Field>
        ) : (
          <p className="text-sm">
            {UNTIL.format(new Date(link.expiresAt))}까지 공개 중입니다. 링크를 표시할 수 없습니다. 새 링크가
            필요하면 공개를 중지하고 다시 공개하세요.
          </p>
        )}
        {link.version === doc.version ? (
          <p className="text-sm text-ui-muted">공개 중인 버전: {link.version}</p>
        ) : (
          <Alert
            color="info"
            title={`공개 중인 버전: ${link.version} (최신 버전: ${doc.version})`}
            action={
              <Button
                size="sm"
                color="neutral"
                disabled={share.isPending}
                onClick={() => share.mutate({ version: doc.version })}
              >
                최신 버전 공개
              </Button>
            }
          />
        )}
        <div>
          <Button
            color="danger"
            buttonStyle="outline"
            disabled={share.isPending}
            onClick={() => share.mutate(null)}
          >
            공개 중지
          </Button>
        </div>
      </>
    );
  return (
    <>
      <p className="text-sm">
        링크를 아는 누구나 로그인 없이 이 문서를 볼 수 있습니다. 대화와 다른 버전은 보이지 않습니다.
      </p>
      <p className="text-sm text-ui-muted">
        공개할 버전: {doc.version} · {UNTIL.format(new Date(Date.now() + days * DAY_MS))}까지
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          aria-label="공개 기간"
          value={days}
          onChange={(e) => setDays(Number(e.target.value) as DocumentLinkDays)}
        >
          {DOCUMENT_LINK_DAYS.map((n) => (
            <option key={n} value={n}>
              {n}일 동안
            </option>
          ))}
        </NativeSelect>
        <Button disabled={share.isPending} onClick={() => share.mutate({ version: doc.version, days })}>
          링크로 공개
        </Button>
      </div>
    </>
  );
}
