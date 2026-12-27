import { createHash } from "node:crypto";
import type { CleanDocument } from "./clean";
import { BASE, TOKENS } from "./style";

/**
 * 문서 응답의 CSP(문서 스펙 6.6 의 둘째 울타리) — 혼자서도 스크립트, 폼, 바깥 요청을 막고 출처를 떼어 낸다. 첨부 응답의 값과 앱의 CSP 는
 * 이것과 따로다. `sandbox` 에 `allow-scripts` 나 `allow-same-origin` 을 더하지 않는다
 */
export const DOCUMENT_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
  "sandbox allow-popups allow-popups-to-escape-sandbox",
].join("; ");

export const DOCUMENT_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": DOCUMENT_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // 링크의 이름을 미리 풀어 보는 것도 바깥에 나가는 요청이다
  "x-dns-prefetch-control": "off",
  "cross-origin-resource-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
  // 볼 때마다 권한을 다시 본다 — 바뀌지 않았으면 304
  "cache-control": "private, no-cache",
};

export const escapeHtml = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** 정리한 조각에 기본 모양을 붙여 문서 한 장으로. 모양은 볼 때 붙인다 — 고치면 옛 문서도 함께 좋아진다 */
export function documentPage(title: string, d: CleanDocument): string {
  const base = `<style>@layer dodok{${TOKENS}${d.plain ? "" : BASE}}</style>`;
  const own = d.css === "" ? "" : `<style>${d.css}</style>`;
  return `<!doctype html><html lang="${escapeHtml(d.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>${base}${own}</head><body${d.bodyAttrs}>${d.body}</body></html>`;
}

const PAGE_VERSION = createHash("sha256")
  .update(documentPage("", { lang: "ko", plain: false, css: "", bodyAttrs: "", body: "" }))
  .digest("hex")
  .slice(0, 12);
export const documentEtag = (cleanSha: string, title: string): string =>
  `"${cleanSha.slice(0, 24)}-${createHash("sha256").update(title).digest("hex").slice(0, 8)}-${PAGE_VERSION}"`;
