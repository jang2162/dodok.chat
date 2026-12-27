import type { CleanDocument } from "./clean";
import { DOCUMENT_CSP, escapeHtml } from "./page";
import { SCOPED, scopeCss } from "./scope-css";
import { BASE, TOKENS } from "./style";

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

const STYLE = `${TOKENS}html,body{margin:0}body{display:flex;flex-direction:column;height:100dvh;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;word-break:keep-all}header{display:flex;gap:12px;align-items:center;padding:10px 16px;border-bottom:1px solid var(--border)}header b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}header span,footer{color:var(--muted);font-size:12px}header span,header a{white-space:nowrap}header a{color:var(--accent-text);font-size:12px}@media(max-width:480px){header{flex-wrap:wrap;gap:2px 12px}header b{flex-basis:100%}}iframe{flex:1;border:0;width:100%;min-height:0}footer{padding:8px 16px;border-top:1px solid var(--border);text-align:center}main{margin:auto;padding:24px;max-width:26rem;text-align:center}h1{font-size:20px;margin:0 0 8px}main p{color:var(--muted);margin:0}`;

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;

type Shared = { title: string; expiresAt: Date; timeZone: string };
const NOTICE = "dodok 사용자가 공유한 문서입니다. 비밀번호나 카드 번호를 입력하지 마세요.";
const untilOf = (d: Shared): string =>
  new Intl.DateTimeFormat("ko-KR", {
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: d.timeZone,
  }).format(d.expiresAt);

export function publicPage(d: Shared & { path: string }): string {
  const title = escapeHtml(d.title);
  const path = escapeHtml(d.path);
  return page(
    d.title,
    `<header><b><bdi>${title}</bdi></b><span>${untilOf(d)}까지 공개</span><a href="${path}/print" target="_blank" rel="noopener noreferrer">인쇄용으로 열기</a></header><iframe title="${title}" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" src="${path}/content"></iframe><footer>${NOTICE}</footer>`,
  );
}

/**
 * 인쇄용 — 틀 안의 문서는 보이는 만큼만 인쇄되므로 문서를 안내와 한 장에 그린다. 문서는 스크립트 없이 열리는 닫힌 shadow DOM 안에 있어 그
 * CSS 가 밖의 안내에 닿지 못하고, 감싼 상자가 밖으로 넘치는 것(고정 위치, 음수 여백, 변형)을 자른다. 안내의 글꼴은 이름이 아니라 종류로
 * 고른다 — `@font-face` 로 바꿔 끼울 수 없게. 응답의 CSP 는 틀 안의 문서와 같다
 */
export function publicPrintPage(d: Shared, doc: CleanDocument): string {
  const base = scopeCss(`${TOKENS}${doc.plain ? "" : BASE}`);
  const css = `@layer dodok{${SCOPED.html},${SCOPED.body}{display:block}${base}}`;
  const own = doc.css === "" ? "" : `<style>${scopeCss(doc.css)}</style>`;
  const frame =
    "html,body{margin:0;background:#fff;color:#222}#notice{font:12px/1.5 system-ui,sans-serif;padding:8px 16px;border-bottom:1px solid #999}#notice b,#notice span{display:block}@media screen and (prefers-color-scheme:dark){html,body{background:#1b1917;color:#ecebea}#notice{border-color:#43413e}}#document{position:relative;isolation:isolate;contain:layout paint;overflow:clip}@page{margin:16mm}@media print{#notice{padding:0 0 8px;margin:0 0 16px}}";
  return `<!doctype html><html lang="${escapeHtml(doc.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escapeHtml(d.title)}</title><style>${frame}</style></head><body><div id="notice"><b><bdi>${escapeHtml(d.title)}</bdi></b><span>${untilOf(d)}까지 공개. ${NOTICE}</span></div><div id="document"><div><template shadowrootmode="closed"><style>${css}</style>${own}<${SCOPED.html}><${SCOPED.body}${doc.bodyAttrs}>${doc.body}</${SCOPED.body}></${SCOPED.html}></template></div></div></body></html>`;
}
export const PUBLIC_PRINT_HEADERS: Readonly<Record<string, string>> = {
  ...PUBLIC_HEADERS,
  "content-security-policy": DOCUMENT_CSP.replace("frame-ancestors 'self'", "frame-ancestors 'none'"),
};

/** 만료, 중지, 틀린 주소, 보관한 채널, 지운 문서가 모두 이 쪽이다 — 어느 것인지 알리지 않는다 */
export const GONE_PAGE = page(
  "문서를 열 수 없습니다",
  "<main><h1>문서를 열 수 없습니다</h1><p>링크가 만료됐거나 공개가 중지됐습니다. 링크를 보낸 사람에게 문의하세요.</p></main>",
);
