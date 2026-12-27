import type { DocumentFormat, DocumentRemoved } from "@dodok/shared";
import { marked } from "marked";
import {
  type DefaultTreeAdapterTypes as T,
  defaultTreeAdapter as A,
  html as H,
  parse,
  serialize,
} from "parse5";
import { cleanCss } from "./css";

/**
 * 믿지 않는 HTML 을 보여도 되는 것만 남긴 조각으로 바꾼다(문서 스펙 6.6 의 첫 울타리). 막을 것을 적지 않고 **남길 것을 적는다** —
 * 모르는 요소는 글만 남기고 벗기고, 모르는 속성은 지운다. 워커 스레드에서 돈다(cleaner.ts): 이 파일은 DB·설정을 import 하지 않는다.
 *
 * 규칙을 바꾸면 `CLEAN_VERSION` 을 올린다 — 옛 문서는 다음에 열 때 원문에서 다시 만든다
 */
export const CLEAN_VERSION = 1;
export const CLEAN_LIMITS = { elements: 50_000, depth: 500 } as const;

export type CleanDocument = {
  /** `<html lang>` */
  lang: string;
  /** `<meta name="dodok-style" content="none">` — 기본 모양을 끈다. 색 변수는 남는다 */
  plain: boolean;
  css: string;
  bodyAttrs: string;
  body: string;
};
/** `title` 은 글이 스스로 밝힌 이름(`<title>`, 없으면 첫 제목) — 파일로 만들 때 쓴다 */
export type CleanResult = { clean: CleanDocument; removed: DocumentRemoved; title?: string };

/** 보내는 사람이 고칠 수 있는 까닭 — 문구를 그대로 보인다 */
export class CleanError extends Error {
  override readonly name = "CleanError";
}

const words = (s: string): Set<string> => new Set(s.trim().split(/\s+/));

const HTML = words(`
  a abbr address article aside b bdi bdo blockquote br button caption cite code col colgroup dd del details dfn div dl dt em
  figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img input ins kbd label li main mark menu meter nav ol p pre
  progress q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr`);
/** 글도 남기지 않고 통째로 지우는 것 — 안의 글이 코드이거나, 다시 읽을 때 뜻이 달라지는 것 */
const DROP: Record<string, keyof DocumentRemoved> = {
  script: "script",
  iframe: "frame",
  frame: "frame",
  frameset: "frame",
  object: "frame",
  embed: "frame",
  applet: "frame",
  portal: "frame",
  fencedframe: "frame",
  video: "media",
  audio: "media",
  source: "media",
  track: "media",
  canvas: "media",
  select: "form",
  textarea: "form",
  math: "other",
  template: "other",
  noscript: "other",
  noembed: "other",
  noframes: "other",
  xmp: "other",
  plaintext: "other",
  foreignobject: "other",
  feimage: "image",
  animate: "other",
  animatetransform: "other",
  animatemotion: "other",
  set: "other",
  map: "other",
};
/** 세지 않고 지우는 것 — 문서를 쓸 때 흔히 붙는 머리 요소라 알릴 것이 없다 */
const SILENT = words("title base link meta head param");
const SVG = words(`
  svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textpath title desc lineargradient
  radialgradient stop clippath mask pattern marker image filter feblend fecolormatrix fecomponenttransfer fecomposite
  feconvolvematrix fediffuselighting fedisplacementmap fedistantlight fedropshadow feflood fefunca fefuncb fefuncg fefuncr
  fegaussianblur femerge femergenode femorphology feoffset fepointlight fespecularlighting fespotlight fetile feturbulence`);

const GLOBAL = /^(?:class|id|style|title|lang|dir|role|hidden|aria-[a-z]+|data-[a-z0-9_-]+)$/;
const ATTRS: Record<string, Set<string>> = {
  a: words("href"),
  img: words("src alt width height"),
  ol: words("start reversed type"),
  li: words("value"),
  td: words("colspan rowspan headers align"),
  th: words("colspan rowspan headers align scope abbr"),
  col: words("span"),
  colgroup: words("span"),
  time: words("datetime"),
  del: words("datetime"),
  ins: words("datetime"),
  details: words("open name"),
  input: words("type checked disabled name"),
  label: words("for"),
  meter: words("value min max low high optimum"),
  progress: words("value max"),
};
/** SVG 는 속성이 많다 — 이름 꼴로 받고, 주소를 담는 것은 따로 본다 */
const SVG_ATTR = /^(?!on)[a-z][a-z0-9-]*$/i;
const SVG_NEVER = words(
  "src href xlink base from to by values attributename begin end xml requiredextensions",
);
/** 보이는 글이 아니라 다른 요소를 가리키는 것 */
const SVG_REF = words("use textpath lineargradient radialgradient pattern filter");

const LINK = /^(?:https?:\/\/|mailto:)/i;
const RASTER = /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)[;,]/i;
const CHECKABLE = /^(?:checkbox|radio)$/i;

const isEl = (n: T.Node): n is T.Element => "tagName" in n;
const attr = (n: T.Element, name: string): string | undefined => n.attrs.find((a) => a.name === name)?.value;
const textOf = (n: T.Node): string =>
  A.isTextNode(n) ? n.value : "childNodes" in n ? n.childNodes.map(textOf).join("") : "";
const el = (tag: string, attrs: Record<string, string> = {}): T.Element =>
  A.createElement(
    tag,
    H.NS.HTML,
    Object.entries(attrs).map(([name, value]) => ({ name, value })),
  );
const hasClass = (n: T.Node, name: string): boolean =>
  isEl(n) && (attr(n, "class") ?? "").split(/\s+/).includes(name);
/** 브라우저는 주소의 앞뒤 제어 문자와 빈칸, 가운데의 탭과 줄바꿈을 버리고 읽는다 */
// oxlint-disable-next-line no-control-regex -- 브라우저가 버리는 글자 그대로다
const address = (v: string): string => v.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$|[\t\n\r]/g, "");

// 닫지 않아도 되는 것은 깊이로 세지 않는다
const FLAT = words(
  "area base br col embed hr img input link meta source track wbr p li dt dd tr td th tbody thead tfoot option html head body",
);
/** parse5 는 겹친 깊이의 제곱으로 느려진다(겹친 div 5만 개에 30초) — 읽기 전에 세어 바로 거절한다 */
export function tooDeep(source: string): boolean {
  let depth = 0;
  for (const [, close, tag] of source.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/g)) {
    if (FLAT.has(tag!.toLowerCase())) continue;
    depth = close ? Math.max(0, depth - 1) : depth + 1;
    if (depth > CLEAN_LIMITS.depth) return true;
  }
  return false;
}
const DEEP = "문서의 요소가 너무 깊게 겹쳤습니다. 구조를 단순하게 바꾸세요";
const MANY = `문서의 요소가 ${CLEAN_LIMITS.elements.toLocaleString("en-US")}개를 넘습니다. 문서를 나누세요`;

type State = {
  removed: DocumentRemoved;
  elements: number;
  headings: { id: string; text: string }[];
  tocs: T.Element[];
  uses: { node: T.Element; target: string }[];
  byId: Map<string, T.Element>;
  styles: string[];
  plain: boolean;
};

const count = (s: State, kind: keyof DocumentRemoved, n = 1): void => {
  if (n > 0) s.removed[kind] = (s.removed[kind] ?? 0) + n;
};

function cleanStyle(s: State, value: string): string {
  const { css, removed } = cleanCss(value);
  count(s, "css", removed);
  return css.trim();
}

function htmlAttrs(node: T.Element, tag: string, s: State): void {
  const own = ATTRS[tag];
  node.attrs = node.attrs.flatMap((a) => {
    const name = a.name.toLowerCase();
    if (a.prefix) return [];
    if (name.startsWith("on")) {
      count(s, "script");
      return [];
    }
    // 표의 상자처럼 글쇠로 밀 자리만 — 큰 수는 초점의 차례를 흩는다
    if (name === "tabindex") return a.value === "0" ? [{ name, value: "0" }] : [];
    if (!GLOBAL.test(name) && !own?.has(name)) return [];
    if (name === "style") {
      const value = cleanStyle(s, a.value);
      return value === "" ? [] : [{ name, value }];
    }
    return [{ name, value: a.value }];
  });
  if (tag === "a") {
    const href = address(attr(node, "href") ?? "");
    node.attrs = node.attrs.filter((a) => a.name !== "href");
    if (href.startsWith("#")) node.attrs.push({ name: "href", value: href });
    else if (LINK.test(href))
      node.attrs.push(
        { name: "href", value: href },
        { name: "target", value: "_blank" },
        { name: "rel", value: "noopener noreferrer" },
      );
    else if (/^[a-z][a-z0-9+.-]*:/i.test(href)) count(s, "script");
  }
  if (tag === "button") node.attrs.push({ name: "type", value: "button" });
}

function svgAttrs(node: T.Element, tag: string, s: State): void {
  node.attrs = node.attrs.flatMap((a) => {
    const name = a.name.toLowerCase();
    if (name.startsWith("on")) {
      count(s, "script");
      return [];
    }
    if (name === "href" && (a.prefix === undefined || a.prefix === "" || a.prefix === "xlink")) {
      const value = address(a.value);
      if (tag === "image" && RASTER.test(value)) return [{ name: "href", value }];
      if (SVG_REF.has(tag) && value.startsWith("#")) return [{ name: "href", value }];
      count(s, "image");
      return [];
    }
    if (a.prefix) return [];
    // `xmlns` 는 HTML 안에서 뜻이 없다. 브라우저가 스스로 정한다
    if (name === "xmlns" || SVG_NEVER.has(name) || !SVG_ATTR.test(name)) return [];
    if (name === "style" || /[\\(]/.test(a.value)) {
      const value = cleanStyle(s, a.value);
      return value === "" ? [] : [{ name: a.name, value }];
    }
    return [{ name: a.name, value: a.value }];
  });
}

/** 부모에서 떼어 내고 자식을 그 자리에 올린다 */
function unwrap(parent: T.ParentNode, node: T.Element): T.ChildNode[] {
  const kids = node.childNodes.slice();
  for (const kid of kids) {
    A.detachNode(kid);
    A.insertBefore(parent, kid, node);
  }
  A.detachNode(node);
  return kids;
}

function walk(parent: T.ParentNode, s: State, svg: boolean, depth: number): void {
  if (depth > CLEAN_LIMITS.depth) throw new CleanError(DEEP);
  const queue = parent.childNodes.slice();
  for (let node = queue.shift(); node !== undefined; node = queue.shift()) {
    if (A.isTextNode(node)) continue;
    if (!isEl(node)) {
      A.detachNode(node); // 주석, doctype
      continue;
    }
    if (++s.elements > CLEAN_LIMITS.elements) throw new CleanError(MANY);
    const tag = node.tagName.toLowerCase();
    const inSvg = node.namespaceURI === H.NS.SVG;
    if (tag === "style") {
      // SVG 안의 <style> 도 문서 전체에 걸린다 — 바깥으로 옮겨 한 번에 정리한다. 글자만 본다(자식 요소는 다시 읽을 때 달라지는 길이다)
      const css = node.childNodes.map((c) => (A.isTextNode(c) ? c.value : "")).join("");
      const media = attr(node, "media")?.trim() ?? "";
      if (media === "") s.styles.push(css);
      else if (/^[\w\s(),:.-]+$/.test(media)) s.styles.push(`@media ${media}{${css}\n}`);
      A.detachNode(node);
      continue;
    }
    if (tag === "meta" && attr(node, "name") === "dodok-style" && attr(node, "content") === "none")
      s.plain = true;
    const dropped = DROP[tag];
    // 이름 공간이 섞인 자리(HTML 안에 있어야 할 것이 SVG 안에, 또는 그 반대)는 읽는 쪽마다 다르게 본다
    const allowed = inSvg ? SVG.has(tag) : node.namespaceURI === H.NS.HTML && HTML.has(tag);
    if (dropped !== undefined || (SILENT.has(tag) && !allowed)) {
      if (dropped !== undefined) count(s, dropped);
      A.detachNode(node);
      continue;
    }
    if (inSvg !== svg && tag !== "svg") {
      count(s, "other");
      A.detachNode(node);
      continue;
    }
    if (!allowed) {
      if (tag === "form") count(s, "form");
      queue.unshift(...unwrap(parent, node));
      continue;
    }
    if (inSvg) {
      svgAttrs(node, tag, s);
      if (tag === "title" || tag === "desc") {
        // 이 둘의 안쪽은 다시 HTML 로 읽힌다 — 글만 남긴다
        const text = textOf(node);
        node.childNodes = [];
        A.insertText(node, text);
        continue;
      }
      if (tag === "use") s.uses.push({ node, target: (attr(node, "href") ?? "").slice(1) });
      if (tag === "image" && attr(node, "href") === undefined) {
        A.detachNode(node);
        continue;
      }
    } else {
      if (tag === "input" && !CHECKABLE.test(attr(node, "type") ?? "")) {
        count(s, "form");
        A.detachNode(node);
        continue;
      }
      if (tag === "img") {
        const src = address(attr(node, "src") ?? "");
        if (!RASTER.test(src)) {
          const alt = attr(node, "alt")?.trim() || "이미지";
          const outside = /^(?:https?:)?\/\//i.test(src);
          const to = src.startsWith("//") ? `https:${src}` : src;
          const box = outside
            ? el("a", { href: to, target: "_blank", rel: "noopener noreferrer", class: "external-image" })
            : el("span", { class: "external-image" });
          A.insertText(box, outside ? `${alt} (외부 이미지 열기)` : `${alt} (이미지 없음)`);
          A.insertBefore(parent, box, node);
          A.detachNode(node);
          count(s, "image");
          continue;
        }
        node.attrs.find((a) => a.name === "src")!.value = src;
      }
      htmlAttrs(node, tag, s);
      if (tag === "h2" || tag === "h3") nameHeading(node, tag, s);
      if (tag === "nav" && hasClass(node, "toc") && textOf(node).trim() === "") s.tocs.push(node);
      if (tag === "table" && !(isEl(parent as T.Node) && hasClass(parent as T.Node, "table"))) {
        // 넓은 표는 표만 옆으로 민다 — 글쇠로도 밀 수 있게 초점을 받는다
        const wrap = el("div", { class: hasClass(node, "wide") ? "table wide" : "table", tabindex: "0" });
        A.insertBefore(parent, wrap, node);
        A.detachNode(node);
        A.appendChild(wrap, node);
      }
    }
    const id = attr(node, "id");
    if (id !== undefined && !s.byId.has(id)) s.byId.set(id, node);
    walk(node, s, inSvg, depth + 1);
  }
}

function nameHeading(node: T.Element, tag: string, s: State): void {
  const text = textOf(node).trim();
  let id = attr(node, "id");
  if (!id) {
    const base =
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "section";
    id = base;
    for (let i = 2; s.byId.has(id); i++) id = `${base}-${i}`;
    node.attrs.push({ name: "id", value: id });
  }
  if (tag === "h2" && text !== "") s.headings.push({ id, text });
}

/** `<use>` 가 `<use>` 를 품은 것을 가리키면 지운다 — 몇 줄로 요소 수억 개를 그리게 할 수 있다 */
function breakUseBombs(s: State): void {
  const holdsUse = (n: T.Node): boolean =>
    isEl(n) && (n.tagName === "use" || n.childNodes.some((c) => holdsUse(c)));
  for (const { node, target } of s.uses) {
    const to = s.byId.get(target);
    if (to && holdsUse(to)) {
      count(s, "other");
      A.detachNode(node);
    }
  }
}

function fillToc(s: State): void {
  for (const nav of s.tocs) {
    if (s.headings.length < 2) {
      A.detachNode(nav);
      continue;
    }
    const ol = el("ol");
    for (const h of s.headings) {
      const li = el("li");
      const a = el("a", { href: `#${h.id}` });
      A.insertText(a, h.text);
      A.appendChild(li, a);
      A.appendChild(ol, li);
    }
    nav.childNodes = [];
    A.appendChild(nav, ol);
    if (attr(nav, "aria-label") === undefined) nav.attrs.push({ name: "aria-label", value: "목차" });
  }
}

const esc = (v: string): string =>
  v.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

function ownTitle(head: T.Element | undefined, body: T.Element | undefined): string | undefined {
  const named = head?.childNodes.find((n) => isEl(n) && n.tagName === "title");
  const first = (n: T.Node): T.Element | undefined => {
    if (isEl(n) && n.tagName === "h1") return n;
    if (!("childNodes" in n)) return undefined;
    for (const kid of n.childNodes) {
      const found = first(kid);
      if (found) return found;
    }
    return undefined;
  };
  for (const n of [named, body && first(body)]) {
    const text = n ? textOf(n).replace(/\s+/g, " ").trim() : "";
    if (text !== "") return text;
  }
  return undefined;
}

function once(html: string): CleanResult {
  if (tooDeep(html)) throw new CleanError(DEEP);
  const doc = parse(html);
  const root = doc.childNodes.find((n): n is T.Element => isEl(n) && n.tagName === "html")!;
  const part = (name: string) => root.childNodes.find((n): n is T.Element => isEl(n) && n.tagName === name);
  const s: State = {
    removed: {},
    elements: 0,
    headings: [],
    tocs: [],
    uses: [],
    byId: new Map(),
    styles: [],
    plain: false,
  };
  const head = part("head");
  const title = ownTitle(head, part("body"));
  if (head) walk(head, s, false, 0);
  const frameset = part("frameset");
  if (frameset) count(s, "frame");
  const body = part("body");
  let bodyAttrs = "";
  if (body) {
    walk(body, s, false, 0);
    breakUseBombs(s);
    fillToc(s);
    htmlAttrs(body, "body", s);
    bodyAttrs = body.attrs
      .filter((a) => a.name === "class" || a.name === "style")
      .map((a) => ` ${a.name}="${esc(a.value)}"`)
      .join("");
  }
  const css = s.styles
    .map((x) => cleanStyle(s, x))
    .filter(Boolean)
    .join("\n");
  const lang = attr(root, "lang") ?? "";
  return {
    clean: {
      lang: /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(lang) ? lang : "ko",
      plain: s.plain,
      css,
      bodyAttrs,
      body: body ? serialize(body) : "",
    },
    removed: s.removed,
    ...(title === undefined ? {} : { title }),
  };
}

export function cleanDocument(source: string, format: DocumentFormat): CleanResult {
  const html = format === "markdown" ? marked.parse(source, { async: false, gfm: true }) : source;
  const first = once(html);
  // 정리한 것을 브라우저처럼 다시 읽어 한 번 더 정리한다. 같아질 때까지 — 다시 읽을 때 뜻이 달라지는 글(mXSS)은 여기서 달라진다
  let body = first.clean.body;
  for (let i = 0; i < 4; i++) {
    const again = once(`<!doctype html><html><body>${body}</body></html>`).clean;
    if (again.body === body && again.css === "") return { ...first, clean: { ...first.clean, body } };
    body = again.body;
  }
  throw new CleanError("문서의 구조를 정리하지 못했습니다. HTML을 단순하게 수정하세요");
}
