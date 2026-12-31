import { type DefaultTreeAdapterTypes as T, parse } from "parse5";
import { describe, expect, it } from "vitest";
import { messageTitle } from "../src/modules/documents/message-source";
import { CLEAN_LIMITS, CleanError, cleanDocument, tooDeep } from "../src/modules/documents/clean";
import { cleanCss } from "../src/modules/documents/css";
import { badHtml } from "./helpers/bad-html";

const clean = (html: string) => cleanDocument(html, "html");
const body = (html: string) => clean(html).clean.body;
const X = "https://evil.example";

type Elem = T.Element;
function elements(node: T.Node): Elem[] {
  const own = "tagName" in node ? [node] : [];
  const kids = "childNodes" in node ? node.childNodes : [];
  return [...own, ...kids.flatMap(elements)];
}

/** 브라우저처럼 다시 읽어, 저절로 요청을 내거나 코드를 돌릴 수 있는 것이 하나도 없는지 — 정리 규칙과 따로 적은 검사다 */
function danger({ clean: c }: ReturnType<typeof clean>): string[] {
  const out: string[] = [];
  const css = (where: string, text: string) => {
    // 이스케이프를 푼 꼴로도 본다
    const plain = text
      .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/\\/g, "");
    // 주소를 읽는 함수 안의 것만 — 변수나 content 의 글자에 남은 주소는 아무 데도 가지 않는다
    if (
      /(?:^|[^\w-])(?:url|src|image|(?:-webkit-)?(?:image-set|cross-fade))\([^)]*evil\.example/i.test(plain)
    )
      out.push(`${where}: ${text}`);
    if (/(?:url|src|image|image-set|cross-fade)\([^;}]*(?:var|attr|env)\(/i.test(plain))
      out.push(`${where}: ${text}`);
    if (/@import|@namespace/i.test(plain)) out.push(`${where}: ${text}`);
  };
  css("css", c.css);
  if (/<\/style/i.test(c.css)) out.push("css 가 요소를 닫는다");
  for (const e of elements(parse(`<!doctype html><body${c.bodyAttrs}>${c.body}</body>`))) {
    if (
      /^(script|style|link|meta|base|iframe|frame|object|embed|applet|form|template|noscript|math|video|audio|source|textarea|select|foreignobject|animate|set|feimage)$/i.test(
        e.tagName,
      )
    )
      out.push(`<${e.tagName}>`);
    for (const a of e.attrs) {
      if (/^on/i.test(a.name)) out.push(`${e.tagName} ${a.name}`);
      if (
        /^(srcset|srcdoc|action|formaction|ping|poster|background|data|attributionsrc|is|slot|part|nonce)$/i.test(
          a.name,
        )
      )
        out.push(`${e.tagName} ${a.name}`);
      if (a.name === "src" && !a.value.startsWith("data:image/")) out.push(`src=${a.value}`);
      if (a.name === "href" && e.tagName === "a" && !/^(https?:\/\/|mailto:|#)/.test(a.value))
        out.push(`href=${a.value}`);
      if (a.name === "href" && e.tagName !== "a" && !/^(#|data:image\/)/.test(a.value))
        out.push(`${e.tagName} href=${a.value}`);
      if (a.name === "target" && a.value !== "_blank") out.push(`target=${a.value}`);
      // 이미지로 그리는 data: 안의 SVG 는 바깥 것을 받지도 코드를 돌리지도 않는다(브라우저 확인에서 본다)
      if (a.name !== "src" && (a.name === "style" || a.value.includes("("))) css(a.name, a.value);
    }
    if (
      e.tagName === "a" &&
      e.attrs.some((a) => a.name === "target") &&
      !e.attrs.some((a) => a.name === "rel" && a.value === "noopener noreferrer")
    )
      out.push("rel 없는 새 창");
  }
  return out;
}

describe("나쁜 HTML 묶음", () => {
  const cases = badHtml(X);
  it("묶음이 비어 있지 않다", () => expect(cases.length).toBeGreaterThan(50));
  it.each(cases)("$name", ({ html }) => {
    const result = clean(html);
    expect(danger(result)).toEqual([]);
  });
  it("모두 이어 붙여도 같다", () => {
    expect(danger(clean(cases.map((c) => c.html).join("\n<p>·</p>\n")))).toEqual([]);
  });
  it("검사 자체가 잡는다 — 정리하지 않은 묶음은 거의 다 걸린다", () => {
    const caught = cases.filter(
      ({ html }) =>
        danger({ clean: { lang: "ko", plain: false, css: "", bodyAttrs: "", body: html }, removed: {} })
          .length > 0,
    );
    expect(caught.length).toBeGreaterThan(cases.length * 0.85);
  });
});

describe("정리", () => {
  it.each([
    ["글은 남기고 모르는 요소만 벗긴다", "<x-card><b>a</b></x-card><font color=red>b</font>", "<b>a</b>b"],
    ["폼은 벗기고 칸은 지운다", "<form><p>a</p><input name=q></form>", "<p>a</p>"],
    [
      "체크 상자는 남는다",
      '<input type="checkbox" checked disabled>',
      '<input type="checkbox" checked="" disabled="">',
    ],
    [
      "바깥 이미지는 링크로",
      `<img src="${X}/a.png" alt="그림">`,
      `<a class="external-image" href="${X}/a.png" target="_blank" rel="noopener noreferrer">그림 (외부 이미지 열기)</a>`,
    ],
    [
      "없는 이미지는 이름으로",
      '<img src="chart.png" alt="추이">',
      '<span class="external-image">추이 (이미지 없음)</span>',
    ],
    [
      "바깥 링크는 새 창",
      `<a href="${X}" target="_top" rel="opener">a</a>`,
      `<a href="${X}" target="_blank" rel="noopener noreferrer">a</a>`,
    ],
    ["문서 안 링크는 그대로", '<a href="#x">a</a>', '<a href="#x">a</a>'],
    [
      "표를 감싼다",
      '<table class="wide"><tr><td class="num" align="right">1</td></tr></table>',
      '<div class="table wide" tabindex="0"><table class="wide"><tbody><tr><td class="num" align="right">1</td></tr></tbody></table></div>',
    ],
    [
      "차트의 SVG 는 그대로",
      '<svg viewBox="0 0 9 9" role="img" aria-label="a"><linearGradient id="g"><stop offset="0"></stop></linearGradient><path d="M0 0" fill="url(#g)" stroke="var(--c1)"></path><title>값 3</title></svg>',
      '<svg viewBox="0 0 9 9" role="img" aria-label="a"><linearGradient id="g"><stop offset="0"></stop></linearGradient><path d="M0 0" fill="url(#g)" stroke="var(--c1)"></path><title>값 3</title></svg>',
    ],
  ])("%s", (_n, source, expected) => expect(body(source)).toBe(expected));

  it("스타일을 모으고 media 를 지킨다", () => {
    const { clean: c } = clean(
      "<style>a{color:red}</style><svg><style>#m rect{fill:red}</style></svg><style media=print>p{color:blue}</style>",
    );
    expect(c.css).toBe("a{color:red}\n#m rect{fill:red}\n@media print{p{color:blue}\n}");
  });
  it("지운 것을 센다", () => {
    expect(
      clean(
        `<script>a</script><p onclick="a">b</p><img src="${X}/a"><iframe></iframe><input><style>p{background:url(${X})}</style>`,
      ).removed,
    ).toEqual({ script: 2, image: 1, frame: 1, form: 1, css: 1 });
  });
  it("평범한 문서에서는 아무것도 세지 않는다", () => {
    expect(
      clean(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="x"><title>a</title><style>p{color:red}</style></head><body class="x"><!-- c --><h1>a</h1></body></html>',
      ),
    ).toEqual({
      clean: { lang: "en", plain: false, css: "p{color:red}", bodyAttrs: ' class="x"', body: "<h1>a</h1>" },
      removed: {},
      title: "a",
    });
  });
  it("빈 목차를 채우고 같은 제목의 id 가 겹치지 않는다", () => {
    const out = body('<nav class="toc"></nav><h2>가 나</h2><h2>가 나</h2>');
    expect(out).toContain('<a href="#가-나">가 나</a>');
    expect(out).toContain('id="가-나-2"');
  });
  it("마크다운도 같은 정리를 지난다", () => {
    const { clean: c, removed } = cleanDocument(
      "# 제목\n\n- [x] 끝\n\n<img src=x onerror=a()>\n\n[a](javascript:b)",
      "markdown",
    );
    expect(c.body).toContain("<h1>제목</h1>");
    expect(c.body).toContain('type="checkbox"');
    expect(c.body).not.toMatch(/onerror|javascript/);
    expect(removed).toEqual({ image: 1, script: 1 });
  });
  it("기본 모양을 끄는 표시를 읽는다", () =>
    expect(clean('<meta name="dodok-style" content="none"><p>a').clean.plain).toBe(true));
});

describe("서버와 브라우저를 멈추는 문서", () => {
  it("너무 깊으면 읽지 않는다", () => {
    expect(tooDeep("<div>".repeat(50_000))).toBe(true);
    expect(tooDeep("<p>a<br><li>b".repeat(5_000) + "<div><b>a</b></div>".repeat(5_000))).toBe(false);
    expect(() => clean("<div>".repeat(50_000))).toThrow(CleanError);
  });
  it("요소가 너무 많으면 받지 않는다", () => {
    expect(() => clean("<i></i>".repeat(CLEAN_LIMITS.elements + 1))).toThrow(/50,000개/);
  });
  it("서로 겹쳐 불어나는 use 를 끊는다", () => {
    const bomb = `<svg>${Array.from({ length: 12 }, (_, i) => `<g id="g${i}">${i === 0 ? "<rect/>" : `<use href="#g${i - 1}"/>`.repeat(10)}</g>`).join("")}<use href="#g11"/></svg>`;
    // 남은 use 는 모두 use 가 없는 것을 가리킨다 — 곱으로 불어나지 않는다
    const all = elements(parse(body(bomb)));
    const uses = all.filter((e) => e.tagName === "use");
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) {
      const id = use.attrs.find((a) => a.name === "href")?.value.slice(1);
      const target = all.find((e) => e.attrs.some((a) => a.name === "id" && a.value === id));
      expect(target ? elements(target).filter((e) => e.tagName === "use") : []).toEqual([]);
    }
    expect(body('<svg><symbol id="s"><rect></rect></symbol><use href="#s"></use></svg>')).toContain(
      '<use href="#s">',
    );
  });
});

describe("CSS", () => {
  it.each([
    ["a{color:red;width:calc(100% - 2px)}", "a{color:red;width:calc(100% - 2px)}"],
    ["a{background:url(data:image/png;base64,AA)}", "a{background:url(data:image/png;base64,AA)}"],
    ["a{fill:url(#g)}", "a{fill:url(#g)}"],
    ["@media print{a{color:red}}", "@media print{a{color:red}}"],
    [`@import "${X}";a{color:red}`, " a{color:red}"],
    [`a{background:url(${X})}`, 'a{background:url("data:,")}'],
    ['a::before{content:"</style>"}', 'a::before{content:"<\\/style>"}'],
    ["a/**/b{}", "a b{}"],
    ["a{behavior:url(x)}", 'a{--x:url("data:,")}'],
  ])("%s", (source, expected) => expect(cleanCss(source).css).toBe(expected));
});

it("마크다운 문서도 메시지처럼 물결표 하나는 글자로, 주소 뒤의 조사는 링크 밖에 둔다", () => {
  const { body } = cleanDocument(
    "88~97초, 실패율은 3.8~5.1%, ~~지움~~\n\nhttps://a.example/820이야. <https://a.example/3가> [글](https://a.example/4가)",
    "markdown",
  ).clean;
  expect(body).toContain("88~97초, 실패율은 3.8~5.1%, <del>지움</del>");
  expect(body).toContain(">https://a.example/820</a>이야. ");
  expect(body).toContain(">https://a.example/3가</a>");
  expect(body).toContain(`href="${encodeURI("https://a.example/4가")}"`);
});

it("메시지로 만든 문서의 제목에도 물결표 하나가 남는다", () => {
  expect(messageTitle("## **배포** 88~97초, 3.8~5.1% ~~지움~~")).toBe("배포 88~97초, 3.8~5.1% 지움");
});
