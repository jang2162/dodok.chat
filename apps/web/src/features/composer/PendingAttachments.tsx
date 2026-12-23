import { displayAttachmentName } from "@dodok/shared";
import { FileIcon, XIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { formatSize } from "@/features/attachments/format";
import { useImageViewer } from "@/features/attachments/ImageViewer";
import type { ComposerAttachment } from "@/features/attachments/useComposerAttachments";
import { localSource } from "@/features/attachments/viewer/source";
import { useFileViewer } from "@/features/attachments/viewer/useFileViewer";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

/** 칩의 앞면 — 그림과 이름 */
const FACE = "col-span-2 col-start-1 row-span-2 row-start-1 grid grid-cols-subgrid grid-rows-subgrid";

/** 칩을 뺀 뒤 초점을 둘 칩 — 다음 칩, 없으면 이전 칩, 남는 칩이 없으면 null */
export function focusAfterRemove(keys: readonly string[], removed: string): string | null {
  const i = keys.indexOf(removed);
  if (i < 0) return null;
  return keys[i + 1] ?? keys[i - 1] ?? null;
}

export type PendingViews = {
  /** 칩이 여는 것 — 사진은 크게 보기, 읽을 수 있는 파일은 보기 창. 열 수 없으면 undefined */
  kindOf: (key: string) => "photo" | "file" | undefined;
  /** 브라우저가 그림으로 읽지 못했다 — 그 뒤로 사진이 아니다 */
  markBroken: (key: string) => void;
  open: (key: string, trigger: HTMLElement) => void;
  /** 열린 창 — 작성기 상자 밖에 그린다. 포털이어도 React 이벤트는 그린 자리로 올라와, 상자 안이면 창에 놓은 파일이 첨부된다 */
  viewer: ReactNode;
};

/**
 * 칩에서 여는 창 둘(사진 크게 보기, 파일 보기) — 올리는 중이거나 실패했어도 이 기기의 파일로 연다. `onTriggerGone` 은 연 칩이
 * 없어진 채 닫혔을 때 초점을 옮긴다
 */
export function usePendingViews(
  items: readonly ComposerAttachment[],
  onTriggerGone: () => void,
): PendingViews {
  // 칩 키는 다시 쓰이지 않아 빠진 칩의 키가 남아도 해가 없다
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const isPhoto = ({ key, previewUrl, attachment }: ComposerAttachment) =>
    previewUrl !== undefined && !broken.has(key) && (attachment?.kind ?? "image") === "image";
  const photos = items.filter(isPhoto).map((i) => ({ id: i.key, src: i.previewUrl ?? "", name: i.name }));
  const files = items.flatMap((i) => (isPhoto(i) ? [] : (localSource(i.key, i.file) ?? [])));
  const photoViewer = useImageViewer(photos, { onTriggerGone });
  const fileViewer = useFileViewer(files, { onTriggerGone });
  const kindOf = (key: string) =>
    photos.some((p) => p.id === key) ? "photo" : files.some((f) => f.id === key) ? "file" : undefined;
  return {
    kindOf,
    markBroken: (key) => setBroken((b) => new Set(b).add(key)),
    open: (key, trigger) =>
      kindOf(key) === "photo"
        ? photoViewer.open(
            photos.findIndex((p) => p.id === key),
            trigger,
          )
        : fileViewer.open(key, trigger),
    viewer: (
      <>
        {photoViewer.viewer}
        {fileViewer.viewer}
      </>
    ),
  };
}

/**
 * 작성기 위 첨부 칩(스펙 6.1·파일함 스펙 6장) — 사진은 로컬 미리보기·이름, 그 밖은 파일 아이콘·이름·크기. 올리는 중이면 진행 막대,
 * 오류면 빨간 이유, 빼기 버튼. 열 수 있으면 그림(아이콘)과 이름이 한 단추다 — 사진은 「크게 보기」, PDF·텍스트는 「보기」.
 * 형식만 사진인 파일(.png 이름의 HTML)은 미리보기가 깨지거나 서버가 file 로 판별하면 파일 칩으로 그린다.
 * 빼기 버튼으로 뺄 때만 초점을 옆 칩의 빼기 버튼으로, 칩이 다 빠지면 onEmptied 로 넘긴다 — 누른 버튼이 사라져도 body 로 떨어지지 않게.
 * 비었으면 아무것도 그리지 않는다
 */
export function PendingAttachments({
  items,
  views,
  onRemove,
  onEmptied,
}: {
  items: readonly ComposerAttachment[];
  views: PendingViews;
  onRemove: (key: string) => void;
  onEmptied: () => void;
}) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  if (items.length === 0) return null;
  const removeAndMoveFocus = (key: string) => {
    const next = focusAfterRemove(
      items.map((i) => i.key),
      key,
    );
    onRemove(key);
    if (next === null) onEmptied();
    else buttons.current.get(next)?.focus();
  };
  return (
    <ul role="list" aria-label="첨부할 파일" className="flex flex-wrap gap-2 pt-1 pb-1.5">
      {items.map((item) => {
        const name = displayAttachmentName(item.name);
        const kind = views.kindOf(item.key);
        const face = (
          <>
            {kind === "photo" ? (
              <img
                src={item.previewUrl}
                alt=""
                onError={() => views.markBroken(item.key)}
                className="row-span-2 size-10 self-center rounded-ui-sm object-cover"
              />
            ) : (
              <span className="row-span-2 flex size-10 items-center justify-center self-center rounded-ui-sm bg-ui-sunken text-ui-muted">
                <FileIcon data-icon="file" aria-hidden className="size-5" />
              </span>
            )}
            <span className="self-end truncate" title={name}>
              {name}
            </span>
          </>
        );
        return (
          <li
            key={item.key}
            data-status={item.status}
            className="flex w-52 max-w-full items-center gap-2 rounded-ui border border-ui-control bg-ui-bg p-1.5"
          >
            {/* 앞면이 두 줄을 다 차지하고 크기·상태는 이름 아랫줄에 겹쳐 놓는다 — 단추 안에 넣으면 진행 막대·오류가 접근 이름에 묻힌다 */}
            <div className="grid min-w-0 flex-1 grid-cols-[2.5rem_minmax(0,1fr)] gap-x-2 text-xs">
              {kind ? (
                <button
                  type="button"
                  aria-label={`${name} ${kind === "photo" ? "크게 보기" : "보기"}`}
                  onClick={(e) => views.open(item.key, e.currentTarget)}
                  className={cn(
                    FACE,
                    "rounded-ui-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ui-focus",
                  )}
                >
                  {face}
                </button>
              ) : (
                <div className={FACE}>{face}</div>
              )}
              <div className="pointer-events-none col-start-2 row-start-2">
                {kind !== "photo" && item.status !== "error" && (
                  <p className="text-ui-muted">{formatSize(item.size)}</p>
                )}
                <ChipStatus item={item} name={name} />
              </div>
            </div>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={`${name} 빼기`}
              ref={(el) => {
                if (el) buttons.current.set(item.key, el);
                else buttons.current.delete(item.key);
              }}
              onClick={() => removeAndMoveFocus(item.key)}
            >
              <XIcon />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/** 올리는 중이면 진행 막대, 오류면 이유 */
function ChipStatus({ item, name }: { item: ComposerAttachment; name: string }) {
  if (item.status === "error") return <p className="mt-0.5 text-ui-danger-text">{item.error}</p>;
  if (item.status !== "uploading") return null;
  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(item.progress * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={`${name} 올리는 중`}
      className="mt-1 h-1 overflow-hidden rounded-full bg-ui-sunken"
    >
      <div className="h-full bg-ui-accent transition-[width]" style={{ width: `${item.progress * 100}%` }} />
    </div>
  );
}
