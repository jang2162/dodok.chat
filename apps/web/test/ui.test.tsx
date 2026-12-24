import { Dialog } from "@develma/ui";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

it("ui 의 대화상자가 jsdom 에서 열린다", () => {
  render(
    <Dialog isOpen title="제목">
      본문
    </Dialog>,
  );
  expect(screen.getByRole("dialog", { name: "제목" })).toHaveTextContent("본문");
});
