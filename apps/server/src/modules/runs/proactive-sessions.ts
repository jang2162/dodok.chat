/** 자동화의 글을 채널로 보냈을 때 올릴 세션 — 있는 것을 고르거나 새로 연다. 그 채널에 보내도 되는지는 부르는 쪽(proactive.ts)이 이미 봤다 */
import { type ChannelPost, dayOf, foldHeaderText, Id } from "@dodok/shared";
import { and, desc, eq, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { AdapterError } from "../../adapters/types";
import { one } from "../../db/client";
import { conversations, proactiveSessions } from "../../db/schema";
import { startOfDay } from "../automations/schedule";
import { autoTitle } from "../conversations/service";
import { datedTitle, dayLabel, sessionPeriod, timeLabel } from "../conversations/dated-title";
import { clipTitle, createConversation } from "../conversations/store";
import type { PickConversation } from "../messages/service";

const DAY_MS = 24 * 60 * 60_000;
/** 실행이나 하루가 끝나면 쓸 일이 없는 줄이다 */
const KEEP_MS = 7 * DAY_MS;
/** 기간의 줄은 다음 기간에도 셈의 처음이 된다 — 가장 긴 기간(1년)을 한 번 건너뛰어도 남는다 */
const KEEP_PERIOD_MS = 800 * DAY_MS;

/** 에이전트가 첫 줄에 적은 것 — 세션 ID 거나 제목. 세션 하나를 가리키지 못하면 undefined */
function parsePick(raw: string): { id: string } | { title: string } | undefined {
  const text = foldHeaderText(raw);
  const [, prefix, rest] = /^(?:(session|channel):)?(.*)$/i.exec(text)!;
  const id = Id.safeParse(rest!.trim().toLowerCase());
  if (id.success) return prefix?.toLowerCase() === "channel" ? undefined : { id: id.data };
  const title = clipTitle(text).trim();
  return title === "" ? undefined : { title };
}

export function pickProactiveSession(input: {
  channelId: string;
  agentId: string;
  post: ChannelPost;
  text: string;
  now: Date;
  timeZone: string;
  /** 세션 관리자만 새 세션을 여는 채널이면 거짓 */
  mayOpen: boolean;
  onPickIgnored: () => void;
}): PickConversation {
  const { channelId, agentId, post, now, timeZone } = input;
  return async (tx) => {
    const openSession = async (where: SQL | undefined) =>
      (
        await one(
          tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(
              and(
                eq(conversations.channelId, channelId),
                isNull(conversations.closedAt),
                isNull(conversations.parentConversationId),
                where,
              ),
            )
            .orderBy(
              desc(sql`coalesce(${conversations.lastMessageAt}, ${conversations.createdAt})`),
              desc(conversations.id),
            )
            .limit(1),
        )
      )?.id;
    const mine = (key: string) =>
      and(
        eq(proactiveSessions.channelId, channelId),
        eq(proactiveSessions.agentId, agentId),
        eq(proactiveSessions.key, key),
      );
    const remembered = async (key: string) => {
      const row = await one(
        tx.select({ id: proactiveSessions.conversationId }).from(proactiveSessions).where(mine(key)),
      );
      return row && (await openSession(eq(conversations.id, row.id)));
    };
    const remember = async (
      key: string,
      conversationId: string,
      counted: { period: string; since: Date } | undefined = undefined,
    ) => {
      const set = { conversationId, period: null, since: null, ...counted, createdAt: now };
      await tx
        .insert(proactiveSessions)
        .values({ channelId, agentId, key, ...set })
        .onConflictDoUpdate({
          target: [
            proactiveSessions.workspaceId,
            proactiveSessions.channelId,
            proactiveSessions.agentId,
            proactiveSessions.key,
          ],
          set,
        });
    };
    const forget = (key: string) => tx.delete(proactiveSessions).where(mine(key));
    const open = async (title: string, titleSource: "user" | "auto") => {
      if (!input.mayOpen)
        throw new AdapterError(
          "FORBIDDEN",
          "이 채널은 세션 관리자만 새 세션을 만들 수 있습니다. 있는 세션의 ID(session:<ID>)로 보내세요",
        );
      const created = await createConversation(tx, {
        channelId,
        title,
        titleSource,
        createdBy: { type: "agent", id: agentId },
        createdAt: now,
      });
      return { conversationId: created.id, created };
    };
    /** 「아침 브리핑 · 12월 31일」, 기간이면 「주간 정리 · 1월 4일~17일」 */
    const openDefault = async (
      dated: { label: string; again?: string; from: Date } = {
        label: dayLabel(timeZone, now),
        again: timeLabel(timeZone, now),
        from: startOfDay(timeZone, now),
      },
    ) => {
      const name = foldHeaderText(post.jobName ?? "");
      const head = name || autoTitle(input.text, () => undefined);
      const title = await datedTitle(tx, { channelId, head, ...dated });
      return open(title, name ? "user" : "auto");
    };

    const runKey = post.runId === undefined ? undefined : `run:${post.jobId}:${post.runId}`;
    const sameRun = runKey && (await remembered(runKey));
    if (sameRun) return { conversationId: sameRun };

    const choose = async (): ReturnType<PickConversation> => {
      if (post.session !== undefined) {
        const pick = parsePick(post.session);
        const found =
          pick &&
          (await openSession(
            "id" in pick ? eq(conversations.id, pick.id) : eq(conversations.title, pick.title),
          ));
        if (found) return { conversationId: found };
        if (pick && "title" in pick) return open(pick.title, "user");
        input.onPickIgnored();
      }
      const dayKey = `day:${post.jobId}:${dayOf(timeZone, now)}`;
      const periodKey = `period:${post.jobId}`;
      if (post.period) {
        const period = `${post.period.every}${post.period.unit}`;
        const row = await one(tx.select().from(proactiveSessions).where(mine(periodKey)));
        // 작업을 만든 때는 모른다 — 이 기간으로 처음 보낸 때부터 세고, `--to` 의 기간을 바꾸면 새로 센다
        const counted = row?.period === period ? row : undefined;
        const since = counted?.since ?? now;
        const { to: _, ...dated } = sessionPeriod(post.period, since, now, timeZone);
        if (counted && counted.createdAt >= dated.from) {
          const current = await openSession(eq(conversations.id, counted.conversationId));
          if (current) return { conversationId: current };
        }
        const opened = await openDefault(dated);
        await remember(periodKey, opened.conversationId, { period, since });
        await forget(dayKey);
        return opened;
      }
      await forget(periodKey);
      if (!post.daily) return openDefault();
      const today = await remembered(dayKey);
      if (today) return { conversationId: today };
      const opened = await openDefault();
      await remember(dayKey, opened.conversationId);
      return opened;
    };
    await tx
      .delete(proactiveSessions)
      .where(
        or(
          and(
            isNull(proactiveSessions.period),
            lt(proactiveSessions.createdAt, new Date(now.getTime() - KEEP_MS)),
          ),
          lt(proactiveSessions.createdAt, new Date(now.getTime() - KEEP_PERIOD_MS)),
        ),
      );
    const chosen = await choose();
    if (runKey) await remember(runKey, chosen.conversationId);
    return chosen;
  };
}
