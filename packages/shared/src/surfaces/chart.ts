import { SURFACE_LIMITS, type SurfaceComponentOf } from "./catalog";
import { fail } from "./error";
import { type DataModel, resolveText, resolveValue, toText } from "./eval";

// `Chart` 의 자료(A2UI 스펙 7부) — `Table` 과 같은 모양이다: 첫 칸이 이름이나 날짜, 나머지가 계열의 숫자

export type ChartPoint = {
  name: string;
  /** 날짜면 그 날의 시각(UTC 자정) */
  time: number | undefined;
  /** 계열마다 하나. 없는 값은 null 이고 0 이 아니다 */
  values: (number | null)[];
};
export type ChartView = {
  label: string;
  type: SurfaceComponentOf<"Chart">["type"];
  names: string[];
  points: ChartPoint[];
  /** 모두 날짜라 간격대로 놓을 수 있다 */
  dated: boolean;
  target: { label: string; value: number } | undefined;
};

const isBlank = (v: unknown) => v === undefined || v === null || v === "";

/** `YYYY-MM-DD` 이고 달력에 있는 날이면 그 시각 */
function dayOf(name: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) return undefined;
  const time = Date.parse(`${name}T00:00:00Z`);
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== name ? undefined : time;
}
const dayName = (name: string, year: boolean) => {
  const [y, m, d] = name.split("-").map(Number);
  return `${year ? `${y}년 ` : ""}${m}월 ${d}일`;
};

function readTarget(v: unknown): ChartView["target"] {
  if (typeof v !== "object" || v === null) return undefined;
  const { label, value } = v as Record<string, unknown>;
  return typeof label === "string" && typeof value === "number" ? { label, value } : undefined;
}

/** 차트를 그릴 모양으로. 저장된 값이 깨져 있어도 던지지 않는다 */
export function chartView(c: SurfaceComponentOf<"Chart">, data: DataModel): ChartView {
  const [, ...names] = c.columns.map((name) => resolveText(name, data));
  const list = resolveValue(c.rows, data);
  const points = (Array.isArray(list) ? list : [])
    .filter((row): row is unknown[] => Array.isArray(row))
    .map((row) => {
      const name = toText(row[0]);
      const values = names.map((_, i) => {
        const v = row[i + 1];
        return typeof v === "number" ? v : null;
      });
      return { name, time: dayOf(name), values };
    });
  // 같은 날이 두 번이면 한 자리에 겹쳐 하나를 고를 수 없다
  const dated =
    points.length > 0 &&
    points.every((p) => p.time !== undefined) &&
    new Set(points.map((p) => p.time)).size === points.length;
  const years = new Set(points.map((p) => p.name.slice(0, 4))).size > 1;
  return {
    label: resolveText(c.label, data),
    type: c.type,
    names,
    points: dated
      ? points.map((p) => ({ ...p, name: dayName(p.name, years) })).sort((a, b) => a.time! - b.time!)
      : points,
    dated,
    target: readTarget(resolveValue(c.target, data)),
  };
}

/** 데이터까지 푼 차트의 검사. 아직 값이 없는 `rows` 는 괜찮다 */
export function checkChart(c: SurfaceComponentOf<"Chart">, data: DataModel): void {
  const id = `\`${c.id}\``;
  const width = c.columns.length;
  if (width < 2) fail(`${id} 의 columns 는 이름 하나와 숫자 열로 이루어집니다: ["날짜", "비용"]`);
  if (width - 1 > SURFACE_LIMITS.chartSeries)
    fail(
      `${id} 의 계열은 ${SURFACE_LIMITS.chartSeries}개까지입니다. 작은 것을 하나로 묶거나 Table 로 보내세요`,
    );
  const share = c.type === "share";
  if (share && width !== 2) fail(`${id}: share 는 숫자 열이 하나여야 합니다`);
  const rows = resolveValue(c.rows, data) ?? [];
  if (!Array.isArray(rows)) return fail(`${id} 의 rows 는 배열이어야 합니다`);
  if (rows.length > SURFACE_LIMITS.tableRows)
    fail(`${id} 의 줄은 ${SURFACE_LIMITS.tableRows}개까지입니다. 주나 달로 묶으세요`);
  rows.forEach((row: unknown, i) => {
    const at = `${id} 의 ${i + 1}번째 줄`;
    if (!Array.isArray(row)) return fail(`${at}은 배열이어야 합니다: ["이름", 1]`);
    if (row.length !== width)
      fail(`${at}은 칸이 ${row.length}개입니다. 열은 ${width}개입니다. 없는 값은 "" 로 쓰세요`);
    if (isBlank(row[0]) || typeof row[0] === "object") fail(`${at} 1번째 칸은 이름이나 날짜여야 합니다`);
    row.slice(1).forEach((v, k) => {
      if (isBlank(v)) return;
      if (typeof v !== "number") fail(`${at} ${k + 2}번째 칸은 숫자여야 합니다. 없는 값은 "" 로 쓰세요`);
      else if (share && v < 0) fail(`${at}: share 에는 0보다 작은 값을 쓸 수 없습니다`);
    });
  });
  const target = resolveValue(c.target, data);
  if (target === undefined) return;
  if (share) fail(`${id}: share 에는 target 을 쓸 수 없습니다`);
  if (readTarget(target) === undefined)
    fail(`${id} 의 target 은 {label, value} 여야 합니다. value 는 숫자입니다`);
}
