import { describe, expect, it } from "vitest";
import { DIFF_MAX_LINES, diffCounts, lineDiff, textLines } from "./lineDiff";

const lines = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} ${i}`).join("\n");

describe("lineDiff", () => {
  it("가운데 한 줄이 바뀌면 앞뒤는 same, 지운 줄이 더한 줄보다 먼저", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc")).toEqual([
      { type: "same", text: "a" },
      { type: "del", text: "b" },
      { type: "add", text: "B" },
      { type: "same", text: "c" },
    ]);
  });

  it("이어진 두 줄이 바뀌면 지운 줄끼리·더한 줄끼리 모인다", () => {
    expect(lineDiff("a\nb\nc\nd", "a\nB\nC\nd").map((l) => l.type)).toEqual([
      "same",
      "del",
      "del",
      "add",
      "add",
      "same",
    ]);
  });

  it("줄을 끼워 넣으면 뒤의 줄은 same 으로 남는다", () => {
    expect(lineDiff("a\nb", "a\nnew\nb")).toEqual([
      { type: "same", text: "a" },
      { type: "add", text: "new" },
      { type: "same", text: "b" },
    ]);
  });

  it("빈 before 는 전부 add, 빈 after 는 전부 del — 끝 줄바꿈은 줄로 세지 않는다", () => {
    expect(lineDiff("", "a\nb\n")).toEqual([
      { type: "add", text: "a" },
      { type: "add", text: "b" },
    ]);
    expect(lineDiff("a\nb\n", "")).toEqual([
      { type: "del", text: "a" },
      { type: "del", text: "b" },
    ]);
  });

  it.each([
    ["한 줄을 지움", "const x = 1;", "", { added: 0, removed: 1 }],
    ["두 줄을 지움", "a\nb", "", { added: 0, removed: 2 }],
    ["두 줄을 더함", "", "a\nb", { added: 2, removed: 0 }],
    ["빈 줄 하나를 더함", "", "\n", { added: 1, removed: 0 }],
  ])("줄바꿈 없이 끝나는 글과 빈 글 — %s", (_why, before, after, counts) => {
    expect(diffCounts(lineDiff(before, after))).toEqual(counts);
  });

  it("같은 글은 전부 same — 상한을 넘어도", () => {
    expect(lineDiff("a\nb", "a\nb").map((l) => l.type)).toEqual(["same", "same"]);
    expect(lineDiff("", "")).toEqual([]);
    const over = lines(501, "줄");
    expect(diffCounts(lineDiff(over, over))).toEqual({ added: 0, removed: 0 });
  });

  it("양쪽 다 줄바꿈으로 끝나면 빈 마지막 줄이 없고, 한쪽만이면 그 차이가 보인다", () => {
    expect(lineDiff("a\n", "b\n")).toEqual([
      { type: "del", text: "a" },
      { type: "add", text: "b" },
    ]);
    expect(lineDiff("a\n", "a")).toEqual([
      { type: "same", text: "a" },
      { type: "del", text: "" },
    ]);
  });

  it("상한까지는 비교하고, 한쪽이라도 넘으면 same 없이 del 전부 뒤에 add 전부", () => {
    expect(DIFF_MAX_LINES).toBe(500);
    const at = lines(500, "줄");
    expect(lineDiff(at, at).every((l) => l.type === "same")).toBe(true);

    const over = lines(501, "줄");
    const diff = lineDiff(over, "줄 0\n줄 1");
    expect(diff.slice(0, 501).every((l) => l.type === "del")).toBe(true);
    expect(diff.slice(501)).toEqual([
      { type: "add", text: "줄 0" },
      { type: "add", text: "줄 1" },
    ]);
    expect(diffCounts(lineDiff("줄 0", over))).toEqual({ added: 501, removed: 1 });
  });
});

it("diffCounts 는 더한 줄과 지운 줄만 센다", () => {
  expect(diffCounts(lineDiff("a\nb\nc", "a\nB\nC2\nc"))).toEqual({ added: 2, removed: 1 });
});

it("textLines 는 끝 줄바꿈 하나를 줄로 세지 않는다", () => {
  expect(textLines("")).toEqual([]);
  expect(textLines("a\nb\n")).toEqual(["a", "b"]);
  expect(textLines("a\n\n")).toEqual(["a", ""]);
});
