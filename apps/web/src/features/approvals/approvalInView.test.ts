import { describe, expect, it } from "vitest";
import { approvalInView } from "./approvalInView";

const view = { top: 100, bottom: 700 };

describe("approvalInView", () => {
  it.each([
    ["안에 다 있음", { top: 200, bottom: 400 }, true],
    ["아래 끝이 딱 맞음", { top: 500, bottom: 700 }, true],
    ["아래로 잘림 — 결정 단추가 안 보인다", { top: 600, bottom: 760 }, false],
    ["위로 지나감", { top: -200, bottom: 100 }, false],
    ["화면보다 긴 카드의 아래 끝이 보임", { top: -400, bottom: 650 }, true],
  ])("%s", (_, card, expected) => {
    expect(approvalInView(card, view)).toBe(expected);
  });
});
