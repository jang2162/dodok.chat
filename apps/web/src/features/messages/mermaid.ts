type Mermaid = typeof import("mermaid").default;

export const MERMAID_MAX_CHARS = 20_000;

/**
 * 그리기 전에 막는 원문. Mermaid 는 그리는 동안 이 페이지의 문서에 요소를 만들므로, 완성된 SVG 를 `<img>` 에 가둬도
 * 그때 이미 바깥 주소로 요청이 나간다(CSP 의 img-src 는 https: 를 연다). 우리 설정을 덮는 길(지시문·머리 설정)도 막는다.
 * Mermaid 판을 올리면 그리는 코드가 주소를 받는 자리(`append("image")`·`new Image`)를 다시 찾아 이 목록과 맞춘다
 */
const UNSAFE = [
  /\bimg["']?\s*:/i, // 그림 노드 `A@{ img: "…" }`
  /(?:url|src|image-set)\s*\(/i, // style·classDef 의 CSS 값
  /@\s*import/i,
  /<\s*(?:img|image|picture|source|video|audio|track|iframe|object|embed|link|style|svg|use|input|body|table|t[dhr])\b/i,
  /%%\s*\{/, // `%%{init: …}%%`
  /^\s*---/, // 머리 설정
  // sequence 의 `properties A: {"icon": "<주소>"}` 는 그림을 받고, `details A: <id>` 는 이 문서의 요소를 읽는다
  /(?:^|[\r\n;])[^\S\r\n]*(?:properties|details)[^\S\r\n]+[^\s:][^\r\n:]*:/i,
];

const char = (digits: string, radix: number) => {
  const code = Number.parseInt(digits, radix);
  return code <= 0x10ffff ? String.fromCodePoint(code) : "";
};

/** Mermaid·YAML·CSS·HTML 이 나중에 풀 이스케이프를 미리 푼 꼴들 — `"\x69mg"`·`\75 rl(`·`&lt;img` 로 위 목록을 지나치지 못하게 */
function decodings(source: string): string[] {
  return [
    source,
    source.replace(
      /\\x([\da-fA-F]{2})|\\u([\da-fA-F]{4})|\\U([\da-fA-F]{8})|\\\r?\n\s*/g,
      (_, x?: string, u?: string, long?: string) => {
        const digits = x ?? u ?? long;
        return digits ? char(digits, 16) : "";
      },
    ),
    source.replace(/\\(?:([\da-f]{1,6})\s?|([^\r\n]))/gi, (_, hex?: string, plain?: string) =>
      hex ? char(hex, 16) : (plain ?? ""),
    ),
    source.replace(/[&#]#?(?:x([\da-f]+)|(\d+)|lt);/gi, (_, hex?: string, dec?: string) =>
      hex ? char(hex, 16) : dec ? char(dec, 10) : "<",
    ),
  ];
}

/** 그리면 안 되는 원문인가 — 외부 자원이나 설정을 실을 수 있거나 너무 길다 */
export function isUnsafeMermaid(source: string): boolean {
  if (source.length > MERMAID_MAX_CHARS) return true;
  return decodings(source).some((text) => UNSAFE.some((pattern) => pattern.test(text)));
}

export type MermaidRenderer = (source: string, dark: boolean) => Promise<string>; // SVG 글

/**
 * Mermaid 는 설정이 모듈 전역 하나라 테마가 다른 그림을 겹쳐 그리면 설정이 섞인다 — 그래서 한 줄로 세운다.
 * 불러오기 실패는 페이지 수명 동안 기억한다(codeHighlight.ts 와 같은 까닭). 위험한 원문은 불러오기 전에 거절한다
 */
export function createMermaidRenderer(load: () => Promise<Mermaid>): MermaidRenderer {
  let loaded: Promise<Mermaid> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let seq = 0;

  const draw = async (source: string, dark: boolean) => {
    const mermaid = await (loaded ??= load());
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      suppressErrorRendering: true,
      theme: dark ? "dark" : "default",
      // 글자 폭은 이 문서에서 재고 그림은 <img> 안에서 보인다 — 양쪽에 다 있는 시스템 글꼴이어야 글자가 상자를 넘지 않는다
      fontFamily: '-apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
    });
    // 재는 자리 — 글자를 재려면 문서에 붙어 있어야 한다. 화면과 스크롤에 영향이 없게 두고 늘 걷는다.
    // 폭은 본문 상한(64rem): 간트처럼 부모 폭에 맞춰 그리는 종류가 읽는다
    const stage = document.createElement("div");
    stage.setAttribute("aria-hidden", "true");
    stage.style.cssText =
      "position:fixed;top:0;left:0;width:1024px;height:0;overflow:hidden;visibility:hidden;pointer-events:none";
    document.body.append(stage);
    try {
      return (await mermaid.render(`mermaid-${++seq}`, source, stage)).svg;
    } finally {
      stage.remove();
    }
  };

  return (source, dark) => {
    if (isUnsafeMermaid(source)) return Promise.reject(new Error("그리지 않는 Mermaid 원문"));
    const result = tail.then(() => draw(source, dark));
    tail = result.catch(() => {});
    return result;
  };
}

/** 앱이 쓰는 하나 — 동적 import 라 다이어그램이 있는 글이 처음 그려질 때 받는다 */
export const renderMermaid = createMermaidRenderer(() => import("mermaid").then((m) => m.default));

export type MermaidImage = { blob: Blob; width: number; height: number };

/**
 * SVG 글 → `<img>` 로 보일 파일. Mermaid 의 결과는 HTML 로 직렬화한 글이라(`&nbsp;` 등) 그대로는 XML 이 깨질 수 있어 다시 쓴다.
 * 크기는 viewBox 에서 온다 — Mermaid 는 폭을 `100%` 로 적어 `<img>` 가 제 크기를 모른다
 */
export function mermaidImage(svg: string): MermaidImage {
  const root = new DOMParser().parseFromString(svg, "text/html").querySelector("svg");
  const [, , width = 0, height = 0] = (root?.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  if (!root || !(width > 0 && height > 0)) throw new Error("크기를 모르는 다이어그램");
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));
  return {
    blob: new Blob([new XMLSerializer().serializeToString(root)], { type: "image/svg+xml" }),
    width: Math.ceil(width),
    height: Math.ceil(height),
  };
}
