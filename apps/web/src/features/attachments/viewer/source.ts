import type { Attachment } from "@dodok/shared";
import { attachmentHref } from "../url";
import { type ViewKind, viewKind } from "./kind";

/** 서버에 없는 파일(404) */
export class FileMissing extends Error {}

/** 창이 여는 파일 하나 — 창은 그것이 서버에 있는지 이 기기에 있는지 모른다 */
export type FileSource = {
  id: string;
  /** 보일 이름 */
  name: string;
  /** 파일의 원래 이름 — 코드의 언어는 이 확장자로 고른다 */
  fileName: string;
  kind: ViewKind;
  /** maxBytes 를 넘으면 거기서 끊고 truncated */
  load(
    signal: AbortSignal,
    maxBytes?: number,
  ): Promise<{ bytes: Uint8Array<ArrayBuffer>; truncated: boolean }>;
  downloadHref?: string;
};

/** 열 수 없으면 undefined. name 을 주면 보일 이름만 바꾼다(카드의 파일 이름) — 종류는 첨부 이름으로 정한다 */
export function attachmentSource(a: Attachment, name: string = a.name): FileSource | undefined {
  const href = attachmentHref(a);
  // 사진은 크게 보기(ImageViewer)가 연다
  const kind = a.kind === "image" ? undefined : viewKind(a);
  if (!href || !kind) return undefined;
  return {
    id: a.id,
    name,
    fileName: a.name,
    kind,
    load: (signal, maxBytes) => download(href, signal, maxBytes),
    downloadHref: attachmentHref(a, { download: true }),
  };
}

/** 아직 보내지 않은 파일. 열 수 없으면 undefined */
export function localSource(id: string, file: File): FileSource | undefined {
  const kind = viewKind({ name: file.name, mime: file.type });
  if (!kind) return undefined;
  return {
    id,
    name: file.name,
    fileName: file.name,
    kind,
    load: async (_signal, maxBytes = Infinity) => ({
      bytes: new Uint8Array(await file.slice(0, Math.min(maxBytes, file.size)).arrayBuffer()),
      truncated: file.size > maxBytes,
    }),
  };
}

async function download(href: string, signal: AbortSignal, maxBytes = Infinity) {
  const res = await fetch(href, { signal, credentials: "same-origin" });
  if (res.status === 404) throw new FileMissing();
  if (!res.ok || !res.body) throw new Error(`첨부를 받지 못했다 (${res.status})`);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  const truncated = size > maxBytes;
  if (truncated) void reader.cancel().catch(() => {});
  const bytes = new Uint8Array(Math.min(size, maxBytes));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk.subarray(0, bytes.length - at), at);
    at += chunk.length;
  }
  return { bytes, truncated };
}
