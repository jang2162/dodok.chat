/** 자동화가 여는 세션의 제목 「아침 브리핑 · 1월 3일」 — OpenClaw 자동화(runs/proactive-sessions.ts)와 앱의 자동화(automations/post.ts)가 함께 쓴다 */
import { nextDay, periodAt, periodLabel, type SessionPeriod } from "@dodok/shared";
import { and, eq, gte } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { conversations } from "../../db/schema";
import { startOfDate } from "../automations/schedule";
import { clipTitle, TITLE_MAX } from "./store";

export const dayLabel = (timeZone: string, at: Date): string =>
  new Intl.DateTimeFormat("ko-KR", { timeZone, month: "long", day: "numeric" }).format(at);

export const timeLabel = (timeZone: string, at: Date): string =>
  new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }).format(at);

/** `from` 뒤에 같은 제목의 세션이 있으면 `again` 을, 없으면 번호(`(2)`)를 붙인다 */
export async function datedTitle(
  tx: DbOrTx,
  input: { channelId: string; head: string; label: string; again?: string; from: Date },
): Promise<string> {
  const titled = (tail: string) => clipTitle(input.head, TITLE_MAX - tail.length).trimEnd() + tail;
  const title = titled(` · ${input.label}`);
  const numbered = (n: number) => titled(` · ${input.label} (${n})`);
  const taken = new Set(
    (
      await tx
        .select({ title: conversations.title })
        .from(conversations)
        .where(and(eq(conversations.channelId, input.channelId), gte(conversations.createdAt, input.from)))
    ).map((c) => c.title),
  );
  if (!taken.has(title)) return title;
  if (input.again !== undefined) return titled(` · ${input.label} ${input.again}`);
  let n = 2;
  while (taken.has(numbered(n))) n++;
  return numbered(n);
}

/** `at` 이 든 기간의 처음과 끝(끝은 들지 않는다), 그 기간의 세션에 붙일 제목의 재료 */
export function sessionPeriod(period: SessionPeriod, since: Date, at: Date, timeZone: string) {
  const range = periodAt(period, since, at, timeZone);
  return {
    from: startOfDate(timeZone, range.from),
    to: startOfDate(timeZone, nextDay(range.to)),
    label: periodLabel(period, range),
    ...(range.from === range.to ? { again: timeLabel(timeZone, at) } : {}),
  };
}
