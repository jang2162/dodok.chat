import {
  type Attachment,
  CATALOG_ID,
  type ComponentsV1,
  type MessageSurface,
  resolveRef,
  surfaceAttachments,
} from "@dodok/shared";

/** 카드(components 의 media·file·링크 버튼, A2UI 의 `Image`·`File`)가 가리킨 첨부 id — 메시지에 다시 그리지 않는다(첨부 스펙 6.3) */
export function referencedAttachmentIds(
  components: ComponentsV1 | undefined,
  attachments: readonly Attachment[],
  surface?: MessageSurface,
): Set<string> {
  const card = surface?.message.createSurface;
  // 모르는 카탈로그의 카드는 그리지 못하므로 첨부를 남긴다
  const ids = card?.catalogId === CATALOG_ID ? surfaceAttachments(card, attachments).used : new Set<string>();
  if (!components) return ids;
  const see = (url: string | undefined) => {
    if (!url) return;
    const r = resolveRef(url, attachments);
    if (r.kind === "attachment") ids.add(r.attachment.id);
  };
  for (const b of components.blocks) {
    if (b.type === "media") for (const i of b.items) see(i.url);
    else if (b.type === "file") see(b.url);
    else if (b.type === "actions") for (const i of b.items) if (i.type === "button") see(i.url);
  }
  return ids;
}
