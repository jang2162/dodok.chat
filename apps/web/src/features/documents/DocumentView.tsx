import type { DocumentDetail, DocumentRemovedKind } from "@dodok/shared";
import { Button, IconButton } from "@develma/ui";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeftIcon, EllipsisIcon, HistoryIcon, Maximize2Icon, Share2Icon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { desktopInvoke, isDesktop } from "@/desktop/bridge";
import { useMachineInfo } from "@/features/desktop-runner/firstRun";
import { toast } from "@/ui/toast";
import { copyWithToast, SelectedField } from "@/features/messages/copyText";
import { useAuthors } from "@/features/messages/useAuthors";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { cn } from "@/lib/utils";
import { AppMenu, AppMenuItem } from "@/ui/app-menu";
import { LinkButton, LinkIconButton } from "@/ui/link-button";
import { documentContentUrl, useDeleteDocument, useDocument } from "./queries";
import { ShareDialog } from "./ShareDialog";

const WHEN = new Intl.DateTimeFormat("ko-KR", {
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
/** 정리하면서 지운 것 — 종류는 서버의 값이고 말은 여기에만 있다 */
const REMOVED: Record<DocumentRemovedKind, string> = {
  script: "스크립트",
  frame: "삽입한 웹 페이지",
  image: "외부 이미지",
  media: "동영상과 소리",
  form: "입력 양식",
  css: "일부 스타일",
  other: "지원하지 않는 요소",
};
const REMOVED_ORDER = Object.keys(REMOVED) as DocumentRemovedKind[];

export const documentUrl = (id: string) => `${window.location.origin}/d/${id}`;
export const copyDocumentLink = (id: string) =>
  copyWithToast(documentUrl(id), {
    id: "document-link-copy",
    copied: "링크를 복사했습니다",
    failed: "링크를 복사하지 못했습니다. 아래 주소를 복사하세요.",
    fallback: <SelectedField label="문서 링크" value={documentUrl(id)} />,
  });

function Notice({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="m-auto flex max-w-xs flex-col items-center gap-2 p-6 text-center text-sm text-ui-muted">
      <p className="font-medium text-ui-fg">{title}</p>
      {children}
    </div>
  );
}

/** 문서를 그리는 틀. 응답의 CSP 와 이 sandbox 가 함께 가둔다 — 스크립트, 폼, 앱의 쿠키, 바깥 요청이 모두 막힌다 */
function DocumentFrame({ doc, version }: { doc: DocumentDetail; version: number }) {
  const src = documentContentUrl(doc.id, version);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    // 틀은 HTTP 오류에도 load 를 낸다 — 받을 수 있는지 먼저 묻는다(본문은 틀이 캐시로 다시 확인한다)
    const stop = new AbortController();
    setState("loading");
    fetch(src, { method: "HEAD", signal: stop.signal }).then(
      (r) => setState(r.ok ? "ready" : "failed"),
      () => stop.signal.aborted || setState("failed"),
    );
    return () => stop.abort();
  }, [src, attempt]);
  if (state === "failed")
    return (
      <Notice title="문서를 불러오지 못했습니다">
        <Button size="sm" color="neutral" onClick={() => setAttempt((n) => n + 1)}>
          다시 시도
        </Button>
      </Notice>
    );
  if (state === "loading")
    return (
      <p role="status" className="m-auto text-sm text-ui-muted">
        불러오는 중…
      </p>
    );
  return (
    <iframe
      title={doc.title}
      src={src}
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      className="min-h-0 w-full flex-1 border-0"
    />
  );
}

/** 문서 하나를 읽는 자리 — 패널과 전체 화면이 같이 쓴다. 머리 한 줄, 옛 버전이면 알림 한 줄, 나머지는 문서다 */
export function DocumentView({
  id,
  version,
  onVersion,
  full = false,
}: {
  id: string;
  version?: number | undefined;
  onVersion: (v: number | undefined) => void;
  full?: boolean;
}) {
  const { data: doc, isPending, isError, isFetchedAfterMount, refetch } = useDocument(id);
  const { author } = useAuthors();
  const navigate = useNavigate();
  const remove = useDeleteDocument(id);
  const [deleting, setDeleting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const { info: machine } = useMachineInfo();
  // 열었을 때의 최신 — 그 뒤에 올라온 버전은 알리기만 한다. 읽던 글이 저절로 바뀌지 않게
  const [opened, setOpened] = useState<number>();
  if (doc && isFetchedAfterMount && opened === undefined) setOpened(doc.version);
  if (isPending)
    return (
      <p role="status" className="m-auto text-sm text-ui-muted">
        불러오는 중…
      </p>
    );
  if (isError)
    return (
      <Notice title="문서를 불러오지 못했습니다">
        <p>서버와 연결을 확인하세요.</p>
        <Button size="sm" color="neutral" onClick={() => void refetch()}>
          다시 시도
        </Button>
      </Notice>
    );
  if (!doc)
    return (
      <Notice title="문서를 볼 수 없습니다">
        <p>삭제됐거나 이 대화를 볼 권한이 없습니다.</p>
        {/* 전체 화면에는 사이드바가 없다 — 데스크톱 앱에는 뒤로 가기 단추도 없다 */}
        {full && (
          <LinkButton to="/" size="sm" color="neutral">
            대화 목록으로 이동
          </LinkButton>
        )}
      </Notice>
    );
  const has = (v: number | undefined): v is number => doc.versions.some((x) => x.version === v);
  const shown = has(version) ? version : has(opened) ? opened : doc.version;
  const newer = version === undefined && shown !== doc.version;
  const showVersion = (v: number | undefined) => {
    if (v === undefined) setOpened(doc.version);
    onVersion(v);
  };
  const by = doc.versions.find((v) => v.version === shown)!;
  const who = (a: { type: "user" | "agent"; id: string }) =>
    author({ authorType: a.type, authorId: a.id }).name;
  const removed = REMOVED_ORDER.filter((k) => by.removed[k]).map((k) => REMOVED[k]);
  const back = { channelId: doc.channelId, conversationId: doc.conversationId };
  return (
    <>
      <header
        className={cn("flex shrink-0 items-center gap-1 border-b py-2 pr-2", full ? "min-h-14 pl-2" : "pl-4")}
      >
        {full && (
          <LinkIconButton
            label="대화로 이동"
            size="sm"
            icon={<ArrowLeftIcon />}
            to="/c/$channelId/s/$conversationId"
            params={back}
          />
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="truncate text-sm font-semibold" title={doc.title}>
            <bdi>{doc.title}</bdi>
          </h1>
          <p className="truncate text-xs text-ui-muted">
            {who(by.author)} · {WHEN.format(new Date(by.createdAt))}
          </p>
        </div>
        <AppMenu
          trigger={
            <Button size="sm" color="neutral" buttonStyle="plain" className="shrink-0">
              <HistoryIcon aria-hidden className="size-4" />
              버전 {shown}
            </Button>
          }
        >
          {doc.versions.map((v) => (
            <AppMenuItem
              key={v.version}
              id={String(v.version)}
              textValue={`버전 ${v.version}`}
              onSelect={() => showVersion(v.version === doc.version ? undefined : v.version)}
            >
              <span className="flex max-w-64 flex-col">
                <span className={cn(v.version === shown && "font-semibold")}>
                  버전 {v.version}
                  {v.version === doc.version ? " (최신)" : ""}
                </span>
                <span className="text-xs whitespace-normal text-ui-muted">
                  {who(v.author)} · {WHEN.format(new Date(v.createdAt))}
                </span>
                {v.note && <span className="text-xs whitespace-normal">{v.note}</span>}
              </span>
            </AppMenuItem>
          ))}
        </AppMenu>
        <IconButton label="공유" size="sm" icon={<Share2Icon />} onClick={() => setSharing(true)} />
        {!full && (
          <LinkIconButton
            label="전체 화면"
            size="sm"
            icon={<Maximize2Icon />}
            to="/d/$documentId"
            params={{ documentId: id }}
            search={version ? { v: version } : {}}
          />
        )}
        <AppMenu trigger={<IconButton label="더 보기" size="sm" icon={<EllipsisIcon />} />}>
          <AppMenuItem onAction={() => void copyDocumentLink(id)}>링크 복사</AppMenuItem>
          {machine?.openDocument && (
            <AppMenuItem
              onAction={() =>
                desktopInvoke("open_document", { id, ...(version === undefined ? {} : { version }) }).catch(
                  () =>
                    toast.error("브라우저를 열지 못했습니다", {
                      description: "링크를 복사해 브라우저에 붙여 넣으세요.",
                    }),
                )
              }
            >
              브라우저로 열기
            </AppMenuItem>
          )}
          {/* 데스크톱 앱은 같은 서버의 새 창을 앱 창에서 열어 화면을 덮는다 */}
          {!isDesktop() && (
            <AppMenuItem onAction={() => window.open(documentContentUrl(id, shown), "_blank", "noopener")}>
              인쇄용으로 열기
            </AppMenuItem>
          )}
          {doc.canDelete && (
            <AppMenuItem color="danger" onSelect={() => setDeleting(true)}>
              문서 삭제
            </AppMenuItem>
          )}
        </AppMenu>
      </header>
      {newer && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-2 border-b bg-ui-accent-soft px-4 py-1.5 text-sm text-ui-accent-text"
        >
          <span className="flex-1">새 버전이 있습니다 (버전 {doc.version})</span>
          <Button size="sm" color="neutral" onClick={() => showVersion(undefined)}>
            새 버전 보기
          </Button>
        </div>
      )}
      {!newer && shown !== doc.version && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-2 border-b bg-ui-warn-soft px-4 py-1.5 text-sm text-ui-warn-text"
        >
          <span className="flex-1">이전 버전입니다 (버전 {shown})</span>
          <Button size="sm" color="neutral" onClick={() => showVersion(undefined)}>
            최신 버전 보기
          </Button>
        </div>
      )}
      {version !== undefined && shown !== version && (
        <p role="status" className="shrink-0 border-b bg-ui-warn-soft px-4 py-1.5 text-sm text-ui-warn-text">
          버전 {version} 없음. 최신 버전을 표시합니다.
        </p>
      )}
      {removed.length > 0 && (
        <p data-slot="document-removed" className="shrink-0 border-b px-4 py-1.5 text-xs text-ui-muted">
          표시하지 않은 내용: {removed.join(", ")}
        </p>
      )}
      <DocumentFrame key={shown} doc={doc} version={shown} />
      <ShareDialog doc={doc} open={sharing} onOpenChange={setSharing} />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`‘${doc.title}’ 문서를 삭제할까요?`}
        description={
          doc.versions.length > 1
            ? `버전 ${doc.versions.length}개가 모두 삭제되며 되돌릴 수 없습니다.`
            : "되돌릴 수 없습니다."
        }
        confirmLabel="삭제"
        pendingLabel="삭제하는 중…"
        pending={remove.isPending}
        destructive
        error={remove.error ? `문서를 삭제하지 못했습니다. ${remove.error.message}` : undefined}
        onConfirm={() =>
          remove.mutate(undefined, {
            onSuccess: () => {
              setDeleting(false);
              void navigate({ to: "/c/$channelId/s/$conversationId", params: back });
            },
          })
        }
      />
    </>
  );
}
