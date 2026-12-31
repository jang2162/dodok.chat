import { type Attachment, type DataModel, resolveRef, resolveText, resolveValue } from "@dodok/shared";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { useImageViewer, type ViewerImage } from "@/features/attachments/ImageViewer";
import { attachmentHref } from "@/features/attachments/url";
import type { SurfaceNode } from "./tree";

type Media = {
  attachments: readonly Attachment[];
  /** 누른 사람이 이 화면에서 불러온 바깥 이미지의 주소 */
  loaded: ReadonlySet<string>;
  load: (url: string) => void;
  /** 크게 보기 — 카드 안의 이미지끼리 넘긴다 */
  open: (id: string, trigger: HTMLElement) => void;
};
const MediaContext = createContext<Media | undefined>(undefined);
export function useMedia(): Media {
  const media = useContext(MediaContext);
  if (!media) throw new Error("SurfaceMedia 밖입니다");
  return media;
}

const imagesIn = (node: SurfaceNode): SurfaceNode[] =>
  node.c?.component === "Image" || node.c?.component === "File" ? [node] : node.children.flatMap(imagesIn);

/** 카드 하나의 이미지들. 불러온 바깥 이미지는 기억하지 않는다 — 다시 열면 다시 눌러야 한다 */
export function SurfaceMedia({
  root,
  data,
  attachments,
  children,
}: {
  root: SurfaceNode;
  data: DataModel;
  attachments: readonly Attachment[];
  children: ReactNode;
}) {
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const images = imagesIn(root).flatMap(({ id, c }): (ViewerImage & { id: string })[] => {
    if (c?.component !== "Image" && c?.component !== "File") return [];
    const url = resolveValue(c.url, data);
    const r = typeof url === "string" ? resolveRef(url, attachments) : undefined;
    const text = c.component === "Image" ? resolveText(c.description, data).trim() : "";
    if (r?.kind === "https") return loaded.has(r.url) ? [{ id, src: r.url, name: text }] : [];
    if (r?.kind !== "attachment" || r.attachment.kind !== "image") return [];
    const src = attachmentHref(r.attachment);
    const downloadHref = attachmentHref(r.attachment, { download: true });
    return src
      ? [{ id, src, name: text || r.attachment.name, ...(downloadHref ? { downloadHref } : {}) }]
      : [];
  });
  const { open: openAt, viewer } = useImageViewer(images);
  const ids = images.map((i) => i.id).join("\n");
  const open = useCallback(
    (id: string, trigger: HTMLElement) => {
      const at = ids.split("\n").indexOf(id);
      if (at >= 0) openAt(at, trigger);
    },
    [ids, openAt],
  );
  const load = useCallback((url: string) => setLoaded((was) => new Set(was).add(url)), []);
  const media = useMemo(() => ({ attachments, loaded, load, open }), [attachments, loaded, load, open]);
  return (
    <MediaContext.Provider value={media}>
      {children}
      {viewer}
    </MediaContext.Provider>
  );
}
