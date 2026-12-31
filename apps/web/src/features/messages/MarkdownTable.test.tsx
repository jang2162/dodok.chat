import { ToastRegion } from "@develma/ui";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tableClipboard } from "@/features/surfaces/tableCopy";
import { toast } from "@/ui/toast";
import { AGENT } from "../../../test/fixtures";
import { renderWithClient } from "../../../test/messages";
import { readTable } from "./readTable";
import { MarkdownView } from "./MarkdownView";
import { MessageBody } from "./MessageBody";

const table = (...rows: string[]) =>
  ["| 이름 | 값 |", "| --- | --- |", ...rows.map((r) => `| ${r} |`)].join("\n");
const draw = (md: string) => renderWithClient(<MessageBody bodyMd={md} />).container.querySelector("table")!;
const copied = (md: string) => tableClipboard(readTable(draw(md)));

describe("표의 칸 안 <br>", () => {
  it("<br>, <br/>, <br /> 는 줄바꿈으로 보인다 — 굵은 글 안에서도", () => {
    const cells = draw(table("가<br>나<br/>다<BR />라 | **마<br>바**")).querySelectorAll("td");
    expect(
      [...cells].map((c) => [c.textContent.replace(/\n/g, ""), c.querySelectorAll("br").length]),
    ).toEqual([
      ["가나다라", 3],
      ["마바", 1],
    ]);
  });

  it("코드 안의 것, 속성이 붙은 것, 다른 태그, 표 밖의 것은 글자 그대로다", () => {
    const el = draw(table('`가<br>나` | 다<br class="x">라<b>마</b><script>1</script>'));
    expect(el.querySelectorAll("td br, td b, td script")).toHaveLength(0);
    expect([...el.querySelectorAll("td")].map((c) => c.textContent)).toEqual([
      "가<br>나",
      '다<br class="x">라<b>마</b><script>1</script>',
    ]);
    const out = renderWithClient(<MessageBody bodyMd={"바깥<br>글"} />).container;
    expect(out).toHaveTextContent("바깥<br>글");
  });

  it("카드의 글에서도 같다", () => {
    const { container } = renderWithClient(<MarkdownView card markdown={table("가<br>나 | 다")} />);
    expect(container.querySelectorAll("td br")).toHaveLength(1);
  });
});

describe("표를 읽어 복사한다", () => {
  it("꾸밈은 빼고 보이는 글만, 줄바꿈은 빈칸 하나, 각주 번호는 뺀다", () => {
    const { text } = copied(
      `${table("**굵게** *기울임* ~~취소~~ `rm -rf /*` | 1,234.50", "첫 줄<br>둘째 줄 | 12.5[^1]", "88~97초 | -")}\n\n[^1]: 각주`,
    );
    expect(text).toBe(
      ["이름\t값", "굵게 기울임 취소 rm -rf /*\t1,234.50", "첫 줄 둘째 줄\t12.5", "88~97초\t-"].join("\n"),
    );
  });

  it("칸 전체가 링크 하나면 주소도 넣고, 글 사이의 링크와 앱 안의 주소는 글만 넣는다", () => {
    const { html, text } = copied(
      table(
        "[문서](https://a.example/x?a=1&b=2) | 자세히는 [여기](https://a.example/y)",
        "[안](#user) | https://a.example/z",
      ),
    );
    expect(html.match(/<a [^>]*>/g)).toEqual([
      '<a href="https://a.example/x?a=1&amp;b=2">',
      '<a href="https://a.example/z">',
    ]);
    expect(text).toBe("이름\t값\n문서\t자세히는 여기\n안\thttps://a.example/z");
  });

  it("멘션은 보이는 이름이고, 수식으로 실행될 글은 막는다", () => {
    const { html, text } = copied(
      table(`<@a:${AGENT}> | =HYPERLINK("https://e.example")`, "<i>x</i> | +3명"),
    );
    expect(text).toBe(`이름\t값\n'@dev\t'=HYPERLINK("https://e.example")\n<i>x</i>\t'+3명`);
    expect(html).toContain("&lt;i&gt;x&lt;/i&gt;");
  });

  it("빈 칸과 모자란 칸도 자리를 지킨다", () => {
    expect(copied("| 가 | 나 | 다 |\n| --- | --- | --- |\n| 1 |  | 3 |\n| 4 |").text).toBe(
      "가\t나\t다\n1\t\t3\n4\t\t",
    );
  });
});

describe("표의 버튼", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    toast.clear();
  });
  /** jsdom 은 배치를 하지 않으므로 넘치는 폭을 준다 */
  const overflow = () => vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(900);
  const clipboard = (write = vi.fn((_items: unknown[]) => Promise.resolve())) => {
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Blob>) {}
      },
    );
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
    return async (i = 0) => {
      const { data } = write.mock.calls[i]![0][0] as { data: Record<string, Blob> };
      return [await data["text/plain"]!.text(), await data["text/html"]!.text()] as const;
    };
  };
  const three = ["가 | 1", "나 | 2", "다 | 3"].map((r) => table(r)).join("\n\n글\n\n");

  it("한 글에 표가 셋이면 저마다 자기 표를 복사한다", async () => {
    const user = userEvent.setup();
    const read = clipboard();
    renderWithClient(<MessageBody bodyMd={three} />);
    const buttons = screen.getAllByRole("button", { name: "표 복사" });
    expect(buttons).toHaveLength(3);
    for (const b of buttons) await user.click(b);
    expect([(await read(0))[0], (await read(1))[0], (await read(2))[0]]).toEqual([
      "이름\t값\n가\t1",
      "이름\t값\n나\t2",
      "이름\t값\n다\t3",
    ]);
    expect((await read(1))[1]).toBe(
      "<table><tr><th>이름</th><th>값</th></tr><tr><td>나</td><td>2</td></tr></table>",
    );
  });

  it("클립보드가 막히면 직접 복사할 글 상자를 띄운다", async () => {
    const user = userEvent.setup();
    clipboard(vi.fn(() => Promise.reject(new Error("막힘"))));
    renderWithClient(
      <>
        <ToastRegion />
        <MessageBody bodyMd={table("가 | 1")} />
      </>,
    );
    await user.click(screen.getByRole("button", { name: "표 복사" }));
    expect(await screen.findByRole("textbox", { name: "표의 내용" })).toHaveValue("이름\t값\n가\t1");
  });

  it("「크게 보기」 는 넘칠 때만 있다", () => {
    const { unmount } = renderWithClient(<MessageBody bodyMd={table("가 | 1")} />);
    expect(screen.queryByRole("button", { name: "크게 보기" })).toBeNull();
    expect(screen.queryByRole("region", { name: "표" })).toBeNull();
    unmount();
    overflow();
    renderWithClient(<MessageBody bodyMd={table("나 | 2")} />);
    expect(screen.getByRole("button", { name: "크게 보기" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "표" })).toHaveAttribute("tabindex", "0");
  });

  it("큰 창도 꾸민 표를 보이고 그 표를 복사하며, 닫으면 초점이 연 버튼으로 돌아온다", async () => {
    const user = userEvent.setup();
    const read = clipboard();
    overflow();
    renderWithClient(<MessageBody bodyMd={table("**가** | `1`")} />);
    await user.click(screen.getByRole("button", { name: "크게 보기" }));
    const dialog = await screen.findByRole("dialog", { name: "표" });
    expect(within(dialog).getByText("1").tagName).toBe("CODE");
    await user.click(within(dialog).getByRole("button", { name: "표 복사" }));
    expect((await read())[0]).toBe("이름\t값\n가\t1");
    await user.click(within(dialog).getByRole("button", { name: "닫기" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "크게 보기" })).toHaveFocus());
  });

  it("스트리밍 중에는 버튼이 없고, 그 줄의 자리를 비울 이름이 붙는다", () => {
    overflow();
    const { container } = renderWithClient(<MessageBody bodyMd={three} streaming caret />);
    expect(container.querySelectorAll('.markdown-streaming [data-streamdown="table-wrapper"]')).toHaveLength(
      3,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("카드의 글에도 단다", () => {
    renderWithClient(<MarkdownView card markdown={table("가 | 1")} />);
    expect(screen.getByRole("button", { name: "표 복사" })).toBeInTheDocument();
  });
});
