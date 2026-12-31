import { Button } from "@develma/ui";
import {
  type Attachment,
  resolveRef,
  resolveText,
  resolveValue,
  type SurfaceComponentOf,
} from "@dodok/shared";
import { ImageIcon } from "lucide-react";
import { useState } from "react";
import { AttachmentImage, IMAGE_FAILED } from "@/features/attachments/AttachmentGrid";
import { FileCard } from "@/features/attachments/FileCard";
import { attachmentHref } from "@/features/attachments/url";
import { attachmentSource } from "@/features/attachments/viewer/source";
import { useFileViewer } from "@/features/attachments/viewer/useFileViewer";
import { ATTACHMENT_MISSING, LINK_BLOCKED, Unresolved } from "@/features/components/blocks/artifact";
import { useMedia } from "../media";
import type { ViewProps } from "../registry";

function OwnFile({ attachment: a }: { attachment: Attachment }) {
  const source = attachmentSource(a);
  const { open, viewer } = useFileViewer(source ? [source] : []);
  return (
    <>
      <FileCard
        name={a.name}
        size={a.size}
        mime={a.mime}
        href={attachmentHref(a)}
        onView={source && ((el) => open(source.id, el))}
        className="max-w-[420px]"
      />
      {viewer}
    </>
  );
}

function OwnImage({ id, attachment, text }: { id: string; attachment: Attachment; text: string }) {
  const { open } = useMedia();
  return (
    <figure className="flex min-w-0 flex-col gap-1">
      <AttachmentImage
        // 고쳐서 다른 첨부가 되면 앞 이미지의 실패를 잇지 않는다
        key={attachment.id}
        attachment={attachment}
        single
        label={text || attachment.name}
        onOpen={(el) => open(id, el)}
      />
      {text && <figcaption className="text-xs wrap-anywhere text-ui-muted">{text}</figcaption>}
    </figure>
  );
}

/**
 * 다른 사이트의 이미지 — 누르기 전에는 그 사이트로 아무 요청도 보내지 않는다. 보기만 해도 보는 사람의 IP 와 본 시각이 알려지고, 속은
 * 에이전트가 주소에 대화의 내용을 실으면 그것까지 나간다(A2UI 스펙 6부). 미리 불러오기와 `dns-prefetch` 도 두지 않는다
 */
function OutsideImage({ id, url, text }: { id: string; url: string; text: string }) {
  const { loaded, load, open } = useMedia();
  const [failed, setFailed] = useState(false);
  const { host } = new URL(url);
  if (!loaded.has(url))
    return (
      <div className="flex max-w-[360px] flex-col items-start gap-2 rounded-ui border border-dashed p-3">
        <p className="flex min-w-0 items-start gap-2 text-sm">
          <span className="flex h-lh shrink-0 items-center">
            <ImageIcon aria-hidden className="size-4 text-ui-muted" />
          </span>
          <span className="min-w-0 wrap-anywhere">{text}</span>
        </p>
        <p className="text-xs wrap-anywhere text-ui-muted">
          <bdi>{host}</bdi>의 이미지입니다. 불러오면 그 사이트가 내 IP 주소와 본 시각을 알 수 있습니다.
        </p>
        <Button size="sm" color="neutral" onClick={() => load(url)}>
          이미지 불러오기
        </Button>
      </div>
    );
  if (failed)
    return (
      <p className="text-sm wrap-anywhere text-ui-muted">
        {IMAGE_FAILED}.{" "}
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded-xs text-ui-accent-text underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
        >
          {text || host}
        </a>
      </p>
    );
  return (
    <figure className="flex min-w-0 flex-col items-start gap-1">
      <button
        type="button"
        aria-label={`${text} 크게 보기`}
        // 「이미지 불러오기」 를 누른 초점을 잇는다
        autoFocus
        onClick={(e) => open(id, e.currentTarget)}
        className="block max-w-full overflow-hidden rounded-ui bg-ui-sunken outline-none focus-visible:ring-2 focus-visible:ring-ui-focus"
      >
        <img
          src={url}
          alt={text}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="max-h-80 max-w-[min(100%,360px)] object-contain"
        />
      </button>
      {text && <figcaption className="text-xs wrap-anywhere text-ui-muted">{text}</figcaption>}
    </figure>
  );
}

function Shown({ id, url, text }: { id: string; url: unknown; text: string }) {
  const { attachments } = useMedia();
  // 아직 값이 없는 주소
  if (typeof url !== "string") return null;
  const r = resolveRef(url, attachments);
  if (r.kind === "attachment")
    return r.attachment.kind === "image" ? (
      <OwnImage id={id} attachment={r.attachment} text={text} />
    ) : (
      <OwnFile attachment={r.attachment} />
    );
  if (r.kind === "https" && URL.canParse(url))
    return <OutsideImage key={url} id={id} url={url} text={text} />;
  return <Unresolved text={r.kind === "missing" ? ATTACHMENT_MISSING : LINK_BLOCKED} />;
}

/** 이미지가 아닌 첨부를 가리켜도 파일로 보인다 — 에이전트가 부품을 잘못 골라도 볼 것이 남게 */
export const SurfaceImage = ({ c, data }: ViewProps<SurfaceComponentOf<"Image">>) => (
  <Shown id={c.id} url={resolveValue(c.url, data)} text={resolveText(c.description, data).trim()} />
);
export function SurfaceFile({ c, data }: ViewProps<SurfaceComponentOf<"File">>) {
  const url = resolveValue(c.url, data);
  // 서버가 거절하는 바깥 주소다
  if (typeof url === "string" && url.startsWith("https://")) return <Unresolved text={LINK_BLOCKED} />;
  return <Shown id={c.id} url={url} text="" />;
}
