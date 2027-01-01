/** 자동화가 여는 세션의 제목 「아침 브리핑 · 1월 3일」 — OpenClaw 자동화(runs/proactive-sessions.ts)와 앱의 자동화(automations/post.ts)가 함께 쓴다 */
import { and, eq, gte } from "drizzle-orm";
import { type DbOrTx, one } from "../../db/client";
import { conversations } from "../../db/schema";
import { clipTitle, TITLE_MAX } from "./store";

export const dayLabel = (timeZone: string, at: Date): string =>
  new Intl.DateTimeFormat("ko-KR", { timeZone, month: "long", day: "numeric" }).format(at);

export const timeLabel = (timeZone: string, at: Date): string =>
  new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }).format(at);

/** `from` 뒤에 같은 제목의 세션이 있으면 `again` 을 붙인다 */
export async function datedTitle(
  tx: DbOrTx,
  input: { channelId: string; head: string; label: string; again: string; from: Date },
): Promise<string> {
  const titled = (tail: string) => clipTitle(input.head, TITLE_MAX - tail.length).trimEnd() + tail;
  const title = titled(` · ${input.label}`);
  const taken = await one(
    tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.channelId, input.channelId),
          eq(conversations.title, title),
          gte(conversations.createdAt, input.from),
        ),
      )
      .limit(1),
  );
  return taken ? titled(` · ${input.label} ${input.again}`) : title;
}
