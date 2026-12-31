import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPortal } from "react-dom";
import { toast } from "@/ui/toast";
import { FileDropZone } from "@/features/attachments/FileDropZone";
import { DROP_FOLDER, useFileDrop, useFileDropTarget } from "./fileDrop";

const STALE_MS = 1000;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const received = { main: vi.fn(), thread: vi.fn() };
afterEach(() => {
  received.main.mockReset();
  received.thread.mockReset();
});

function Box({ id }: { id: "main" | "thread" }) {
  useFileDropTarget(received[id]);
  return (
    <div data-slot="composer">
      <input aria-label={`${id} 입력`} />
    </div>
  );
}

function Page({ blocked, thread = true }: { blocked?: string; thread?: boolean }) {
  useFileDrop();
  return (
    <div>
      <nav data-testid="sidebar">사이드바</nav>
      <FileDropZone label="‘결제’에 첨부" blocked={blocked}>
        <p data-testid="list">목록</p>
        <p data-testid="list2">둘째 글</p>
        <Box id="main" />
        {createPortal(<div data-testid="dialog">크게 보기</div>, document.body)}
      </FileDropZone>
      {thread && (
        <FileDropZone label="스레드에 첨부">
          <p data-testid="replies">답글</p>
          <Box id="thread" />
        </FileDropZone>
      )}
    </div>
  );
}

const png = () => new File(["x"], "a.png");
const files = (...list: File[]) => ({
  dataTransfer: { types: ["Files"], files: list, dropEffect: "copy" },
});
const text = () => ({
  dataTransfer: { types: ["text/plain"], files: [], getData: () => "글", dropEffect: "copy" },
});
const over = (id: string) => {
  const init = files();
  const free = fireEvent.dragOver(screen.getByTestId(id), init);
  return { prevented: !free, effect: init.dataTransfer.dropEffect };
};
const mainLabel = () => screen.queryByText("‘결제’에 첨부");
const threadLabel = () => screen.queryByText("스레드에 첨부");
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe("받는 자리", () => {
  it("끌고 있는 칸에만 표시와 한도가 보이고, 낭독기에는 숨긴다", () => {
    render(<Page />);
    expect(over("list")).toEqual({ prevented: true, effect: "copy" });
    expect(mainLabel()).toBeInTheDocument();
    expect(threadLabel()).toBeNull();
    expect(
      screen.getByText("한 번에 10개까지. 사진은 5\u00a0MB, 그 밖의 파일은 20\u00a0MB까지", {
        normalizer: (s) => s,
      }),
    ).toBeInTheDocument();
    expect(mainLabel()?.closest("[aria-hidden=true]")).not.toBeNull();

    over("replies");
    expect(mainLabel()).toBeNull();
    expect(threadLabel()).toBeInTheDocument();
  });

  it("놓은 칸의 입력칸이 받고 표시가 사라진다", () => {
    render(<Page />);
    over("replies");
    const a = png();
    expect(fireEvent.drop(screen.getByTestId("replies"), files(a))).toBe(false);
    expect(received.thread).toHaveBeenCalledExactlyOnceWith([a]);
    expect(received.main).not.toHaveBeenCalled();
    expect(threadLabel()).toBeNull();
  });

  it("폴더는 거르고 알린다. 폴더뿐이면 넘기지 않는다", () => {
    const info = vi.spyOn(toast, "info");
    render(<Page />);
    const folder = new File([], "사진첩");
    const item = { kind: "file", getAsFile: () => folder, webkitGetAsEntry: () => ({ isDirectory: true }) };
    fireEvent.drop(screen.getByTestId("list"), {
      dataTransfer: { types: ["Files"], files: [folder], items: [item] },
    });
    expect(info).toHaveBeenCalledWith(DROP_FOLDER, expect.anything());
    expect(received.main).not.toHaveBeenCalled();
  });

  it("입력칸이 내려간 칸은 받지 않는다", () => {
    const { rerender } = render(<Page />);
    over("replies");
    rerender(<Page thread={false} />);
    expect(threadLabel()).toBeNull();
    rerender(<Page />);
    expect(threadLabel()).toBeNull();
  });
});

describe("받지 않는 자리", () => {
  it("쓸 수 없는 대화는 이유를 보인다. drop 이 와도(WKWebView 는 none 이어도 준다) 버린다", () => {
    render(<Page blocked="보관된 채널에는 첨부할 수 없습니다" />);
    expect(over("list")).toEqual({ prevented: true, effect: "none" });
    expect(screen.getByText("보관된 채널에는 첨부할 수 없습니다")).toBeInTheDocument();
    expect(mainLabel()).toBeNull();
    expect(fireEvent.drop(screen.getByTestId("list"), files(png()))).toBe(false);
    expect(received.main).not.toHaveBeenCalled();
    expect(screen.queryByText("보관된 채널에는 첨부할 수 없습니다")).toBeNull();
  });

  it.each(["sidebar", "dialog"])("%s 는 조용히 막는다. 칸 안에서 그린 창도 칸이 아니다", (id) => {
    const info = vi.spyOn(toast, "info");
    render(<Page />);
    over("list");
    expect(over(id)).toEqual({ prevented: true, effect: "none" });
    expect(mainLabel()).toBeNull();
    expect(fireEvent.drop(screen.getByTestId(id), files(png()))).toBe(false);
    expect(received.main).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("글 끌기는 브라우저에 맡긴다", () => {
    render(<Page />);
    const box = screen.getByLabelText("main 입력");
    expect(fireEvent.dragOver(box, text())).toBe(true);
    expect(mainLabel()).toBeNull();
    expect(fireEvent.drop(box, text())).toBe(true);
  });

  it("앱 안의 사진을 끌 때는 입력칸 위에서만 받는다. 메시지 위에서는 표시도 없다", () => {
    render(<Page />);
    const list = screen.getByTestId("list");
    fireEvent.dragStart(list);
    expect(over("list")).toEqual({ prevented: true, effect: "none" });
    expect(mainLabel()).toBeNull();
    fireEvent.dragOver(screen.getByLabelText("main 입력"), files());
    expect(mainLabel()).toBeInTheDocument();
    fireEvent.dragEnd(list);
    expect(mainLabel()).toBeNull();
    // 다음에 밖에서 끌어 온 파일은 어디서든 받는다
    over("list");
    expect(mainLabel()).toBeInTheDocument();
  });
});

describe("깜빡임과 남는 표시", () => {
  // 브라우저가 주는 순서 — 새 요소의 dragenter, 옛 요소의 dragleave, 그다음에야 dragover. WebKit 은 relatedTarget 이 늘 null 이다
  const enter = (id: string) => fireEvent.dragEnter(screen.getByTestId(id), files());
  const leave = (id: string) =>
    fireEvent.dragLeave(screen.getByTestId(id), { ...files(), relatedTarget: null });

  it("칸 안에서 옮기는 동안은 다음 dragover 가 늦어도 꺼지지 않는다", () => {
    render(<Page />);
    enter("list");
    over("list");
    enter("list2");
    leave("list");
    expect(mainLabel()).toBeInTheDocument();
    wait(STALE_MS - 1);
    expect(mainLabel()).toBeInTheDocument();
    over("list2");
    expect(mainLabel()).toBeInTheDocument();
  });

  it("창 밖으로 나가면 바로 꺼진다", () => {
    render(<Page />);
    enter("list");
    over("list");
    enter("list2");
    leave("list");
    over("list2");
    leave("list2");
    expect(mainLabel()).toBeNull();
    expect(document.documentElement).not.toHaveAttribute("data-file-drag");
  });

  it("Esc 를 누르면 꺼진다", () => {
    render(<Page />);
    over("list");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(mainLabel()).toBeNull();
  });

  it("아무 끝 신호 없이 dragover 가 1초 끊기면 꺼진다", () => {
    render(<Page />);
    over("list");
    wait(STALE_MS - 1);
    over("list");
    wait(STALE_MS - 1);
    expect(mainLabel()).toBeInTheDocument();
    wait(1);
    expect(mainLabel()).toBeNull();
  });
});

it("파일을 끄는 동안만 iframe 이 끌기를 삼키지 않게 표시를 둔다", () => {
  render(<Page />);
  expect(document.documentElement).not.toHaveAttribute("data-file-drag");
  over("sidebar");
  expect(document.documentElement).toHaveAttribute("data-file-drag");
  fireEvent.drop(screen.getByTestId("sidebar"), files(png()));
  expect(document.documentElement).not.toHaveAttribute("data-file-drag");
});

it("내려가면 듣기를 멈추고 표시를 지운다", () => {
  const outside = document.body.appendChild(document.createElement("div"));
  const { unmount } = render(<Page />);
  over("list");
  expect(fireEvent.dragOver(outside, files())).toBe(false);
  unmount();
  expect(document.documentElement).not.toHaveAttribute("data-file-drag");
  expect(fireEvent.drop(outside, files(png()))).toBe(true);
  outside.remove();
});
