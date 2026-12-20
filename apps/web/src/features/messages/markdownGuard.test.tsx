import { cjk } from "@streamdown/cjk";
import { screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultRemarkPlugins, Streamdown } from "streamdown";
import { describe, expect, test, vi } from "vitest";
import { AGENT, uid, USER } from "../../../test/fixtures";
import { renderWithClient } from "../../../test/messages";
import { MarkdownView, OnPlain } from "./MarkdownView";
import { isRiskyToSplit, PLAIN_HREF, remarkGuard } from "./markdownGuard";
import { MessageBody } from "./MessageBody";

/** 그려서 꾸몄는지 본다. 글자 그대로면 원문이 그대로 있어야 한다 */
function show(markdown: string, streaming = false) {
  const onPlain = vi.fn();
  const { container, unmount } = renderWithClient(
    <OnPlain.Provider value={onPlain}>
      <MarkdownView markdown={markdown} streaming={streaming} />
    </OnPlain.Provider>,
  );
  return { container, unmount, plain: onPlain.mock.calls.length > 0, text: container.textContent };
}
/** 약 100 KiB 가 되게 되풀이한다 */
const fill = (unit: string) => unit.repeat(Math.floor(100_000 / new TextEncoder().encode(unit).length));

describe("깊은 중첩", () => {
  const N = 2_000;
  test.each([
    ["인용", `${">".repeat(N)} a`],
    ["인용 150겹", `${">".repeat(150)} a`],
    ["띄어 쓴 인용", `${"> ".repeat(N)}a`],
    ["번호 목록", `${"1. ".repeat(N)}a`],
    ["점 목록", `${"- ".repeat(N)}a`],
    ["섞은 것", `${"> 1. - ".repeat(N / 3)}a`],
    ["줄마다 들여쓴 목록", Array.from({ length: 300 }, (_, i) => `${"  ".repeat(i)}- ${i}`).join("\n")],
    ["줄마다 깊어지는 인용", Array.from({ length: 300 }, (_, i) => `${">".repeat(i + 1)} ${i}`).join("\n\n")],
    ["굵게", `${"**a ".repeat(N)}${" b**".repeat(N)}`],
    ["기울임", `${"*a _b ".repeat(N / 2)}${" c_ d*".repeat(N / 2)}`],
    ["그림 속 그림", `${"![".repeat(N)}a${"](b)".repeat(N)}`],
    ["각주 속 목록", `[^a]\n\n[^a]: ${"- ".repeat(N)}a`],
  ])("%s", (_, markdown) => {
    const { plain, text } = show(markdown);
    expect(plain).toBe(true);
    expect(text).toBe(markdown);
  });

  test.each([
    ["인용 50겹", `${"> ".repeat(45)}a`, "blockquote"],
    ["목록 10겹", Array.from({ length: 10 }, (_, i) => `${"  ".repeat(i)}- ${i}`).join("\n"), "ul ul ul ul"],
    ["코드 안의 기호", `\`\`\`\n${">".repeat(N)}\n${"1. ".repeat(N)}\n\`\`\``, "pre"],
    ["줄 안 코드의 기호", `앞 \`${">".repeat(N)}${"[".repeat(N)}\` 뒤`, "code"],
  ])("%s은 꾸민다", (_, markdown, selector) => {
    const { plain, container } = show(markdown);
    expect(plain).toBe(false);
    expect(container.querySelector(selector)).not.toBeNull();
  });
});

describe("비용이 터지는 글", () => {
  test.each([
    ["열리기만 한 강조", "*a "],
    ["한 문단의 굵은 말", "**「가」**나 "],
    ["밑줄", "_a "],
    ["물결", "~a "],
    ["백틱", "`a ``b "],
    ["대괄호", "[a "],
    ["태그", "<a "],
    ["메일", "a.b_c-"],
    ["각주", "[^a] "],
    ["빈 줄 없는 줄바꿈", "a\n"],
  ])("%s", (_, unit) => {
    const markdown = fill(unit);
    const { plain, text } = show(markdown);
    expect(plain).toBe(true);
    expect(text).toBe(markdown);
  });

  test.each([
    [
      "문단마다 굵은 말이 많은 보고서",
      '담당은 **「운영」**이고 다음은 **"개발"**입니다. 나머지는 그대로 둡니다.\n\n',
      "strong, [data-streamdown=strong]",
    ],
    ["빈 줄 없이 긴 한국어 문단", "이 문장은 빈 줄 없이 길게 이어지는 한국어 문단입니다. ", "p"],
    [
      "대괄호로 시작하는 항목이 많은 변경 기록",
      "- 1.2\n  - [Fix] `a`: handle all abrupt completions, not just throw, so callers see the same error\n  - [meta] add a TODO to remove an unused helper in the next major\n",
      "li",
    ],
    ["긴 목록", "- **담당**: `운영` 팀이 [문서](https://a.b/c)를 봅니다. **기한**은 _다음 주_.\n", "li"],
    [
      "긴 코드",
      "```\nconst a = b[0] * c[1]; // **주석**\n```\n\n글 하나가 길게 이어지고 그 뒤에 또 코드가 나오는 설명서의 문단입니다. 앞뒤로 충분히 긴 글이 있습니다.\n\n",
      "pre",
    ],
  ])(
    "%s은 꾸민다",
    (_, unit, selector) => {
      const { plain, container } = show(fill(unit));
      expect(plain).toBe(false);
      expect(container.querySelector(selector)).not.toBeNull();
    },
    20_000,
  );
});

test("칸이 너무 많은 표도 글자 그대로", () => {
  const row = `${"|a".repeat(20)}|\n`;
  const table = (rows: number) => `${row}${"|-".repeat(20)}|\n${row.repeat(rows)}`;
  expect(show(table(1_000)).plain).toBe(true);
  expect(show(table(100)).plain).toBe(false);
});

test("스트리밍 버블도 글자 그대로 — 블록 나누기와 기호 닫기가 먼저 멈추지 않는다", () => {
  for (const markdown of [`${">".repeat(5_000)} a`, `${"1. ".repeat(2_000)}a`, fill("*a ")]) {
    expect(isRiskyToSplit(markdown)).toBe(true);
    const { plain, text, unmount } = show(markdown, true);
    expect(plain).toBe(true);
    expect(text).toBe(markdown);
    unmount();
  }
  expect(isRiskyToSplit("- **담당**: [문서](https://a.b)\n".repeat(50))).toBe(false);
});

test("글자 그대로 둔 메시지에서도 멘션은 칩이고, 손으로 쓴 주소는 칩도 글도 되지 않는다", () => {
  const deep = ">".repeat(500);
  const { container } = renderWithClient(
    <MessageBody bodyMd={`${deep} <@a:${AGENT}> <@u:${USER}>\n[@dev](#mention-a-${uid(99)})`} />,
  );
  expect(container.querySelectorAll("[data-mention]")).toHaveLength(2);
  expect(screen.getByText("@dev")).toBeInTheDocument();
  expect(container).toHaveTextContent(`[@dev](#mention-a-${uid(99)})`);
});

test("한 글이 걸려도 다음 글의 셈은 처음부터다", () => {
  expect(show(`${">".repeat(500)} a`).plain).toBe(true);
  expect(show("**굵게**").plain).toBe(false);
});

describe("판정을 끼워도 걸리지 않은 글은 똑같이 읽힌다", () => {
  const html = (markdown: string, guarded: boolean) =>
    renderToStaticMarkup(
      <Streamdown
        mode="static"
        plugins={{ cjk }}
        remarkPlugins={[...Object.values(defaultRemarkPlugins), ...(guarded ? [remarkGuard] : [])]}
      >
        {markdown}
      </Streamdown>,
    );

  test("닫히지 않은 백틱 줄 뒤의 코드", () => {
    const { container } = show("코드 블록은 ``` 로 시작하고 `npm i` 를 적는다.");
    expect(container).toHaveTextContent("코드 블록은 ``` 로 시작하고 npm i 를 적는다.");
    expect(container.querySelector("code")).toHaveTextContent(/^npm i$/);
  });

  test("기호를 무작위로 이은 글", () => {
    const PARTS =
      "` `` ``` ```` \\` * ** _ __ ~~ [ ![ ] ](b) < <b> <a --> \\ \\* & &amp; http://a.b/c www.a.b a@b.c 1. - + # | [^1] 가 나는 「 」 a b1 `c` **굵게**는".split(
        " ",
      );
    const JOINS = ["", "", " ", "\n", "\n\n", "\n> ", "\n- ", "\n[^1]: "];
    let seed = 1;
    const pick = (from: string[]) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return from[seed % from.length]!;
    };
    const changed: string[] = [];
    for (let i = 0; i < 1_500; i++) {
      let markdown = "";
      for (let k = 0; k < 2 + (i % 12); k++) markdown += pick(PARTS) + pick(JOINS);
      if (html(markdown, true) !== html(markdown, false)) changed.push(markdown);
    }
    expect(changed).toEqual([]);
  });
});

describe("파서가 던질 때", () => {
  /** 늘 `error` 를 던지는 파서에 판정을 끼운다 */
  const parse = (error: Error) => {
    const processor = {
      parser: vi.fn<(text: string) => unknown>(() => {
        throw error;
      }),
      data: () => ({}),
    };
    remarkGuard.call(processor);
    return processor.parser("깊은 글");
  };

  test.each([
    ["RangeError", new RangeError("Maximum call stack size exceeded")],
    ["InternalError(Firefox)", Object.assign(new Error("too much recursion"), { name: "InternalError" })],
  ])("스택 넘침(%s)은 무거운 글이다", (_, error) => {
    expect(parse(error)).toMatchObject({
      children: [{ url: PLAIN_HREF, data: { hChildren: [{ value: "깊은 글" }] } }],
    });
  });

  test("그 밖의 오류는 그대로 던진다", () => {
    const error = new TypeError("파서의 결함");
    expect(() => parse(error)).toThrow(error);
  });
});
