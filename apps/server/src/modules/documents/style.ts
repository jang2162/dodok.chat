/**
 * 문서의 기본 모양. 값은 `@develma/ui` 의 토큰에 웹의 theme/brand.css 를 얹은 것다 — 색을 바꾸면 여기도 바꾼다.
 * 모두 `@layer dodok` 안에 있어 문서가 쓴 `<style>` 이 늘 이긴다. 글꼴은 시스템 것만 쓴다 — 바깥 글꼴은 받지 않는다
 */
const LIGHT = `color-scheme:light;--bg:#fdfdfc;--sunken:#f4f3f2;--card:#fdfdfc;--border:#d6d5d4;--fg:#1f1f1f;--muted:#5b5b5a;--accent:#a86400;--accent-text:#864f00;--accent-soft:#fbe3cd;
--info-soft:#e2f3ff;--info:#006292;--good-soft:#e3f6e6;--good:#006b2e;--warn-soft:#fbeeda;--warn:#7b5600;--bad-soft:#ffebe9;--bad:#9d3533;
--c1:#b56a00;--c2:#3d6fd1;--c3:#6d7f1f;--c4:#b0479a;`;
const DARK = `color-scheme:dark;--bg:#1b1917;--sunken:#141210;--card:#272523;--border:#43413e;--fg:#ecebea;--muted:#b3b1ae;--accent:#d08a0a;--accent-text:#f0b056;--accent-soft:#503815;
--info-soft:#163347;--info:#76c7ff;--good-soft:#1c3723;--good:#75d78d;--warn-soft:#3e2d10;--warn:#e0b771;--bad-soft:#462623;--bad:#ffa098;
--c1:#cf860a;--c2:#5b8ff0;--c3:#869a33;--c4:#cf68b8;`;

export const TOKENS = `:root{${LIGHT}
--font:system-ui,-apple-system,"Apple SD Gothic Neo","Segoe UI","Malgun Gothic","Noto Sans KR",sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
--text:16px;--measure:44rem;--wide:64rem;--radius:8px}
@media screen and (prefers-color-scheme:dark){:root{${DARK}}}`;

export const BASE = `
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;font-size:var(--text)}
html{background:var(--bg);color:var(--fg)}
body{margin:0 auto;max-width:calc(var(--measure) + 2*var(--pad));padding:clamp(1.25rem,4vw,3rem) var(--pad) 4rem;font:1rem/1.7 var(--font);word-break:keep-all;overflow-wrap:anywhere;--pad:clamp(1rem,4vw,2.5rem)}
body:has(.wide,.cards,.gallery){max-width:calc(var(--wide) + 2*var(--pad))}
:is(body,main,article,section)>:not(.wide,.cards,.gallery,main,article,section,h1,h2){max-width:var(--measure)}
h1,h2,h3,h4{line-height:1.35;margin:1.9em 0 .6em;text-wrap:balance;font-weight:700;scroll-margin-top:1rem}
h1{font-size:clamp(1.6rem,1.3rem + 1.4vw,2.1rem);margin-top:0;letter-spacing:-.01em}h2{font-size:1.375rem;padding-top:1em;border-top:1px solid var(--border)}h3{font-size:1.125rem}h4{font-size:1rem}
header{margin-bottom:1rem}header p,.lead{color:var(--muted);font-size:1.0625rem}
h1+p.meta,.meta{color:var(--muted);font-size:.875rem;margin-top:0}
p,ul,ol,dl,pre,blockquote,figure,details,.table,.note,.cards,.gallery{margin:0 0 1.1em}
li{margin:.3em 0}ul,ol{padding-left:1.4em}li>:is(ul,ol){margin:.3em 0}li:has(>input[type=checkbox]){list-style:none;margin-left:-1.3em}
a{color:var(--accent-text);text-underline-offset:.2em}a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
strong{font-weight:700}small{font-size:.875rem;color:var(--muted)}hr{border:0;border-top:1px solid var(--border);margin:2.5em 0}
mark{background:var(--warn-soft);color:inherit;padding:0 .2em;border-radius:3px}
code,kbd,samp{font-family:var(--mono);font-size:.9em}:not(pre)>code,kbd{background:var(--sunken);border:1px solid var(--border);border-radius:4px;padding:.1em .35em}
pre{background:var(--sunken);border:1px solid var(--border);border-radius:var(--radius);padding:.9rem 1rem;overflow-x:auto;font-size:.875rem;line-height:1.6;word-break:normal;overflow-wrap:normal}
blockquote{margin-left:0;margin-right:0;padding:.1em 0 .1em 1rem;border-left:3px solid var(--border);color:var(--muted)}blockquote>:last-child{margin-bottom:0}
img,svg,video{max-width:100%;height:auto}figure{margin-left:0;margin-right:0}figure img,figure>svg{display:block;width:100%;border-radius:var(--radius)}figure img{border:1px solid var(--border)}
figcaption,caption{color:var(--muted);font-size:.875rem;line-height:1.5;text-align:left}figcaption{margin-top:.5rem}caption{padding:0 0 .5rem}
.table{overflow-x:auto;-webkit-overflow-scrolling:touch}table{overflow-wrap:break-word;border-collapse:collapse;width:100%;font-size:.9375rem;line-height:1.5;font-variant-numeric:tabular-nums}
th,td{padding:.55rem .75rem;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}td:not(.num,[align=right]){min-width:5.5em}th{font-weight:600;white-space:nowrap}thead th{color:var(--muted);font-size:.8125rem;border-bottom-color:var(--muted);vertical-align:bottom}
:is(th,td).num,:is(th,td)[align=right]{text-align:right;white-space:nowrap}tfoot td,tfoot th,tr.total>*{font-weight:700;border-top:1px solid var(--muted)}
.cards{display:grid;gap:.75rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))}.card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:1rem}.card>:last-child{margin-bottom:0}.card>:is(h2,h3,h4):first-child{margin-top:0;padding-top:0;border:0}
.cards:has(.stat){grid-template-columns:repeat(auto-fit,minmax(min(100%,9.5rem),1fr))}.cards:not(:has(.stat)){grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))}
.stat{display:flex;flex-direction:column;gap:.1rem}.stat b{font-size:1.625rem;line-height:1.25;letter-spacing:-.01em}.stat span{color:var(--muted);font-size:.875rem}.up{color:var(--good)!important}.down{color:var(--bad)!important}
.note{border-radius:var(--radius);padding:.8rem 1rem;background:var(--info-soft)}.note>:last-child{margin-bottom:0}.note strong:first-child{color:var(--info)}
.note.good{background:var(--good-soft)}.note.good strong:first-child{color:var(--good)}.note.warn{background:var(--warn-soft)}.note.warn strong:first-child{color:var(--warn)}.note.bad{background:var(--bad-soft)}.note.bad strong:first-child{color:var(--bad)}
.badge{display:inline-block;border-radius:999px;padding:.05rem .55rem;font-size:.8125rem;font-weight:600;background:var(--accent-soft);color:var(--accent-text);white-space:nowrap}.badge.good{background:var(--good-soft);color:var(--good)}.badge.warn{background:var(--warn-soft);color:var(--warn)}.badge.bad{background:var(--bad-soft);color:var(--bad)}
.gallery{display:grid;gap:1.25rem 1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr))}.gallery figure{margin:0}
.bars{list-style:none;padding:0;display:grid;gap:.6rem}.bars li{margin:0;display:grid;grid-template-columns:minmax(5rem,9rem) 1fr auto;gap:.25rem .75rem;align-items:center;font-size:.9375rem}.bars li>i{display:block;height:.9rem;width:calc(var(--v,0)*1%);min-width:2px;background:var(--c1);border-radius:0 4px 4px 0}.bars li>b{font-variant-numeric:tabular-nums;font-weight:600}
@media(max-width:480px){.bars li{grid-template-columns:1fr auto}.bars li>i{grid-column:1/-1;grid-row:2}}
.legend{display:flex;flex-wrap:wrap;gap:.25rem 1rem;list-style:none;padding:0;font-size:.875rem;color:var(--muted)}.legend li{margin:0}.legend li::before{content:"";display:inline-block;width:.7rem;height:.7rem;border-radius:2px;margin-right:.4rem;background:var(--c,var(--c1))}
figure>svg{max-width:48rem}@media(max-width:600px){figure:has(>svg){overflow-x:auto}figure>svg{width:34rem;max-width:none}figcaption{position:sticky;left:0}}
figure>svg text{font-family:var(--font);fill:var(--muted);font-size:12px}figure>svg .grid{stroke:var(--border)}
details{border:1px solid var(--border);border-radius:var(--radius);padding:.6rem 1rem}summary{cursor:pointer;font-weight:600}details[open]>summary{margin-bottom:.6rem}details>:last-child{margin-bottom:0}
.toc{border:1px solid var(--border);border-radius:var(--radius);padding:.8rem 1rem;font-size:.9375rem;margin-bottom:1.5em}.toc ol{margin:0;padding-left:1.3em}.toc a{text-decoration:none}
.external-image{color:var(--muted);font-size:.875rem}
@media print{@page{margin:16mm}body{max-width:none;padding:0;font-size:10.5pt}h1,h2,h3,h4{break-after:avoid}figure,.card,.note,tr,pre,.bars{break-inside:avoid}thead{display:table-header-group}tfoot{display:table-row-group}.bars i,.note,.badge,.legend li::before,pre,mark{print-color-adjust:exact;-webkit-print-color-adjust:exact}.table{overflow:visible}pre{white-space:pre-wrap}.toc{display:none}a[href^=http]::after{content:" (" attr(href) ")";font-size:.8em;color:var(--muted)}}
`;
