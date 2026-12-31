import { ATTACHMENT_LIMITS } from "@dodok/shared";
import { PaperclipIcon } from "lucide-react";
import type { ReactNode } from "react";
import { DropZoneContext, useDropZone } from "@/app/fileDrop";
import { cn } from "@/lib/utils";

const mb = (bytes: number) => `${bytes / 1024 / 1024}\u00a0MB`;
const LIMITS = `한 번에 ${ATTACHMENT_LIMITS.perMessage}개까지. 사진은 ${mb(ATTACHMENT_LIMITS.userImageMaxBytes)}, 그 밖의 파일은 ${mb(ATTACHMENT_LIMITS.userFileMaxBytes)}까지`;

/** 쓸 수 없는 대화에 끌고 왔을 때의 이유 */
export const DROP_BLOCKED = {
  archived: "보관된 채널에는 첨부할 수 없습니다",
  closed: "닫힌 세션에는 첨부할 수 없습니다",
  other: "이 대화에는 첨부할 수 없습니다",
} as const;

/**
 * 파일을 놓으면 안의 작성기가 받는 칸(대화, 스레드). 끌고 있는 동안 칸을 덮어 어디에 첨부되는지 보인다. `blocked` 면 받지 않고 그
 * 이유를 보인다. 덮개는 마우스로 끄는 사람만 보는 것이라 낭독기에서 숨긴다 — 첨부한 결과는 버튼으로 넣을 때와 같이 알린다
 */
export function FileDropZone({
  label,
  blocked,
  className,
  children,
  ...rest
}: {
  label: string;
  blocked?: string | undefined;
  className?: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  const { ref, zone, over } = useDropZone(blocked !== undefined);
  return (
    <div ref={ref} data-file-drop className={cn("relative", className)} {...rest}>
      <DropZoneContext.Provider value={zone}>{children}</DropZoneContext.Provider>
      {over &&
        (blocked === undefined ? (
          <div
            aria-hidden
            data-testid="file-drop-overlay"
            className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-ui-lg border-2 border-dashed border-ui-focus bg-ui-bg/70 p-4"
          >
            <div className="flex max-w-full flex-col items-center gap-1 rounded-ui-lg border bg-ui-card px-5 py-4 text-center break-keep">
              <PaperclipIcon className="mb-1 size-6 text-ui-accent-text" />
              <p className="line-clamp-2 text-base font-semibold wrap-anywhere">{label}</p>
              <p className="text-sm text-balance text-ui-muted">{LIMITS}</p>
            </div>
          </div>
        ) : (
          <div
            aria-hidden
            data-testid="file-drop-blocked"
            className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-ui-bg/70 p-4"
          >
            <p className="rounded-ui-lg border bg-ui-card px-4 py-3 text-sm break-keep text-ui-muted">
              {blocked}
            </p>
          </div>
        ))}
    </div>
  );
}
