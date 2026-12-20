import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { HighlightResult, LanguageId } from "./codeHighlight";
import { createShikiEngine, type ShikiEngine } from "./shikiEngine";

let engine: ShikiEngine;
beforeAll(async () => {
  engine = await createShikiEngine();
  for (const lang of ["typescript", "python", "css", "json"] as const) await engine.loadLanguage(lang);
});
afterEach(() => vi.restoreAllMocks());

/** 느린 머신에서도 시간 상한에 닿지 않게 */
const paint = (code: string, lang: LanguageId, ms = 60_000) => engine.paint(code, lang, ms);
const textOf = (r: HighlightResult) => r.tokens.map((l) => l.map((t) => t.content).join("")).join("\n");
const colorOf = (r: HighlightResult, text: string) =>
  r.tokens.flat().find((t) => t.content.includes(text))?.htmlStyle?.color;
const uncolored = (r: HighlightResult) => r.tokens.flat().filter((t) => !t.htmlStyle);

const LONG = "가나다 lorem; ipsum, {dolor} ".repeat(60);
test.each<[string, LanguageId, string]>([
  ["주석", "typescript", `// ${LONG}끝`],
  ["문자열", "typescript", `f("${LONG}끝", 3)`],
  ["base64", "typescript", `const u = "data:${"iVBORw0KGgo".repeat(80)}끝";`],
  ["파이썬 주석", "python", `# ${LONG}끝`],
  ["CSS 주소", "css", `a{b:url("${LONG}끝")}`],
])("긴 줄을 나눠 칠해도 한 줄짜리 %s의 색은 끝까지 같다", (_, lang, code) => {
  const result = paint(`${code}\nx`, lang);
  expect(textOf(result)).toBe(`${code}\nx`);
  const head = result.tokens[0]!.find((t) => /가나다|iVBOR/.test(t.content))!;
  expect(head.htmlStyle?.color).toMatch(/^#/);
  expect(colorOf(result, "끝")).toBe(head.htmlStyle?.color);
});

test("압축된 긴 한 줄은 짧게 나눠 칠하고 글자는 그대로다", () => {
  const code = `${"const a=[1,2];f(a)||g();".repeat(400)}\n\n끝`;
  const result = paint(code, "typescript");
  expect(textOf(result)).toBe(code);
  expect(uncolored(result)).toEqual([]);
});

test("띄어쓰기 없는 아주 긴 문자열은 끊어 읽고, 다음 줄의 색은 맞다", () => {
  const code = `const u = "data:${"iVBORw0KGgo".repeat(2_000)}";\nconst b = 1;`;
  const result = paint(code, "typescript", 10_000);
  expect(textOf(result)).toBe(code);
  expect(result.tokens[1]![0]!.htmlStyle).toEqual(result.tokens[0]![0]!.htmlStyle);
});

test("색이 같은 이웃과 빈칸은 한 칸으로 잇고 같은 모양은 함께 쓴다", () => {
  const { tokens } = paint("  a   b = [ 1 ]", "typescript");
  for (const [i, token] of tokens[0]!.entries()) {
    expect(token.content.trim()).not.toBe("");
    if (i) expect(token.htmlStyle).not.toEqual(tokens[0]![i - 1]!.htmlStyle);
  }
  // 나눠 읽은 조각 사이도 잇는다
  expect(paint("a b ".repeat(300), "typescript").tokens[0]).toHaveLength(1);
  const styles = paint("1 + a\n2 + b", "typescript").tokens.map((line) => line[0]!.htmlStyle);
  expect(styles[0]).toBe(styles[1]);
});

describe("상한에 닿으면 나머지는 칠하지 않되 글자는 빠지지 않는다", () => {
  test("칸", () => {
    const code = `[${"1,a,".repeat(100)}]\n`.repeat(200);
    const result = paint(code, "json");
    expect(textOf(result)).toBe(code);
    expect(uncolored(result).length).toBeGreaterThan(0);
    expect(result.tokens.flat().length).toBeLessThan(17_000);
  });

  test("시간", () => {
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 100));
    const code = Array.from({ length: 100 }, (_, i) => `let a${i}`).join("\n");
    const result = paint(code, "typescript", 2_000);
    expect(textOf(result)).toBe(code);
    expect(uncolored(result).length).toBeGreaterThan(50);
    expect(uncolored(result).length).toBeLessThan(100);
  });
});
