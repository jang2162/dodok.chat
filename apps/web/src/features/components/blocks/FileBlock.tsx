import { Button } from "@develma/ui";
import { type Attachment, type Block, displayAttachmentName } from "@dodok/shared";
import { FileIcon } from "lucide-react";
import { FileCard } from "@/features/attachments/FileCard";
import { formatSize } from "@/features/attachments/format";
import { resolveRef } from "@/features/attachments/resolve";
import { attachmentHref } from "@/features/attachments/url";
import { attachmentSource } from "@/features/attachments/viewer/source";
import { useFileViewer } from "@/features/attachments/viewer/useFileViewer";
import { ATTACHMENT_MISSING, LINK_BLOCKED, Unresolved } from "./artifact";

type Props = { block: Extract<Block, { type: "file" }>; attachments: readonly Attachment[] };

/**
 * file 블록 — `resolveRef`(첨부 스펙 6.3)로 갈린다. 그 메시지의 첨부로 풀리면 파일 카드(표시 이름은 블록의 `name`, 크기·종류와 「보기」를 둘지는 첨부),
 * `https://` 면 이름·크기(있을 때만) + 새 탭 「열기」(`noopener noreferrer`), 못 찾으면 「첨부를 찾을 수 없습니다」,
 * 그 밖의 값은 「열 수 없는 링크입니다」
 */
export function FileBlock({ block, attachments }: Props) {
  const r = resolveRef(block.url, attachments);
  const source = r.kind === "attachment" ? attachmentSource(r.attachment, block.name) : undefined;
  const { open, viewer } = useFileViewer(source ? [source] : []);
  if (r.kind === "attachment")
    return (
      <>
        <FileCard
          slot="file"
          name={block.name}
          size={r.attachment.size}
          mime={r.attachment.mime}
          href={attachmentHref(r.attachment)}
          onView={source && ((el) => open(source.id, el))}
        />
        {viewer}
      </>
    );
  const size = block.size === undefined ? undefined : formatSize(block.size);
  const shown = displayAttachmentName(block.name);
  return (
    <div data-slot="file" className="flex items-center gap-2 rounded-ui border px-3 py-2">
      <FileIcon aria-hidden className="size-4 shrink-0 text-ui-muted" />
      {/* 이름은 에이전트가 지은 글자다 — 방향 제어 문자가 둘레의 크기·「열기」 순서를 뒤집지 못하게 걷고 격리한다(FileCard 와 같다) */}
      <span className="min-w-0 flex-1 truncate text-sm" title={shown}>
        <bdi>{shown}</bdi>
      </span>
      {size && (
        <span data-slot="file-size" className="shrink-0 text-xs text-ui-muted tabular-nums">
          {size}
        </span>
      )}
      {r.kind === "https" ? (
        <Button
          size="sm"
          color="neutral"
          className="shrink-0"
          href={r.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${shown} 열기`}
        >
          열기
        </Button>
      ) : (
        <Unresolved
          text={r.kind === "missing" ? ATTACHMENT_MISSING : LINK_BLOCKED}
          className="shrink-0 text-xs"
        />
      )}
    </div>
  );
}
