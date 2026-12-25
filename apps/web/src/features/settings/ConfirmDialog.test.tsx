import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "./ConfirmDialog";

/** 확인을 누르면 진행 중이 되고, `finish` 로 끝낸다(실패 — 대화상자는 열린 채) */
function Harness({ onConfirm, pends = true }: { onConfirm: () => void; pends?: boolean }) {
  const [pending, setPending] = useState(false);
  return (
    <>
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="토큰 삭제"
        description="되돌릴 수 없습니다"
        confirmLabel="삭제"
        pendingLabel="삭제하는 중…"
        pending={pending}
        destructive
        onConfirm={() => {
          onConfirm();
          if (pends) setPending(true);
        }}
      />
      <button type="button" onClick={() => setPending(false)}>
        finish
      </button>
    </>
  );
}

describe("ConfirmDialog", () => {
  it("확인을 같은 틱에 두 번 눌러도 한 번만 부른다 — 진행이 끝나면 다시 누를 수 있다", async () => {
    const onConfirm = vi.fn();
    render(<Harness onConfirm={onConfirm} />);
    const dialog = screen.getByRole("alertdialog", { name: "토큰 삭제" });
    const confirm = within(dialog).getByRole("button", { name: "삭제" });
    // 다시 그리기 전 같은 틱의 두 번 — 한 act 안이라 첫 누름의 setPending 이 아직 그려지지 않았다
    act(() => {
      confirm.click();
      confirm.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole("button", { name: "삭제하는 중…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "finish", hidden: true }));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    fireEvent.click(within(dialog).getByRole("button", { name: "삭제" }));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it("진행 중이 되지 않은 확인(그려지기 전에 끝난 요청 등)은 한 틱 뒤 다시 누를 수 있다", async () => {
    const onConfirm = vi.fn();
    render(<Harness onConfirm={onConfirm} pends={false} />);
    const confirm = within(screen.getByRole("alertdialog", { name: "토큰 삭제" })).getByRole("button", {
      name: "삭제",
    });
    act(() => {
      confirm.click();
      confirm.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it("진행 중에도 확인 버튼이 초점을 지키고, 실패로 끝나면 연 채로 그대로 다시 누를 수 있다", async () => {
    const onConfirm = vi.fn();
    render(<Harness onConfirm={onConfirm} />);
    const dialog = screen.getByRole("alertdialog", { name: "토큰 삭제" });
    const confirm = within(dialog).getByRole("button", { name: "삭제" });
    act(() => confirm.focus());
    fireEvent.click(confirm);
    // `disabled` 면 브라우저가 초점을 body 로 버린다 — `aria-disabled` 로만 잠근다
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "finish", hidden: true }));
    await waitFor(() => expect(confirm).not.toHaveAttribute("aria-disabled"));
    expect(confirm).toHaveFocus();
  });

  it.each([
    ["진행 없이", false],
    ["진행이 끝나며", true],
  ])("%s 성공해 닫힌 뒤 다시 열어도 「취소」 한 번에 닫힌다", async (_, pends) => {
    function Reopen() {
      const [open, setOpen] = useState(true);
      const [pending, setPending] = useState(false);
      const succeed = () => {
        setPending(false);
        setOpen(false);
      };
      return (
        <>
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="역할 바꾸기"
            description="바로 적용됩니다"
            confirmLabel="변경"
            pending={pending}
            onConfirm={() => (pends ? setPending(true) : succeed())}
          />
          <button type="button" onClick={succeed}>
            성공
          </button>
          <button type="button" onClick={() => setOpen(true)}>
            다시 열기
          </button>
        </>
      );
    }
    render(<Reopen />);
    const tick = () => act(() => new Promise((r) => setTimeout(r, 0)));
    fireEvent.click(screen.getByRole("button", { name: "변경" }));
    if (pends) fireEvent.click(screen.getByRole("button", { name: "성공", hidden: true }));
    await tick();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "다시 열기" }));
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("되돌릴 수 없는 확인의 첫 초점은 취소다", () => {
    render(<Harness onConfirm={() => {}} />);
    expect(screen.getByRole("button", { name: "취소" })).toHaveFocus();
  });

  it("진행이 끝났을 때 초점이 다른 곳에 있으면 건드리지 않는다", () => {
    render(<Harness onConfirm={() => {}} />);
    const dialog = screen.getByRole("alertdialog", { name: "토큰 삭제" });
    fireEvent.click(within(dialog).getByRole("button", { name: "삭제" }));
    const cancel = within(dialog).getByRole("button", { name: "취소" });
    act(() => cancel.focus());
    fireEvent.click(screen.getByRole("button", { name: "finish", hidden: true }));
    expect(cancel).toHaveFocus();
  });

  it.each([
    ["메시지 목록 안이면 스크롤하지 않는다 — 새 글에 밀려난 단추로 화면이 끌려가지 않게", true],
    ["그 밖에서는 단추가 보이게 스크롤한다", false],
  ])("닫으면 초점이 연 단추로 돌아간다 — %s", async (_, inList) => {
    function Opener() {
      const [open, setOpen] = useState(false);
      const opener = useRef<HTMLButtonElement>(null);
      return (
        <div data-scroller={inList ? "" : undefined}>
          <button type="button" ref={opener} onClick={() => setOpen(true)}>
            열기
          </button>
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="메시지를 삭제할까요?"
            description="되돌릴 수 없습니다"
            confirmLabel="삭제"
            returnFocus={opener}
            onConfirm={() => {}}
          />
        </div>
      );
    }
    render(<Opener />);
    const opener = screen.getByRole("button", { name: "열기" });
    fireEvent.click(opener);
    const focus = vi.spyOn(opener, "focus");
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    await waitFor(() => expect(opener).toHaveFocus());
    expect(focus.mock.calls).toEqual([[{ preventScroll: inList }]]);
  });
});
