import { sha256Of } from "../attachments/store";

/**
 * 글에 박힌 그림(`data:` 주소)은 에이전트에게 짧은 열쇠로 보이고, 고쳐 올릴 때 앞 버전의 것으로 되돌린다 — 그대로 보내면 그림 하나가 모델이
 * 한 번에 읽는 양을 넘고, 모델은 그 글자를 옮겨 적지 못한다
 */
const DATA_IMAGE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/gi;
const KEPT = /kept-image:([0-9a-f]{16})/g;
const keyOf = (url: string): string => sha256Of(Buffer.from(url)).slice(0, 16);

export const hideImages = (source: string): string =>
  source.replace(DATA_IMAGE, (url) => `kept-image:${keyOf(url)}`);

export const hasKeptImages = (source: string): boolean => source.search(KEPT) >= 0;

/** 모르는 열쇠는 그대로 둔다 — 정리가 보이지 않는 그림으로 센다 */
export function restoreImages(source: string, base: string): string {
  const urls = new Map((base.match(DATA_IMAGE) ?? []).map((url) => [keyOf(url), url]));
  return source.replace(KEPT, (whole, key: string) => urls.get(key) ?? whole);
}
