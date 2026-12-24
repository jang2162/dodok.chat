import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { IconTooltip } from "./icon-tooltip";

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
