import { escapeHtml } from "./page";
import { TOKENS } from "./style";

/**
 * 링크로 공개한 문서의 껍데기(`/p/<토큰>`) — 앱의 코드를 싣지 않고 쿠키를 보지 않는다. 문서는 안쪽 틀에 갇히고, 이름과 기간과 안내는 틀
 * 밖에 있어 문서가 흉내 내거나 가릴 수 없다
 */
export const PUBLIC_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  // 중지하거나 기간이 지난 것이 뒤로 가기나 중간 캐시에서 다시 보이지 않게
  "cache-control": "no-store",
};

const STYLE = `${TOKENS}html,body{margin:0}body{display:flex;flex-direction:column;height:100dvh;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;word-break:keep-all}header{display:flex;gap:12px;align-items:center;padding:10px 16px;border-bottom:1px solid var(--border)}header b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}header span,footer{color:var(--muted);font-size:12px}header span{white-space:nowrap}iframe{flex:1;border:0;width:100%;min-height:0}footer{padding:8px 16px;border-top:1px solid var(--border);text-align:center}main{margin:auto;padding:24px;max-width:26rem;text-align:center}h1{font-size:20px;margin:0 0 8px}main p{color:var(--muted);margin:0}`;

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;

export function publicPage(d: { title: string; expiresAt: Date; timeZone: string; src: string }): string {
  const until = new Intl.DateTimeFormat("ko-KR", {
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: d.timeZone,
  }).format(d.expiresAt);
  const title = escapeHtml(d.title);
  return page(
    d.title,
    `<header><b><bdi>${title}</bdi></b><span>${until}까지 공개</span></header><iframe title="${title}" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" src="${escapeHtml(d.src)}"></iframe><footer>dodok 사용자가 공유한 문서입니다. 비밀번호나 카드 번호를 입력하지 마세요.</footer>`,
  );
}

/** 만료, 중지, 틀린 주소, 보관한 채널, 지운 문서가 모두 이 쪽이다 — 어느 것인지 알리지 않는다 */
export const GONE_PAGE = page(
  "문서를 열 수 없습니다",
  "<main><h1>문서를 열 수 없습니다</h1><p>링크가 만료됐거나 공개가 중지됐습니다. 링크를 보낸 사람에게 문의하세요.</p></main>",
);
