/** 자동화가 게시할 세션(설계 2027-01-01-automation-session) — 계약과 기간의 셈. 화면의 미리 보기와 서버가 같은 것을 쓴다 */
import { z } from "zod";

export const SESSION_UNITS = ["day", "week", "month"] as const;
export type SessionUnit = (typeof SESSION_UNITS)[number];

/** 모두 1년 — 그보다 길면 늘 같은 세션과 다르지 않다 */
export const SESSION_EVERY_MAX: Record<SessionUnit, number> = { day: 365, week: 52, month: 12 };

export const SessionPeriod = z
  .object({ every: z.int().min(1), unit: z.enum(SESSION_UNITS) })
  .refine((p) => p.every <= SESSION_EVERY_MAX[p.unit], { error: "기간이 너무 깁니다", path: ["every"] });
export type SessionPeriod = z.infer<typeof SessionPeriod>;

/** same 은 자동화의 세션 하나, period 는 기간마다 하나, each 는 게시마다 하나(하루 SESSIONS_PER_DAY_MAX 개까지) */
export const AutomationSession = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("same") }),
  z.object({ mode: z.literal("period"), period: SessionPeriod }),
  z.object({ mode: z.literal("each") }),
]);
export type AutomationSession = z.infer<typeof AutomationSession>;

/** each 가 하루에 만드는 세션 — 넘으면 그날의 마지막 세션에 게시한다. 매시간 예약(서머타임이 끝나는 날 25번)은 닿지 않는다 */
export const SESSIONS_PER_DAY_MAX = 30;

const DAY_MS = 24 * 60 * 60_000;

/** 그 시간대의 날(`2026-12-31`). 모르는 시간대면 RangeError */
export const dayOf = (timeZone: string, at: Date): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    at,
  );

const toNumber = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const toDay = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10);
const parts = (day: string) => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return { y, m, d };
};

/** 칸 번호와 그 칸의 첫날. 1970-01-01 은 목요일이라 월요일부터 세려면 사흘을 더한다 */
const GRID: Record<SessionUnit, { index(day: string): number; first(index: number): number }> = {
  day: { index: toNumber, first: (i) => i },
  week: { index: (day) => Math.floor((toNumber(day) + 3) / 7), first: (i) => i * 7 - 3 },
  month: {
    index: (day) => parts(day).y * 12 + parts(day).m - 1,
    first: (i) => Date.UTC(Math.floor(i / 12), i % 12, 1) / DAY_MS,
  },
};

/** `at` 이 든 기간의 첫날과 마지막 날. `since`(이 기간을 고른 때)가 든 날, 주, 달이 첫 기간의 처음이다 */
export function periodAt(
  { every, unit }: SessionPeriod,
  since: Date,
  at: Date,
  timeZone: string,
): { from: string; to: string } {
  const { index, first } = GRID[unit];
  const anchor = index(dayOf(timeZone, since));
  const start = anchor + Math.floor((index(dayOf(timeZone, at)) - anchor) / every) * every;
  return { from: toDay(first(start)), to: toDay(first(start + every) - 1) };
}

export const nextDay = (day: string): string => toDay(toNumber(day) + 1);

/** 세션 제목에 붙는 말 — 「1월 3일」, 「1월 4일~10일」, 「1월~3월」. 해를 넘으면 끝에만 해를 적는다: 「12월 28일~2027년 1월 3일」 */
export function periodLabel({ unit }: SessionPeriod, { from, to }: { from: string; to: string }): string {
  const a = parts(from);
  const b = parts(to);
  const text = (p: typeof a) => (unit === "month" ? `${p.m}월` : `${p.m}월 ${p.d}일`);
  if (a.y !== b.y) return `${text(a)}~${b.y}년 ${text(b)}`;
  if (text(a) === text(b)) return text(a);
  return `${text(a)}~${unit !== "month" && a.m === b.m ? `${b.d}일` : text(b)}`;
}

export const sameSession = (a: AutomationSession, b: AutomationSession): boolean =>
  a.mode === b.mode &&
  (a.mode !== "period" ||
    b.mode !== "period" ||
    (a.period.every === b.period.every && a.period.unit === b.period.unit));
