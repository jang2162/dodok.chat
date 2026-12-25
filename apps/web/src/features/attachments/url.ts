import { type Attachment, parseArtifactUrl } from "@dodok/shared";

/**
 * 서버 첨부 → 같은 출처 경로(쿠키 인증). 옛 주소를 쓴다: 이미 설치된 데스크톱 앱 0.1.0 은 `/api/v1/attachments/` 로 시작하는 링크만
 * 내려받고, 다른 주소는 앱 화면을 그 파일로 바꿔 버린다. 두 주소를 아는 데스크톱 판이 퍼진 뒤 1.0.0 에서 바꾼다.
 * `artifact://<id>` 가 아니면 undefined
 */
export function attachmentHref(
  a: Pick<Attachment, "url">,
  opts: { download?: boolean } = {},
): string | undefined {
  const id = parseArtifactUrl(a.url);
  return id ? `/api/v1/attachments/${id}${opts.download ? "?download=1" : ""}` : undefined;
}
