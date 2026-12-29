import type { BoardScan } from "@dodok/shared";
import { nextRunAt } from "../automations/schedule";

const HOUR_MS = 60 * 60_000;

/** 다음에 둘러볼 때 — 정한 시각은 조직의 시간대로 */
export function nextScan(scan: BoardScan, timeZone: string, after: Date): Date | null {
  const daily = (time: string) => nextRunAt({ repeat: "daily", time }, timeZone, after);
  switch (scan) {
    case "off":
      return null;
    case "h2":
      return new Date(after.getTime() + 2 * HOUR_MS);
    case "h4":
      return new Date(after.getTime() + 4 * HOUR_MS);
    case "daily":
      return daily("09:00");
    case "twice":
      return new Date(Math.min(daily("09:00").getTime(), daily("18:00").getTime()));
  }
}
