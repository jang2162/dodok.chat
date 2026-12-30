import { describe, expect, it, vi } from "vitest";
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

/** work 가 글에서 읽은 글자의 수 — 글자 하나씩, 찾기, 자르기, 정규식이 지나간 만큼 */
async function lettersRead(text: string, work: (s: string) => Promise<string>): Promise<number> {
  let n = 0;
  const counted = (s: string): string =>
    new Proxy(Object(s) as object, {
      get(_, key) {
        // 정규식으로 가르지 않는다 — 아래에서 세는 exec 를 지나 글자마다 느려지고 자기 것까지 센다
        if (typeof key === "string" && key >= "0" && key < ":") {
          n += 1;
          return s[Number(key)];
        }
        const value: unknown = Reflect.get(Object(s) as object, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const out: unknown = Reflect.apply(value, s, args);
          const from = typeof args[1] === "number" ? args[1] : undefined;
          if (key === "indexOf") n += (out === -1 ? s.length : (out as number)) - (from ?? 0);
          else if (key === "lastIndexOf") n += (from ?? s.length) - (out as number);
          else if (key === "slice") n += (out as string).length;
          else if (key === "toLowerCase") return counted(out as string);
          return out;
        };
      },
    }) as unknown as string;
  const { exec } = RegExp.prototype;
  const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, s) {
    const from = this.global || this.sticky ? this.lastIndex : 0;
    const found = exec.call(this, s);
    n += (found ? found.index + found[0].length : String(s).length) - from;
    return found;
  });
  try {
    await work(counted(text));
  } finally {
    spy.mockRestore();
  }
  return n;
}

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

  it("같은 그림은 한 번만 읽는다", async () => {
    let n = 0;
    await embedImages(`<img src="a.png">`.repeat(50), "html", async () => (n++, "data:,"));
    expect(n).toBe(1);
  });

  // 시간을 재지 않고 읽은 글자를 센다 — 바쁜 기계에서도 같은 답이 나온다. 글이 8배면 곧게 느는 코드는 8배, 제곱이면 64배다.
  // 정규식 하나가 안에서 되짚는 것은 세지 못한다
  it.each([
    ["닫히지 않은 태그", (n: number) => "<img ".repeat(n)],
    ["백틱 하나로 이어진 글", (n: number) => "`".repeat(2 * n)],
    ["닫히지 않은 그림", (n: number) => "![".repeat(n)],
    ["따옴표가 엇갈린 태그", (n: number) => "<a ".repeat(9) + '"<img src=a.png>'.repeat(n / 2)],
    ["길이가 다른 백틱 묶음", (n: number) => "`` ` \n".repeat(n / 2)],
    ["한 줄에 이어진 백틱 묶음", (n: number) => "`` ` ".repeat(n / 2)],
    ["닫히지 않은 코드 블록", (n: number) => "~~~\n".repeat(n / 2 + 1)],
    ["속성이 많은 태그", (n: number) => `<img ${'a="b" '.repeat(n / 2)}`],
  ])("글이 길어져도 읽는 양이 제곱으로 늘지 않는다 — %s", async (_, make) => {
    const [short, long] = [await lettersRead(make(2_000), md), await lettersRead(make(16_000), md)];
    expect(short).toBeGreaterThan(2_000);
    expect(long / short).toBeLessThan(12);
  });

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
