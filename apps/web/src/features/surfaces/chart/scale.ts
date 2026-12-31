import { decimals } from "@dodok/shared";

const full = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 4 });
const compact = new Intl.NumberFormat("ko-KR", { notation: "compact", maximumFractionDigits: 1 });

/** 축의 눈금 글 — 1만부터는 「120만」 */
export const tickText = (n: number): string => (Math.abs(n) >= 10_000 ? compact : full).format(n);

/** 함께 볼 값들의 소수 자릿수를 가장 긴 것에 맞춘다. 고른 자리를 옮겨도 숫자의 폭이 흔들리지 않는다 */
export function formatterFor(values: readonly (number | null)[]): (n: number | null) => string {
  const digits = Math.min(4, Math.max(0, ...values.map((v) => (v === null ? 0 : decimals(v)))));
  const { format } = new Intl.NumberFormat("ko-KR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return (n) => (n === null ? "-" : format(n));
}

/** `lo` 와 `hi` 를 덮는 고른 눈금. 늘 둘 이상이다 */
export function ticksOf(lo: number, hi: number): number[] {
  const top = hi > lo ? hi : lo + (Math.abs(lo) || 1);
  const raw = (top - lo) / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * power).find((s) => s >= raw * (1 - 1e-9)) ?? raw;
  const first = Math.floor(lo / step + 1e-9);
  const last = Math.max(first + 1, Math.ceil(top / step - 1e-9));
  // 0.1 을 세 번 더한 꼬리를 자른다
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
}

/**
 * 세로축이 덮을 두 끝. 막대는 늘 0 부터다. 선도 0 부터이되, 값의 폭이 크기에 견줘 아주 작으면(98~101) 변화가 보이지 않아 가까이 본다
 */
export function extentOf(values: readonly number[], bars: boolean): [number, number] {
  if (values.length === 0) return [0, 1];
  const [lo, hi] = [Math.min(...values), Math.max(...values)];
  const close = !bars && hi > lo && Math.min(Math.abs(lo), Math.abs(hi)) > (hi - lo) * 2;
  return close ? [lo, hi] : [Math.min(0, lo), Math.max(0, hi)];
}

/** 겹치지 않는 만큼의 축 이름 — 처음과 끝은 늘 든다. `at` 은 글의 가운데 자리다 */
export function spreadLabels(at: readonly number[], width: number): number[] {
  const last = at.length - 1;
  const shown: number[] = [];
  let end = -Infinity;
  at.forEach((x, i) => {
    if (i === last || x - end < width || at[last]! - x < width) return;
    shown.push(i);
    end = x;
  });
  // 끝과 겹쳐 처음이 빠질 만큼 좁으면 끝만 남긴다
  return last < 0 ? [] : [...shown, last];
}

export type Segment = { series: number; from: number; to: number; end: boolean };
/** 한 자리에 쌓은 막대. 음수는 0 아래로 쌓는다. `end` 는 바깥쪽 끝 */
export function stack(values: readonly (number | null)[]): Segment[] {
  let [up, down] = [0, 0];
  const segments = values.flatMap((v, series): Segment[] => {
    if (!v) return [];
    const from = v < 0 ? down : up;
    const to = from + v;
    if (v < 0) down = to;
    else up = to;
    return [{ series, from, to, end: false }];
  });
  for (const sign of [1, -1]) {
    const outer = segments.findLast((s) => Math.sign(s.to - s.from) === sign);
    if (outer) outer.end = true;
  }
  return segments;
}
