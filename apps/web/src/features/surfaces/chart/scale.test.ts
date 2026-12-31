import { describe, expect, it } from "vitest";
import { extentOf, formatterFor, spreadLabels, stack, tickText, ticksOf } from "./scale";

describe("눈금", () => {
  it.each([
    [0, 24.6, [0, 10, 20, 30]],
    [-5, 8, [-5, 0, 5, 10]],
    [0, 0.3, [0, 0.1, 0.2, 0.3]],
    [0, 0, [0, 0.25, 0.5, 0.75, 1]],
    [5, 5, [4, 6, 8, 10]],
    [0, 4812, [0, 2000, 4000, 6000]],
  ])("%s 부터 %s", (lo, hi, ticks) => {
    const got = ticksOf(lo, hi);
    expect(got[0]).toBeLessThanOrEqual(lo);
    expect(got.at(-1)).toBeGreaterThanOrEqual(hi);
    if (lo !== hi) expect(got).toEqual(ticks);
  });
  it("아주 크거나 작아도 눈금이 몇 개뿐이고 모두 다르다", () => {
    for (const [lo, hi] of [
      [0, 1e15],
      [0, 1e-9],
      [-3e8, 7],
      [1e6, 1e6 + 1],
      [-7, -7],
    ] as const) {
      const t = ticksOf(lo, hi);
      expect(new Set(t).size, `${lo} ${hi}`).toBe(t.length);
      expect(t.length).toBeLessThan(9);
      expect(t.length).toBeGreaterThan(1);
    }
  });
  it("1만부터 줄여 적는다", () => {
    expect([0, 9000, 1_200_000, -20_000].map(tickText)).toEqual(["0", "9,000", "120만", "-2만"]);
  });
});

it("막대는 0 부터, 선은 폭이 아주 작을 때만 가까이 본다", () => {
  expect(extentOf([98, 101], true)).toEqual([0, 101]);
  expect(extentOf([98, 101], false)).toEqual([98, 101]);
  expect(extentOf([40, 100], false)).toEqual([0, 100]);
  expect(extentOf([-3, 5], false)).toEqual([-3, 5]);
  expect(extentOf([7, 7], false)).toEqual([0, 7]);
  expect(extentOf([], false)).toEqual([0, 1]);
});

it("음수는 0 아래로 쌓고, 0 과 빈 값은 건너뛰고, 바깥 끝을 표시한다", () => {
  expect(stack([3, -2, null, 0, 4])).toEqual([
    { series: 0, from: 0, to: 3, end: false },
    { series: 1, from: 0, to: -2, end: true },
    { series: 4, from: 3, to: 7, end: true },
  ]);
});

it("축 이름은 겹치지 않게 고르고 끝은 늘 있다", () => {
  expect(spreadLabels([0, 10, 20, 30, 40], 20)).toEqual([0, 2, 4]);
  expect(spreadLabels([0, 10, 20, 30], 20)).toEqual([0, 3]);
  expect(spreadLabels([5], 20)).toEqual([0]);
  expect(spreadLabels([0, 5], 20)).toEqual([1]);
  expect(spreadLabels([], 20)).toEqual([]);
});

it("값의 소수 자릿수를 맞추고 없는 값은 줄로 적는다", () => {
  const f = formatterFor([1.25, 3, null]);
  expect([f(3), f(1234.5), f(null)]).toEqual(["3.00", "1,234.50", "-"]);
});
