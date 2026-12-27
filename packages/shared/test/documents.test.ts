import { describe, expect, it } from "vitest";
import { DOCUMENT_LINKS_MAX, documentFormatOf, DocumentLinkBody, findDocumentLinks } from "../src/documents";
import { documentMasker, embedImages, imageMimeOf } from "../src/documents/agent-tools";

const id = (n: number) => `01a00000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const O = "https://chat.example.com";

describe("문서", () => {
  it("본문에서 같은 오리진의 문서 주소만 나온 순서대로 찾는다", () => {
    const text = `[가](${O}/d/${id(2)}) ${O}/d/${id(1)}?v=2, ${O}/d/${id(2)} https://other.example/d/${id(3)} ${O}/c/${id(4)} ${O}/d/${id(5)}0`;
    expect(findDocumentLinks(text, `${O}/`)).toEqual([id(2), id(1)]);
    expect(findDocumentLinks(text, "")).toEqual([]);
    const many = Array.from({ length: 9 }, (_, n) => `${O}/d/${id(n)}`).join(" ");
    expect(findDocumentLinks(many, O)).toHaveLength(DOCUMENT_LINKS_MAX);
  });
  it("HTML 과 마크다운만 문서로 만든다", () => {
    expect(["a.html", "a.HTM", "a.md", "a.markdown", "a.svg", "html"].map(documentFormatOf)).toEqual([
      "html",
      "html",
      "markdown",
      "markdown",
      undefined,
      undefined,
    ]);
  });
  it("공개 기간은 1일, 7일, 30일뿐이다", () => {
    for (const days of [1, 7, 30, undefined])
      expect(DocumentLinkBody.safeParse({ version: 1, days }).success).toBe(true);
    for (const days of [0, 2, 365, "7", null])
      expect(DocumentLinkBody.safeParse({ version: 1, days }).success).toBe(false);
  });
});

describe("embedImages", () => {
  const load = async (path: string) =>
    path.startsWith("없음") ? undefined : `data:image/png;base64,${path}`;
  const html = (s: string) => embedImages(s, "html", load);
  const md = (s: string) => embedImages(s, "markdown", load);

  it("파일일 수 있는 경로의 그림만 바꾼다", async () => {
    expect(await html(`<img alt="a > b" src="img/a.png">`)).toBe(
      `<img alt="a > b" src="data:image/png;base64,img/a.png">`,
    );
    expect(await html(`<IMG SRC=b.png width=3>`)).toBe(`<IMG SRC="data:image/png;base64,b.png" width=3>`);
    expect(await html(`<svg><image href='./c%20d.png'/></svg>`)).toBe(
      `<svg><image href="data:image/png;base64,./c d.png"/></svg>`,
    );
    expect(await html(`<img src="a&amp;b.png?v=1">`)).toBe(`<img src="data:image/png;base64,a&b.png">`);
    for (const same of [
      `<img src="https://x.test/a.png">`,
      `<img src="//x.test/a.png">`,
      `<img src="data:image/png;base64,AA">`,
      `<img src="file:///etc/passwd">`,
      `<img src="kept-image:0123456789abcdef">`,
      `<img src="없음.png">`,
      `<!-- <img src="a.png"> -->`,
      `<script>x='<img src="a.png">'</script>`,
      `<a href="a.png">a</a>`,
      `<img data-src="a.png">`,
    ])
      expect(await html(same)).toBe(same);
  });

  it("마크다운 — 코드 안의 것은 두고, 뒤의 그림은 바꾼다", async () => {
    const code = '```html\n![x](a.png)\n<img src="a.png">\n```\n';
    expect(await md(`${code}![그림](a.png "이름") \`![y](b.png)\` <img src="c.png">`)).toBe(
      `${code}![그림](data:image/png;base64,a.png "이름") \`![y](b.png)\` <img src="data:image/png;base64,c.png">`,
    );
    expect(await md("![a](<b c.png>)")).toBe("![a](data:image/png;base64,b c.png)");
  });

  it("같은 그림은 한 번만 읽고, 큰 글에서도 멈추지 않는다", async () => {
    let n = 0;
    await embedImages(`<img src="a.png">`.repeat(50), "html", async () => (n++, "data:,"));
    expect(n).toBe(1);
    const started = Date.now();
    for (const s of [
      "<img ".repeat(100_000),
      "`".repeat(200_000),
      "![".repeat(100_000),
      "<a ".repeat(9) + '"<img src=a.png>'.repeat(50_000),
      "`` ` ".repeat(50_000),
      "~~~\n".repeat(50_001),
      `<img ${'a="b" '.repeat(50_000)}`,
    ])
      await md(s);
    expect(Date.now() - started).toBeLessThan(3000);
  }, 60_000);

  it("그림인지는 내용으로 가른다", () => {
    const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
    expect(imageMimeOf(bytes("\x89PNG\r\n"))).toBe("image/png");
    expect(imageMimeOf(bytes('<?xml version="1.0"?>\n<!-- a --><svg xmlns="x">'))).toBe("image/svg+xml");
    expect(imageMimeOf(bytes("SECRET=1"))).toBeUndefined();
    expect(imageMimeOf(bytes("<html><svg>"))).toBeUndefined();
  });
});

describe("documentMasker", () => {
  const mask = documentMasker(["/tmp/w/", "/private/tmp/w"], "/Users/me");
  it.each([
    ["<p>/private/tmp/w/a.ts</p>", "<p>a.ts</p>"],
    ["`/tmp/w` 와 /tmp/w2, /tmp/w-old/a", "`.` 와 /tmp/w2, /tmp/w-old/a"],
    ["file:///tmp/w/a.png", "file://a.png"],
    ["/Users/me/x /Users/me /Users/meg/x", "~/x ~ /Users/meg/x"],
    ["https://x.test/Users/me/a https://x.test/tmp/w/a", "https://x.test/Users/me/a https://x.test/tmp/w/a"],
    ['<br/></p><a href="/d/1">', '<br/></p><a href="/d/1">'],
  ])("%s", (text, masked) => {
    expect(mask(text)).toBe(masked);
    expect(mask(masked)).toBe(masked);
  });
  it("뿌리나 홈이 `/` 면 아무것도 가리지 않는다", () => {
    expect(documentMasker(["/"], "/")("<p>/a</p>")).toBe("<p>/a</p>");
    expect(documentMasker([], "")("/a")).toBe("/a");
  });
});
