import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AppDialog } from "./app-dialog";
import { IconTooltip } from "./icon-tooltip";
import { passEscapeThroughTooltip } from "./tooltipEscape";

const Plain = ({ label = "더 보기" }: { label?: string }) => (
  <IconTooltip label={label}>
    <button type="button" aria-label="더 보기" data-kind="plain">
      ⋯
    </button>
  </IconTooltip>
);

it("키보드로 초점이 가면 뜨고, 단추의 속성과 이름은 그대로다", async () => {
  render(<Plain label="다른 설명" />);
  await userEvent.tab();
  expect(await screen.findByRole("tooltip")).toHaveTextContent("다른 설명");
  const button = screen.getByRole("button", { name: "더 보기" });
  expect(button).toHaveAttribute("data-kind", "plain");
  expect(button).toHaveAccessibleDescription("다른 설명");
});

it("클릭으로 간 초점에는 뜨지 않는다", async () => {
  render(<Plain />);
  await userEvent.click(screen.getByRole("button"));
  await act(() => new Promise((r) => setTimeout(r, 400)));
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("label 이 없으면 자식 그대로다", () => {
  render(
    <IconTooltip label={undefined}>
      <button type="button">글</button>
    </IconTooltip>,
  );
  expect(screen.getByRole("button", { name: "글" })).toBeInTheDocument();
});

it("툴팁이 떠 있어도 Esc 한 번에 대화상자가 닫힌다", async () => {
  const stop = passEscapeThroughTooltip();
  const onOpenChange = vi.fn();
  render(
    <AppDialog open onOpenChange={onOpenChange} title="대화상자">
      <Plain />
    </AppDialog>,
  );
  await userEvent.tab();
  act(() => screen.getByRole("button", { name: "더 보기" }).focus());
  await screen.findByRole("tooltip");
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(onOpenChange).toHaveBeenCalledWith(false);
  stop();
});

it("Esc 는 툴팁만 닫고 아래 화면에도 그대로 간다", async () => {
  const stop = passEscapeThroughTooltip();
  const seen = vi.fn((e: KeyboardEvent) => e.defaultPrevented);
  document.addEventListener("keydown", seen);
  render(<Plain />);
  await userEvent.tab();
  await screen.findByRole("tooltip");
  seen.mockClear();
  await userEvent.keyboard("{Escape}");
  document.removeEventListener("keydown", seen);
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(seen).toHaveReturnedWith(false);
  stop();
});
