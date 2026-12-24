import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { toast } from "@/ui/toast";
import { ToastRegion } from "@develma/ui";
import { AGENT, msg, uid, USER } from "../../../test/fixtures";
import { authorsClient, renderWithClient } from "../../../test/messages";
import { stubEditorDom } from "../../../test/domStubs";
import { copyMessageText, messageText, TEXT_COPIED, TEXT_COPY_FAILED } from "./copyText";
import { MessageItem } from "./MessageItem";

const UNKNOWN = uid(9_999);
const mention = (kind: "a" | "u", id: string) =>
  kind === "a" && id === AGENT ? "dev" : kind === "u" && id === USER ? "mia" : undefined;

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const spy = vi.fn(writeText);
  Object.defineProperty(navigator, "clipboard", { value: { writeText: spy }, configurable: true });
  return spy;
}
const denied = async () => {
  throw new Error("denied");
};

let restore: () => void;
beforeEach(() => {
  restore = stubEditorDom();
});
afterEach(() => {
  toast.clear();
  restore();
});

describe("messageText", () => {
  it("마크다운은 그대로 — 제목·코드 펜스·빈 줄·들여쓰기·링크", () => {
    const md =
      "# 제목\n\n- **굵게**\n  - [링크](https://example.com)\n\n```ts\nconst a = `b`;\n```\n---\n끝\n";
    expect(messageText(md, mention)).toBe(md);
  });

  it("멘션 토큰만 @핸들 로 푼다 — 모르는 id 는 @?", () => {
    expect(messageText(`<@a:${AGENT}> 와 <@u:${USER}>\n<@a:${UNKNOWN}> 확인`, mention)).toBe(
      "@dev 와 @mia\n@? 확인",
    );
  });
});

describe("copyMessageText", () => {
  it("클립보드에 쓰고 「글을 복사했습니다」", async () => {
    const write = stubClipboard(async () => {});
    render(<ToastRegion />);
    await copyMessageText("# 원문\n둘째 줄");
    expect(write).toHaveBeenCalledWith("# 원문\n둘째 줄");
    expect(TEXT_COPIED).toBe("글을 복사했습니다");
    expect(await screen.findByText(TEXT_COPIED)).toBeInTheDocument();
  });

  it("막히면 안내와 함께 줄바꿈까지 그대로 선택된 읽기 전용 칸을 띄운다", async () => {
    stubClipboard(denied);
    render(<ToastRegion />);
    await copyMessageText("# 원문\n둘째 줄");
    expect(TEXT_COPY_FAILED).toBe("글을 복사하지 못했습니다 — 아래 글을 복사하세요");
    expect(await screen.findByText(TEXT_COPY_FAILED)).toBeInTheDocument();
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "메시지 글" });
    expect(field).toHaveValue("# 원문\n둘째 줄");
    expect(field).toHaveAttribute("readonly");
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, "# 원문\n둘째 줄".length]);
  });
});

describe("「더보기」의 「글 복사」", () => {
  async function pickCopy(user: ReturnType<typeof userEvent.setup>) {
    screen.getByRole("button", { name: "더보기" }).focus();
    await user.keyboard("{Enter}");
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "글 복사" }));
  }

  it("화면 글이 아니라 마크다운 원문을 복사한다", async () => {
    const user = userEvent.setup();
    const write = stubClipboard(async () => {});
    renderWithClient(<MessageItem message={msg(1, { bodyMd: `<@a:${AGENT}> **굵게**` })} head />);
    await pickCopy(user);
    expect(write).toHaveBeenCalledWith("@dev **굵게**");
  });

  it("막혔을 때 메뉴가 닫히며 초점을 「더보기」로 되가져가지 않는다 — 선택된 칸에 남는다", async () => {
    const user = userEvent.setup();
    stubClipboard(denied);
    renderWithClient(
      <>
        <MessageItem message={msg(1, { bodyMd: "본문" })} head />
        <ToastRegion />
      </>,
      authorsClient(),
    );
    await pickCopy(user);
    const field = await screen.findByRole("textbox", { name: "메시지 글" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // 메뉴의 초점 되돌리기는 언마운트 뒤 다음 그림에 온다
    await new Promise((r) => setTimeout(r, 100));
    expect(field).toHaveFocus();
  });
});
