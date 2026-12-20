import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "@/ui/dialog";
import type { PdfDoc } from "./pdf";
import { FileMissing, type FileSource } from "./source";
import { useFileViewer } from "./useFileViewer";

class PdfLocked extends Error {}
class PdfBroken extends Error {}
const openPdf = vi.fn<(data: ArrayBuffer, signal: AbortSignal) => Promise<PdfDoc>>();
vi.mock("./pdf", () => ({
  PdfLocked,
  PdfBroken,
  openPdf: (data: ArrayBuffer, signal: AbortSignal) => openPdf(data, signal),
}));

/** 이 글이 든 파일은 꾸미다가 던진다 */
const THROWS = "그리다 던지는 글";
vi.mock("./TextView", async (importOriginal) => {
  const { TextView } = await importOriginal<typeof import("./TextView")>();
  return {
    TextView: (props: Parameters<typeof TextView>[0]) => {
      if (props.content.text.includes(THROWS) && !props.raw) throw new Error("render");
      return <TextView {...props} />;
    },
  };
});

/** 쪽이 이만큼인 PDF 는 그리다가 던진다 */
const THROWS_AT = 666;
vi.mock("./PdfView", async (importOriginal) => {
  const { PdfView } = await importOriginal<typeof import("./PdfView")>();
  return {
    PdfView: (props: Parameters<typeof PdfView>[0]) => {
      if (props.doc.pageCount === THROWS_AT) throw new Error("render");
      return <PdfView {...props} />;
    },
  };
});

const { FileViewer } = await import("./FileViewer");

const utf8 = (text: string) => new TextEncoder().encode(text);
const ok = (text: string, truncated = false) => Promise.resolve({ bytes: utf8(text), truncated });
const source = (over: Partial<FileSource> = {}): FileSource => ({
  id: "a",
  name: "a.log",
  fileName: "a.log",
  kind: "text",
  load: () => ok("로그 내용"),
  downloadHref: "/api/v1/attachments/a?download=1",
  ...over,
});
const show = (s: FileSource) => <FileViewer source={s} onClose={() => {}} trigger={null} />;
const doc = (over: Partial<PdfDoc> = {}): PdfDoc => ({
  pageCount: 12,
  page: async () => ({ width: 600, height: 800, draw: async () => {} }),
  close: vi.fn(),
  ...over,
});
const never = new Promise<never>(() => {});

beforeEach(() => {
  // 중괄호 — mockReset 이 돌려주는 함수를 vitest 가 정리 함수로 부른다
  openPdf.mockReset();
});

describe("내용과 까닭", () => {
  test("받는 중이면 알리고, 다 받으면 보인다", async () => {
    let done!: (v: Awaited<ReturnType<FileSource["load"]>>) => void;
    render(show(source({ load: () => new Promise((r) => (done = r)) })));
    expect(screen.getByRole("status")).toHaveTextContent("불러오는 중…");
    await act(async () => done({ bytes: utf8("로그 내용"), truncated: false }));
    expect(await screen.findByText("로그 내용")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("dialog", { name: "a.log" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "내려받기" })).toHaveAttribute(
      "href",
      "/api/v1/attachments/a?download=1",
    );
  });

  test("못 받으면 「다시 시도」로 다시 받는다", async () => {
    const user = userEvent.setup();
    const load = vi.fn<FileSource["load"]>().mockRejectedValueOnce(new TypeError("network"));
    load.mockReturnValue(ok("둘째 번"));
    render(show(source({ load })));
    expect(await screen.findByText("파일을 불러오지 못했습니다")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByText("둘째 번")).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(2);
    // 누른 단추가 사라져도 초점은 내용에 남는다
    expect(screen.getByRole("region", { name: "파일 내용" })).toHaveFocus();
  });

  test.each([
    ["없는 파일", { load: () => Promise.reject(new FileMissing()) }, "파일을 찾을 수 없습니다"],
    [
      "글이 아닌 것",
      { load: async () => ({ bytes: new Uint8Array([80, 75, 3, 4, 0]), truncated: false }) },
      "글자로 읽을 수 없는 파일입니다",
    ],
  ])("%s — 까닭과 내려받기, 다시 시도는 없다", async (_, over, text) => {
    render(show(source(over)));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "내려받기" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
  });

  test.each([
    ["암호", () => new PdfLocked(), "암호가 걸린 PDF라 열 수 없습니다"],
    ["깨짐", () => new PdfBroken(), "PDF를 읽지 못했습니다"],
  ])("PDF — %s", async (_, error, text) => {
    openPdf.mockRejectedValue(error());
    render(show(source({ kind: "pdf", name: "a.pdf" })));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "내려받기" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
  });

  test("PDF 를 여는 조각을 못 받은 것은 다시 시도할 수 있다", async () => {
    openPdf.mockRejectedValue(new Error("worker"));
    render(show(source({ kind: "pdf", name: "a.pdf" })));
    expect(await screen.findByText("파일을 불러오지 못했습니다")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "다시 시도" })).toBeInTheDocument();
  });

  test("글은 1MB 까지만 청하고, 잘렸으면 알린다 — 보내기 전이면 내려받으라고 하지 않는다", async () => {
    const load = vi.fn(() => ok("앞", true));
    const { rerender } = render(show(source({ load })));
    expect(await screen.findByText("앞부분 1MB만 보입니다. 전체는 내려받아 확인하세요")).toBeInTheDocument();
    expect(load).toHaveBeenCalledWith(expect.any(AbortSignal), 1_048_576);
    rerender(show(source({ id: "b", load, downloadHref: undefined })));
    expect(await screen.findByText("앞부분 1MB만 보입니다")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "내려받기" })).toBeNull();
  });

  test("「원문」은 꾸밀 수 있는 마크다운에만", async () => {
    const user = userEvent.setup();
    const md = { name: "a.md", kind: "markdown" as const };
    const { rerender } = render(show(source({ ...md, load: () => ok("# 제목") })));
    expect(await screen.findByRole("heading", { level: 1, name: "제목" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "원문" }));
    expect(screen.getByText("# 제목")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "꾸며 보기" }));
    expect(screen.getByRole("heading", { level: 1, name: "제목" })).toBeInTheDocument();

    rerender(show(source({ ...md, id: "big", load: () => ok("가".repeat(40_000)) })));
    expect(await screen.findByText(/^가가/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "원문" })).toBeNull();
    rerender(show(source({ id: "log" })));
    expect(await screen.findByText("로그 내용")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "원문" })).toBeNull();
  });

  test("이름의 방향 제어 문자를 걷고 격리한다", async () => {
    render(show(source({ name: "a\u202Egol.exe.log" })));
    expect(await screen.findByText("agol.exe.log", { selector: "bdi" })).toBeInTheDocument();
  });
});

describe("꾸미지 못하는 글과 그리다 난 예외", () => {
  const SLOW = "꾸미면 화면이 느려져 글자 그대로 보입니다";
  const md = { name: "a.md", kind: "markdown" as const };

  test("화면을 멈출 글은 글자 그대로 보이고 까닭을 알린다 — 「원문」은 없고, 다음 파일은 꾸민다", async () => {
    const deep = `${">".repeat(500)} 끝`;
    const { rerender } = render(show(source({ ...md, load: () => ok(deep) })));
    expect(await screen.findByText(SLOW)).toBeInTheDocument();
    expect(screen.getByText(deep, { selector: "pre" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "원문" })).toBeNull();
    rerender(show(source({ ...md, id: "b", load: () => ok("# 다음") })));
    expect(await screen.findByRole("heading", { name: "다음" })).toBeInTheDocument();
    expect(screen.queryByText(SLOW)).toBeNull();
    expect(screen.getByRole("button", { name: "원문" })).toBeInTheDocument();
  });

  test("꾸미면 아무것도 안 보이는 글은 까닭 없이 글자 그대로", async () => {
    render(show(source({ ...md, load: () => ok("[a]: https://x.test") })));
    expect(await screen.findByText("[a]: https://x.test", { selector: "pre" })).toBeInTheDocument();
    expect(screen.queryByText(SLOW)).toBeNull();
    expect(screen.queryByRole("button", { name: "원문" })).toBeNull();
  });

  test("글을 꾸미다 던지면 글자 그대로 — 머리와 초점은 산다", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(show(source({ ...md, load: () => ok(THROWS) })));
    expect(await screen.findByText(THROWS, { selector: "pre" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "내려받기" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "닫기" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "원문" })).toBeNull();
    expect(screen.getByRole("region", { name: "파일 내용" })).toHaveFocus();
    vi.restoreAllMocks();
  });

  test("PDF 를 그리다 던지면 까닭으로 바뀌고, 닫으면 문서를 놓는다", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = doc({ pageCount: THROWS_AT });
    openPdf.mockResolvedValue(broken);
    render(show(source({ kind: "pdf", name: "a.pdf" })));
    expect(await screen.findByText("PDF를 읽지 못했습니다")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "확대" })).toBeNull();
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
    expect(screen.getByRole("link", { name: "내려받기" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "파일 내용" })).toHaveFocus();
    cleanup();
    expect(broken.close).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});

describe("확대", () => {
  test("100·125·150·200·250·300% 이고 끝에서는 멈추되 초점을 잃지 않는다", async () => {
    const user = userEvent.setup();
    openPdf.mockResolvedValue(doc());
    render(show(source({ kind: "pdf", name: "a.pdf" })));
    const wider = await screen.findByRole("button", { name: "확대" });
    const narrower = screen.getByRole("button", { name: "축소" });
    expect(screen.getByText("1 / 12")).toBeInTheDocument();
    expect(narrower).toHaveAttribute("aria-disabled", "true");
    const seen = [screen.getByText(/^\d+%$/).textContent];
    for (let i = 0; i < 6; i++) {
      await user.click(wider);
      seen.push(screen.getByText(/^\d+%$/).textContent);
    }
    expect(seen).toEqual(["100%", "125%", "150%", "200%", "250%", "300%", "300%"]);
    expect(wider).toHaveAttribute("aria-disabled", "true");
    expect(wider).toHaveFocus();
    await user.click(narrower);
    expect(screen.getByText("250%")).toBeInTheDocument();
  });
});

describe("받는 중에 닫거나 바꿀 때", () => {
  test("닫으면 받기를 멈춘다", () => {
    const load = vi.fn<FileSource["load"]>(() => never);
    const { unmount } = render(show(source({ load })));
    expect(load.mock.calls[0]![0].aborted).toBe(false);
    unmount();
    expect(load.mock.calls[0]![0].aborted).toBe(true);
  });

  test("늦게 온 앞 파일은 보이지 않는다", async () => {
    let late!: (v: Awaited<ReturnType<FileSource["load"]>>) => void;
    const first = vi.fn<FileSource["load"]>(() => new Promise((r) => (late = r)));
    const { rerender } = render(show(source({ load: first })));
    rerender(show(source({ id: "b", name: "b.log", load: () => ok("나중 파일") })));
    expect(first.mock.calls[0]![0].aborted).toBe(true);
    expect(await screen.findByText("나중 파일")).toBeInTheDocument();
    await act(async () => late({ bytes: utf8("앞 파일"), truncated: false }));
    expect(screen.queryByText("앞 파일")).toBeNull();
    expect(screen.getByText("나중 파일")).toBeInTheDocument();
  });

  test("다른 파일을 받는 동안 앞 파일이 비치지 않는다", async () => {
    const { rerender } = render(show(source()));
    expect(await screen.findByText("로그 내용")).toBeInTheDocument();
    rerender(show(source({ id: "b", name: "b.log", load: () => never })));
    expect(screen.queryByText("로그 내용")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("불러오는 중…");
  });

  test("연 PDF 는 떠날 때 놓는다 — 떠난 뒤에 열린 것도", async () => {
    const opened = doc();
    openPdf.mockResolvedValueOnce(opened);
    const pdf = source({ kind: "pdf", name: "a.pdf" });
    const { unmount } = render(show(pdf));
    await screen.findByText("1 / 12");
    expect(opened.close).not.toHaveBeenCalled();
    unmount();
    expect(opened.close).toHaveBeenCalledTimes(1);

    const late = doc();
    let done!: (d: PdfDoc) => void;
    openPdf.mockReturnValueOnce(new Promise((r) => (done = r)));
    const second = render(show(pdf));
    await waitFor(() => expect(openPdf).toHaveBeenCalledTimes(2));
    second.unmount();
    await act(async () => done(late));
    expect(late.close).toHaveBeenCalledTimes(1);
  });
});

/** 여는 단추 줄 — 네 여는 곳이 쓰는 방식 그대로 */
function Buttons({ sources, onTriggerGone }: { sources: FileSource[]; onTriggerGone?: () => void }) {
  const { open, viewer } = useFileViewer(sources, { onTriggerGone });
  return (
    <>
      {sources.map((s) => (
        <button key={s.id} type="button" onClick={(e) => open(s.id, e.currentTarget)}>
          {s.name} 보기
        </button>
      ))}
      <button type="button">딴 단추</button>
      {viewer}
    </>
  );
}

describe("useFileViewer", () => {
  const A = source();
  const B = source({ id: "b", name: "b.log", load: () => ok("둘째 파일") });

  test("화면을 받는 동안의 창이 그대로 내용을 보인다 — 다시 뜨지 않는다", async () => {
    const user = userEvent.setup();
    render(<Buttons sources={[A]} />);
    await user.click(screen.getByRole("button", { name: "a.log 보기" }));
    const dialog = screen.getByRole("dialog", { name: "a.log" });
    const region = screen.getByRole("region", { name: "파일 내용" });
    expect(region).toHaveFocus();
    expect(await screen.findByText("로그 내용")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(region).toHaveFocus();
  });

  test("열면 내용에 초점, Esc 로 닫으면 연 단추로", async () => {
    const user = userEvent.setup();
    render(<Buttons sources={[A, B]} />);
    const trigger = screen.getByRole("button", { name: "b.log 보기" });
    await user.click(trigger);
    expect(await screen.findByText("둘째 파일")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("region", { name: "파일 내용" })).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  test("보던 것이 빠지면 닫히고, 돌아와도 저절로 열리지 않는다", async () => {
    const user = userEvent.setup();
    const gone = vi.fn();
    const { rerender } = render(<Buttons sources={[A, B]} onTriggerGone={gone} />);
    await user.click(screen.getByRole("button", { name: "b.log 보기" }));
    await screen.findByText("둘째 파일");
    rerender(<Buttons sources={[B]} onTriggerGone={gone} />);
    expect(screen.getByRole("dialog", { name: "b.log" })).toBeInTheDocument();
    rerender(<Buttons sources={[A]} onTriggerGone={gone} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(gone).toHaveBeenCalledTimes(1));
    rerender(<Buttons sources={[A, B]} onTriggerGone={gone} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("다른 조작 요소가 가져간 초점은 뺏지 않는다", async () => {
    const user = userEvent.setup();
    const gone = vi.fn();
    const { rerender } = render(<Buttons sources={[A, B]} onTriggerGone={gone} />);
    await user.click(screen.getByRole("button", { name: "b.log 보기" }));
    await screen.findByText("둘째 파일");
    rerender(<Buttons sources={[A]} onTriggerGone={gone} />);
    screen.getByRole("button", { name: "딴 단추", hidden: true }).focus();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(gone).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "딴 단추" })).toHaveFocus();
  });

  test("대화상자(폰의 스레드) 안에서 연 단추가 사라지면 — 초점이 그 대화상자 자신에 떨어져도 부른다", async () => {
    const user = userEvent.setup();
    const gone = vi.fn();
    let drop!: () => void;
    function Sheet() {
      const [sources, setSources] = useState([A, B]);
      drop = () => setSources([A]);
      return (
        <Dialog open>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>스레드</DialogTitle>
            <Buttons sources={sources} onTriggerGone={gone} />
          </DialogContent>
        </Dialog>
      );
    }
    render(<Sheet />);
    await user.click(screen.getByRole("button", { name: "b.log 보기" }));
    await screen.findByText("둘째 파일");
    act(() => drop());
    // 브라우저에서는 바깥 대화상자의 초점 가둠이 떨어진 초점을 제 상자로 가져간다 — jsdom 에서는 그러지 않아 흉내 낸다
    screen.getByRole("dialog", { name: "스레드" }).focus();
    await waitFor(() => expect(gone).toHaveBeenCalledTimes(1));
  });
});
