import { ToastRegion } from "@develma/ui";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/ui/toast";
import { uid } from "../../../test/fixtures";
import { copyId } from "./copyId";

const ID = uid(4_001);

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const spy = vi.fn(writeText);
  Object.defineProperty(navigator, "clipboard", { value: { writeText: spy }, configurable: true });
  return spy;
}
afterEach(() => toast.clear());

describe("copyId", () => {
  it("ID 만 복사한다 — channel: 을 붙이지 않는다", async () => {
    const write = stubClipboard(async () => {});
    render(<ToastRegion />);
    await copyId("세션 ID", ID);
    expect(write.mock.calls).toEqual([[ID]]);
    expect(await screen.findByText("세션 ID를 복사했습니다")).toBeInTheDocument();
  });

  it("막히면 ID 가 선택된 읽기 전용 칸을 띄운다", async () => {
    stubClipboard(async () => {
      throw new Error("denied");
    });
    render(<ToastRegion />);
    await copyId("채널 ID", ID);
    expect(
      await screen.findByText("채널 ID를 복사하지 못했습니다. 아래에서 직접 복사하세요."),
    ).toBeInTheDocument();
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "채널 ID" });
    expect(field).toHaveValue(ID);
    expect(field).toHaveAttribute("readonly");
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, ID.length]);
  });
});
