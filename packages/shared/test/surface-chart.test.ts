import { describe, expect, it } from "vitest";
import { chartView, type StoredSurfaceComponent, SurfaceError, validateSurface } from "../src";

const chart = (over: object = {}): StoredSurfaceComponent => ({
  id: "root",
  component: "Chart",
  label: "날짜별 비용($)",
  type: "bar",
  columns: ["날짜", "맥북매니저", "배포봇"],
  rows: [
    ["2026-12-30", 12.4, 3.1],
    ["2026-12-31", 14.9, ""],
  ],
  ...over,
});
const check = (over: object = {}) => validateSurface({ components: [chart(over)], dataModel: {} });
const view = (over: object = {}) => chartView(chart(over) as never, {});

describe("Chart 의 검사", () => {
  it("계열 4개, 줄 100개, 기준선 하나까지", () => {
    check({ target: { label: "예산", value: 15 } });
    check({ rows: [] });
    check({ rows: { "@path": "/later" } });
    check({ columns: ["a", "b", "c", "d", "e"], rows: Array(100).fill(["x", 1, 2, 3, 4]) });
    check({
      type: "share",
      columns: ["종류", "크기"],
      rows: [
        ["첨부", 21.4],
        ["로그", 0],
      ],
    });
  });

  it.each<[string, object, string]>([
    ["계열 다섯", { columns: ["a", "b", "c", "d", "e", "f"], rows: [] }, "계열은 4개까지"],
    ["계열 없음", { columns: ["a"], rows: [] }, "이름 하나와 숫자 열"],
    ["줄 101개", { rows: Array(101).fill(["x", 1, 2]) }, "100개까지"],
    ["모르는 종류", { type: "pie" }, "type"],
    ["칸이 모자람", { rows: [["a", 1]] }, "1번째 줄은 칸이 2개입니다. 열은 3개입니다"],
    ["글로 쓴 숫자", { rows: [["a", "1", 2]] }, "1번째 줄 2번째 칸은 숫자여야 합니다"],
    ["빈 이름", { rows: [["", 1, 2]] }, "1번째 칸은 이름이나 날짜여야 합니다"],
    ["비율의 계열 둘", { type: "share" }, "share 는 숫자 열이 하나"],
    ["비율의 음수", { type: "share", columns: ["a", "b"], rows: [["x", -1]] }, "0보다 작은 값"],
    [
      "비율의 기준선",
      { type: "share", columns: ["a", "b"], rows: [], target: { label: "a", value: 1 } },
      "target 을 쓸 수 없습니다",
    ],
    ["기준선의 모양", { target: 15 }, "{label, value}"],
    ["rows 가 없음", { rows: undefined }, "rows 가 없습니다"],
  ])("%s 은 거절한다", (_, over, message) => {
    expect(() => check(over)).toThrow(SurfaceError);
    expect(() => check(over)).toThrow(message);
  });
});

describe("chartView", () => {
  it("빈칸은 0 이 아니라 값 없음이다", () => {
    expect(view().points[1]).toMatchObject({ name: "12월 31일", values: [14.9, null] });
  });
  it("모두 날짜면 순서대로 놓고, 해가 다르면 해도 적는다", () => {
    const v = view({
      rows: [
        ["2027-01-02", 1, 1],
        ["2026-12-31", 2, 2],
      ],
    });
    expect(v.points.map((p) => p.name)).toEqual(["2026년 12월 31일", "2027년 1월 2일"]);
    expect(v.dated).toBe(true);
  });
  it("없는 날짜나 겹친 날짜, 이름이 섞이면 적힌 순서 그대로 둔다", () => {
    for (const names of [
      ["2026-02-30", "2026-01-01"],
      ["2026-01-02", "2026-01-02"],
      ["2026-01-02", "합"],
    ]) {
      const v = view({ rows: names.map((n) => [n, 1, 1]) });
      expect([v.dated, ...v.points.map((p) => p.name)]).toEqual([false, ...names]);
    }
  });
  it("저장된 값이 깨져 있어도 읽는다", () => {
    const v = view({ rows: [["a"], 3, [4, "x", 2]], target: "x" });
    expect(v.points.map((p) => [p.name, ...p.values])).toEqual([
      ["a", null, null],
      ["4", null, 2],
    ]);
    expect(v.target).toBeUndefined();
  });
});
