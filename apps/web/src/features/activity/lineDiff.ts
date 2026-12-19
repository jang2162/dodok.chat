export type DiffLine = { type: "same" | "del" | "add"; text: string };

/** 한쪽이 이 줄 수를 넘으면 비교하지 않는다 — 비교가 줄 수의 곱만큼 걸린다 */
export const DIFF_MAX_LINES = 500;

/** 글을 줄로 — 끝 줄바꿈 하나는 줄로 세지 않는다. 빈 글은 0줄 */
export function textLines(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

/** 줄 단위 비교(가장 긴 공통 줄). 바뀐 자리에서는 지운 줄이 더한 줄보다 먼저다 */
export function lineDiff(before: string, after: string): DiffLine[] {
  // 같은 글은 상한을 넘어도 바뀐 줄이 없다
  if (before === after) return textLines(before).map((text): DiffLine => ({ type: "same", text }));

  // 끝 줄바꿈이 한쪽에만 있으면 그것도 바뀐 것이라 떼지 않는다. 빈 글은 견줄 끝이 없고, 그대로 가르면 없는 빈 줄이 생긴다
  const empty = before === "" || after === "";
  const toLines =
    empty || before.endsWith("\n") === after.endsWith("\n") ? textLines : (text: string) => text.split("\n");
  const a = toLines(before);
  const b = toLines(after);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES)
    return [
      ...a.map((text): DiffLine => ({ type: "del", text })),
      ...b.map((text): DiffLine => ({ type: "add", text })),
    ];

  // common[i][j] = a[i..] 와 b[j..] 의 공통 줄 수
  const common = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  const at = (i: number, j: number) => common[i]?.[j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i]![j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ type: "same", text: a[i]! });
      i++;
      j++;
    } else if (i < a.length && (j === b.length || at(i + 1, j) >= at(i, j + 1)))
      out.push({ type: "del", text: a[i++]! });
    else out.push({ type: "add", text: b[j++]! });
  }
  return out;
}

export function diffCounts(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.type === "add") added++;
    else if (line.type === "del") removed++;
  }
  return { added, removed };
}
