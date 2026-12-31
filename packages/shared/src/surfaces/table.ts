import { CHECKLIST_STATES, type ChecklistState, SURFACE_LIMITS, type SurfaceComponentOf } from "./catalog";
import { fail } from "./error";
import { type DataModel, isSafeUrl, resolveText, resolveValue, toText } from "./eval";

// `Table` 의 칸(A2UI 스펙 6부). 서버는 `checkTable` 로 받고 웹은 `tableView` 로 그린다

/** 그릴 칸 하나. `state` 의 `text` 가 없으면 상태의 이름을 보인다 */
export type TableCell =
  | { kind: "blank" }
  | { kind: "text"; text: string; url?: string }
  | { kind: "number"; value: number }
  | { kind: "state"; state: ChecklistState; text?: string };

export type TableView = {
  label: string;
  columns: string[];
  rows: TableCell[][];
  total: TableCell[] | undefined;
  /** 빈칸을 빼면 숫자만 있는 열 */
  numeric: boolean[];
};

const BLANK: TableCell = { kind: "blank" };
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isHttps = (v: unknown): v is string => isSafeUrl(v) && v.startsWith("https://");
const stateOf = (v: unknown) => CHECKLIST_STATES.find((s) => s === v);

/** 정해진 모양이 아니면 undefined */
function readCell(v: unknown): TableCell | undefined {
  if (v === undefined || v === null || v === "") return BLANK;
  if (typeof v === "string") return { kind: "text", text: v };
  if (typeof v === "number") return { kind: "number", value: v };
  if (!isObject(v)) return undefined;
  const { text, url, state } = v;
  if (state !== undefined) {
    const known = stateOf(state);
    if (known === undefined || (text !== undefined && typeof text !== "string")) return undefined;
    return { kind: "state", state: known, ...(text ? { text } : {}) };
  }
  return typeof text === "string" && text !== "" && isHttps(url) ? { kind: "text", text, url } : undefined;
}

const isSum = (v: unknown): boolean => isObject(v) && v.sum === true && Object.keys(v).length === 1;

/** 소수를 더하면 생기는 꼬리(0.1 + 0.2)를 더한 값들의 자릿수로 자른다 */
function sumOf(values: readonly number[]): number {
  const digits = Math.max(0, ...values.map((n) => decimals(n)));
  return Number(values.reduce((a, b) => a + b, 0).toFixed(Math.min(digits, 20)));
}

/** 소수점 아래 자릿수 */
export function decimals(n: number): number {
  const [head = "", exponent = "0"] = String(n).split("e");
  return Math.max(0, (head.split(".")[1]?.length ?? 0) - Number(exponent));
}

const columnOf = (rows: readonly TableCell[][], i: number): number[] | undefined => {
  const cells = rows.map((r) => r[i] ?? BLANK).filter((c) => c.kind !== "blank");
  return cells.every((c) => c.kind === "number") ? cells.map((c) => c.value) : undefined;
};

/** 표를 그릴 모양으로. 저장된 값이 깨져 있어도 던지지 않는다: 모르는 칸은 글로, 모자란 칸은 빈칸으로 */
export function tableView(c: SurfaceComponentOf<"Table">, data: DataModel): TableView {
  const columns = c.columns.map((name) => resolveText(name, data));
  const list = resolveValue(c.rows, data);
  const cellsOf = (row: readonly unknown[]) =>
    columns.map((_, i): TableCell => readCell(row[i]) ?? { kind: "text", text: toText(row[i]) });
  const rows = (Array.isArray(list) ? list : []).filter(Array.isArray).map(cellsOf);
  const totals = resolveValue(c.total, data);
  return {
    label: resolveText(c.label, data),
    columns,
    rows,
    total: Array.isArray(totals)
      ? cellsOf(totals).map((cell, i) =>
          isSum(totals[i]) ? { kind: "number", value: sumOf(columnOf(rows, i) ?? []) } : cell,
        )
      : undefined,
    numeric: columns.map((_, i) => (columnOf(rows, i)?.length ?? 0) > 0),
  };
}

const CELL_HELP =
  '글, 숫자, "", {text, url: "https://..."}, {state: "done", text} 가운데 하나여야 합니다. state 는 ' +
  CHECKLIST_STATES.join(", ");

/** 데이터까지 푼 표의 검사. 아직 값이 없는 `rows` 는 괜찮다 */
export function checkTable(c: SurfaceComponentOf<"Table">, data: DataModel): void {
  const id = `\`${c.id}\``;
  const rows = resolveValue(c.rows, data) ?? [];
  if (!Array.isArray(rows)) return fail(`${id} 의 rows 는 배열이어야 합니다`);
  if (rows.length > SURFACE_LIMITS.tableRows)
    fail(`${id} 의 줄은 ${SURFACE_LIMITS.tableRows}개까지입니다. 더 많으면 CSV 파일을 File 로 보내세요`);
  const width = c.columns.length;
  // 수정의 null 은 배열의 칸을 빼서 뒤의 값을 당긴다 — 견주지 않으면 비용 열에 다른 값이 오류 없이 들어간다
  const row = (cells: unknown, at: string): unknown[] => {
    if (!Array.isArray(cells))
      return fail(`${at} 배열이어야 합니다: [${c.columns.map(() => "값").join(", ")}]`);
    if (cells.length !== width)
      fail(`${at} 칸이 ${cells.length}개입니다. 열은 ${width}개입니다. 빈칸은 "" 로 쓰세요`);
    return cells;
  };
  const cell = (v: unknown, at: string) => {
    const known = readCell(v);
    if (known === undefined) return fail(`${at} 칸이 올바르지 않습니다. ${CELL_HELP}`);
    if ("text" in known && (known.text?.length ?? 0) > SURFACE_LIMITS.cellText)
      fail(`${at} 칸이 너무 깁니다. 칸 하나는 ${SURFACE_LIMITS.cellText}자까지입니다`);
    return known;
  };
  const read = rows.map((r: unknown, i) =>
    row(r, `${id} 의 ${i + 1}번째 줄은`).map((v, k) => cell(v, `${id} 의 ${i + 1}번째 줄 ${k + 1}번째`)),
  );
  const total = resolveValue(c.total, data);
  if (total === undefined) return;
  row(total, `${id} 의 total 은`).forEach((v, k) => {
    if (!isSum(v)) return void cell(v, `${id} 의 total ${k + 1}번째`);
    if (columnOf(read, k) === undefined)
      fail(`${id} 의 ${k + 1}번째 열에는 숫자가 아닌 값이 있어 {sum: true} 를 쓸 수 없습니다`);
  });
}
