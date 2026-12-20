import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { InlineCodeWorker } from "@/features/messages/inlineCodeWorker";
import { MessageBody } from "@/features/messages/MessageBody";
import { AGENT } from "../../../../test/fixtures";
import { renderWithClient } from "../../../../test/messages";
import { TextView } from "./TextView";

vi.stubGlobal("Worker", InlineCodeWorker);

type Props = Parameters<typeof TextView>[0];
const view = (text: string, props: Partial<Omit<Props, "content">> & { rich?: boolean } = {}) => {
  const { rich = true, ...rest } = props;
  return (
    <TextView content={{ text, truncated: false, rich }} name="a.md" kind="markdown" raw={false} {...rest} />
  );
};
const codeBlock = (container: HTMLElement) => container.querySelector('[data-streamdown="code-block"]');
/** 코드 블록의 글 — 줄마다 따로 그린다 */
const codeText = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("pre code > span"), (l) => l.textContent).join("\n");

test("마크다운은 꾸며 보이고 「원문」이면 글자 그대로다", () => {
  const { container, rerender } = renderWithClient(view("# 배포 점검\n\n- 하나"));
  expect(screen.getByRole("heading", { name: "배포 점검" })).toBeInTheDocument();
  rerender(view("# 배포 점검\n\n- 하나", { raw: true }));
  expect(screen.queryByRole("heading")).toBeNull();
  expect(container.querySelector("pre")?.textContent).toBe("# 배포 점검\n\n- 하나");
});

test("마크다운 안의 HTML 은 글자이고 그림은 불러오지 않는다", () => {
  const { container } = renderWithClient(
    view('<script>alert(1)</script>\n\n<img src="x" onerror="alert(1)">\n\n![그림](https://x.test/a.png)'),
  );
  expect(container.querySelector("script, img, iframe")).toBeNull();
  expect(container).toHaveTextContent("<script>alert(1)</script>");
  expect(container).toHaveTextContent('<img src="x" onerror="alert(1)">');
  expect(screen.getByRole("link", { name: "이미지: 그림" })).toHaveAttribute("target", "_blank");
});

test("멘션 토큰은 칩이 되지 않는다", () => {
  const { container } = renderWithClient(view(`<@a:${AGENT}> 에게`));
  expect(container.querySelector("[data-mention]")).toBeNull();
  expect(container).toHaveTextContent(`<@a:${AGENT}> 에게`);
});

test("상대 주소 링크는 앱 안의 주소로 가지 않는다", () => {
  const { container } = renderWithClient(
    view("[가](./a.md) [나](/settings) [다](a.md) [라](../b) ![마](img/a.png)"),
  );
  expect(container).toHaveTextContent("가 나 다 라 이미지: 마");
  expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([]);
});

test("해시 링크는 이 창 안에서 찾고, 없으면 앱 주소를 건드리지 않는다", () => {
  const md = "글[^1]\n\n[없는 자리](#설치)\n\n[^1]: 각주";
  const { container } = renderWithClient(
    <>
      <article>
        <MessageBody bodyMd={md} />
      </article>
      <div data-testid="view">{view(md)}</div>
    </>,
  );
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
    scrolled.push(this);
  });
  const mine = container.querySelector("[data-testid=view]")!;
  const note = mine.querySelector('a[href="#user-content-fn-1"]')!;
  expect(fireEvent.click(note)).toBe(false);
  expect(scrolled).toHaveLength(1);
  expect(mine.contains(scrolled[0]!)).toBe(true);
  const missing = [...mine.querySelectorAll("a")].find((a) => a.textContent === "없는 자리")!;
  expect(fireEvent.click(missing)).toBe(false);
});

test("코드는 안에 백틱이 있어도 한 블록이고 칠해진다", async () => {
  const code = "// 예: ```ts\nconst a = `x`;\n````\n끝";
  const { container } = renderWithClient(view(code, { name: "a.TS", kind: "text" }));
  expect(container.querySelectorAll('[data-streamdown="code-block"]')).toHaveLength(1);
  expect(codeText(container)).toBe(code);
  await waitFor(() =>
    expect(
      [...codeBlock(container)!.querySelectorAll<HTMLElement>("code span")].some((s) =>
        s.style.getPropertyValue("--sdm-c").startsWith("#"),
      ),
    ).toBe(true),
  );
});

test.each(["a.html", "a.svg"])("%s 는 코드로만 보인다", (name) => {
  const markup = '<svg onload="alert(1)"><script>alert(1)</script><image href="https://x.test/a"/></svg>';
  const { container } = renderWithClient(view(markup, { name, kind: "text" }));
  expect(codeBlock(container)).not.toBeNull();
  expect(codeText(container)).toBe(markup);
  expect(container.querySelector("script, image, iframe, object, embed")).toBeNull();
});

test.each([
  ["칠할 줄 모르는 글", { name: "a.log", kind: "text" as const }],
  ["큰 코드", { name: "a.ts", kind: "text" as const, rich: false }],
  ["큰 마크다운", { rich: false }],
])("%s 은 글자 그대로 하나의 <pre> 다", (_, props) => {
  const text = "# 줄\n<b>x</b>  두 칸";
  const { container } = renderWithClient(view(text, props));
  const pres = container.querySelectorAll("pre");
  expect(pres).toHaveLength(1);
  expect(pres[0]!.innerHTML).toBe("# 줄\n&lt;b&gt;x&lt;/b&gt;  두 칸");
});

test.each([["markdown" as const], ["text" as const]])("빈 글(%s)", (kind) => {
  renderWithClient(view("", { kind, name: "a.ts" }));
  expect(screen.getByText("빈 파일입니다")).toBeInTheDocument();
});

test.each([
  ["깊은 중첩", `${">".repeat(500)} a`, "a.md", "slow"],
  ["줄이 너무 많은 코드", "1\n".repeat(12_000), "a.json", "slow"],
  ["공백뿐", " \n\n ", "a.md", "blank"],
  ["링크 정의만", "[a]: https://x.test", "a.md", "blank"],
])("%s 은 꾸미지 않는 편이 낫다고 알리고, raw 면 글자 그대로다", (_, text, name, why) => {
  const onPlain = vi.fn();
  const kind = name === "a.md" ? ("markdown" as const) : ("text" as const);
  const { container, rerender } = renderWithClient(view(text, { name, kind, onPlain }));
  expect(onPlain.mock.calls).toEqual([[why]]);
  rerender(view(text, { name, kind, onPlain, raw: true }));
  expect(container.querySelector("pre")?.textContent).toBe(text);
  expect(onPlain).toHaveBeenCalledTimes(1);
});

test.each([["---"], ["-"], ["|a|\n|-|"], ["```\n```"], ["글"]])(
  "보이는 것이 있으면 꾸민 채로 둔다 — %j",
  (text) => {
    const onPlain = vi.fn();
    renderWithClient(view(text, { onPlain }));
    expect(onPlain).not.toHaveBeenCalled();
  },
);

test("풀 수 없는 해시 링크도 앱 주소를 바꾸지 않고 오류를 내지 않는다", () => {
  const thrown = vi.fn((e: ErrorEvent) => e.preventDefault());
  window.addEventListener("error", thrown);
  renderWithClient(view("[bad](#%E0%A4)"));
  expect(fireEvent.click(screen.getByText("bad"))).toBe(false);
  window.removeEventListener("error", thrown);
  expect(thrown).not.toHaveBeenCalled();
});
