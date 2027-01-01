/** 자동화 게시(자동화 스펙 「게시」 절) — 예약 틱·웹훅·「지금 실행」이 모두 여기로 게시한다 */
import { isChannelLike } from "../../auth/channel-access";
import { released } from "../../db/section";
import { type Message, nextDay, periodAt, periodLabel, SESSIONS_PER_DAY_MAX } from "@dodok/shared";
import { and, count, desc, eq, gte, isNull, lt, ne } from "drizzle-orm";
import { type Db, type DbOrTx, one, sole } from "../../db/client";
import { automations, conversations } from "../../db/schema";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { assertChannelWritable } from "../channels/service";
import { datedTitle, dayLabel, timeLabel } from "../conversations/dated-title";
import { clipTitle, createConversation, getConversation } from "../conversations/store";
import { createAutomationMessage, type PickConversation } from "../messages/service";
import { getOpsSettings } from "../ops/settings";
import { startOfDate, startOfDay } from "./schedule";
import { type AutomationRow, setAutomationConversation } from "./store";

export type PostDeps = {
  db: Db;
  bus: ServerBus;
  /** 라우터의 routeMessage — 문구의 멘션이 런이 된다(런 관문이 막아도 메시지는 남고 한도 알림은 관문이 낸다) */
  route: (message: Message) => Promise<void>;
  logger: Logger;
};

/** 이 자동화가 그사이에 연 세션 */
const openedBy = (automationId: string, from: Date, to?: Date) =>
  and(
    eq(conversations.createdByType, "automation"),
    eq(conversations.createdById, automationId),
    gte(conversations.createdAt, from),
    to === undefined ? undefined : lt(conversations.createdAt, to),
  );

/**
 * 게시할 세션 — 자동화마다 고른 대로(설계 2027-01-01-automation-session). 세션 정책은 걸지 않는다(자동화를 만든 것이 이미 admin 이상).
 * 게시와 같은 트랜잭션에서 돈다 — 보관 검사를 먼저 하고, 게시가 실패하면 만든 세션도 함께 걷힌다(보관 채널에 빈 세션이 남지 않게). 행은
 * 트랜잭션 안에서 다시 읽는다 — 거의 같은 때의 두 게시(예약 틱·「지금 실행」)가 세션을 둘 만들지 않게.
 * `due` 는 예약된 시각이다 — 밀려서 자정을 넘긴 어젯밤의 회차가 오늘의 세션에 들지 않게 이것으로 센다
 */
function pickSession(automation: AutomationRow, due: Date): PickConversation {
  return async (tx: DbOrTx) => {
    const current =
      (await one(tx.select().from(automations).where(eq(automations.id, automation.id)))) ?? automation;
    const { channelId, sessionJson: session } = current;
    // 일반 채널에만 게시한다(DM·direct 는 아니다) — 만들기·바꾸기가 막으므로 여기는 방어선이다(에이전트 DM 계획 판정 PD5). 아무것도
    // 남기지 않고 던진다
    if (!isChannelLike(await assertChannelWritable(tx, channelId)))
      throw apiError("VALIDATION", "자동화는 DM에 게시할 수 없습니다");
    const open = async (title: string, createdAt: Date) => {
      const created = await createConversation(tx, {
        channelId,
        title,
        titleSource: "user",
        createdBy: { type: "automation", id: automation.id },
        createdAt,
      });
      return { conversationId: created.id, created };
    };
    if (session.mode === "same") {
      const own =
        current.conversationId === null ? undefined : await getConversation(tx, current.conversationId);
      if (own && own.channelId === channelId && own.closedAt === undefined) return { conversationId: own.id };
      const picked = await open(clipTitle(`⚙ ${automation.name}`), new Date());
      await setAutomationConversation(tx, automation.id, picked.conversationId);
      return picked;
    }

    const { timeZone } = await getOpsSettings(tx, current.workspaceId);
    const since = current.sessionSince ?? due;
    const at = due < since ? since : due;
    /** 방식을 바꾸기 전에 연 것과 늘 쓰던 `⚙` 세션은 잇지 않는다 */
    const lastOpen = async (from: Date, to?: Date) =>
      (
        await one(
          tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(
              and(
                eq(conversations.channelId, channelId),
                isNull(conversations.closedAt),
                current.conversationId === null ? undefined : ne(conversations.id, current.conversationId),
                openedBy(automation.id, from < since ? since : from, to),
              ),
            )
            .orderBy(desc(conversations.createdAt), desc(conversations.id))
            .limit(1),
        )
      )?.id;
    const countSince = async (from: Date, to?: Date) =>
      (
        await sole(
          tx
            .select({ n: count() })
            .from(conversations)
            .where(openedBy(automation.id, from, to)),
        )
      ).n;

    const today = startOfDay(timeZone, at);
    if (session.mode === "each") {
      const last = (await countSince(today)) >= SESSIONS_PER_DAY_MAX && (await lastOpen(today));
      if (last) return { conversationId: last };
      const label = dayLabel(timeZone, at);
      const again = timeLabel(timeZone, at);
      return open(await datedTitle(tx, { channelId, head: automation.name, label, again, from: today }), at);
    }
    const range = periodAt(session.period, since, at, timeZone);
    const from = startOfDate(timeZone, range.from);
    const to = startOfDate(timeZone, nextDay(range.to));
    const found = await lastOpen(from, to);
    if (found) return { conversationId: found };
    return open(
      await datedTitle(tx, {
        channelId,
        head: automation.name,
        label: periodLabel(session.period, range),
        again:
          range.from === range.to
            ? timeLabel(timeZone, at)
            : `(${Math.max(1, await countSince(from, to)) + 1})`,
        from,
      }),
      at,
    );
  };
}

/**
 * 자동화 문구(웹훅이면 아래에 원문 블록)를 고른 세션 최상위에 저장만 한다 — 라우터에는 넘기지 않는다. 보관한 채널이면
 * CHANNEL_ARCHIVED 로 던지고 아무것도 남기지 않는다. 저장과 라우팅의 실패를 갈라 다뤄야 하는 웹훅이 쓴다
 */
export async function storeAutomationMessage(
  deps: Pick<PostDeps, "db" | "bus">,
  automation: AutomationRow,
  extraMd?: string,
  due = new Date(),
): Promise<Message> {
  return createAutomationMessage(deps.db, deps.bus, {
    conversationId: pickSession(automation, due),
    automationId: automation.id,
    bodyMd: automation.bodyMd,
    ...(extraMd === undefined ? {} : { extraMd }),
  });
}

/**
 * 자동화 문구를 저장하고(storeAutomationMessage) 라우터에 넘긴다. 라우터가 던지면 메시지는 이미 저장된 채로 그 오류를 다시
 * 던진다 — 부르는 쪽이 결과를 error 로 남긴다
 */
export async function postAutomationMessage(
  deps: PostDeps,
  automation: AutomationRow,
  extraMd?: string,
  due?: Date,
): Promise<Message> {
  return deps.db.section(async () => {
    const message = await storeAutomationMessage(deps, automation, extraMd, due);
    await released(() => deps.route(message), { next: true });
    return message;
  });
}
