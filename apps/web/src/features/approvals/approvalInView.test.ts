import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalInView, decisionInView, useOffscreenApprovals } from "./approvalInView";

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

describe("decisionInView", () => {
  /** 단추(높이 30)의 위 끝이 `tops` 인 카드 — 카드의 아래 끝은 마지막 단추보다 11px 아래 */
  const cardWith = (...tops: number[]) => {
    const card = document.createElement("div");
    const box = card.appendChild(document.createElement("div"));
    box.dataset.slot = "approval-decisions";
    for (const top of tops)
      box.appendChild(document.createElement("button")).getBoundingClientRect = () =>
        ({ top, bottom: top + 30 }) as DOMRect;
    card.getBoundingClientRect = () => ({ top: 0, bottom: (tops.at(-1) ?? 0) + 41 }) as DOMRect;
    return card;
  };
  it.each([
    ["카드의 여백만 잘림", [665], true],
    ["단추가 절반 못 되게 잘림", [684], true],
    ["단추가 절반 넘게 잘림", [686], false],
    ["아랫줄 단추가 화면 밖", [660, 698], false],
    ["위로 지나감", [84], false],
  ])("%s", (_, tops, expected) => {
    expect(decisionInView(cardWith(...tops), view)).toBe(expected);
  });
});

describe("useOffscreenApprovals", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** 스크롤 영역(0~100)과 카드 하나 — 카드의 자리는 `place` 로 옮긴다 */
  const setup = () => {
    const root = document.createElement("div");
    const card = document.createElement("div");
    card.dataset.approvalId = "a1";
    root.append(card);
    const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
    root.getBoundingClientRect = () => rect(0, 100);
    const place = (top: number) => {
      card.getBoundingClientRect = () => rect(top, top + 50);
    };
    const ids = ["a1"];
    const ref = { current: root };
    return { place, render: () => renderHook(() => useOffscreenApprovals(ref, ids)) };
  };

  it("잠깐(새 카드가 재어지고 끝으로 맞춰지는 몇 프레임) 잘린 카드는 알리지 않는다", () => {
    const { place, render } = setup();
    place(80);
    const { result } = render();
    act(() => void vi.advanceTimersByTime(100));
    expect(result.current.offscreen).toEqual([]);
    place(50);
    act(() => void vi.advanceTimersByTime(1000));
    expect(result.current.offscreen).toEqual([]);
  });

  it("처음과 200ms 뒤에 다 화면 밖이면 알리고, 들어오면 다음 프레임에 거둔다", () => {
    const { place, render } = setup();
    place(80);
    const { result } = render();
    act(() => void vi.advanceTimersByTime(300));
    expect(result.current.offscreen).toEqual(["a1"]);
    place(50);
    act(() => {
      result.current.measure();
      vi.advanceTimersByTime(20);
    });
    expect(result.current.offscreen).toEqual([]);
  });
});
