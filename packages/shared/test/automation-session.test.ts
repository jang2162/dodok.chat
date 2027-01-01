import { describe, expect, it } from "vitest";
import {
  AutomationSession,
  CreateAutomationBody,
  dayOf,
  nextDay,
  periodAt,
  periodLabel,
  type SessionPeriod,
  type SessionUnit,
} from "../src";

const SEOUL = "Asia/Seoul";
const kst = (wall: string) => new Date(`${wall}+09:00`);
const title = (every: number, unit: SessionUnit, since: string, at: string, tz = SEOUL) => {
  const period: SessionPeriod = { every, unit };
  return periodLabel(period, periodAt(period, kst(since), kst(at), tz));
};

describe("기간의 셈", () => {
  it.each([
    [1, "day", "2027-01-01T10:00", "2027-01-03T23:59", "1월 3일"],
    [1, "day", "2027-01-01T10:00", "2027-01-04T00:00", "1월 4일"],
    [3, "day", "2027-01-01T10:00", "2027-01-03T23:59", "1월 1일~3일"],
    [3, "day", "2027-01-01T10:00", "2027-01-04T00:00", "1월 4일~6일"],
    // 1월 1일은 금요일 — 주는 월요일부터
    [1, "week", "2027-01-01T10:00", "2027-01-03T23:59", "12월 28일~2027년 1월 3일"],
    [1, "week", "2027-01-01T10:00", "2027-01-04T00:00", "1월 4일~10일"],
    [1, "week", "2027-01-01T10:00", "2027-01-31T12:00", "1월 25일~31일"],
    [2, "week", "2027-01-06T10:00", "2027-01-17T23:59", "1월 4일~17일"],
    [2, "week", "2027-01-06T10:00", "2027-01-18T00:00", "1월 18일~31일"],
    // 게시가 없던 기간이 있어도 셈은 밀리지 않는다
    [2, "week", "2027-01-06T10:00", "2027-03-03T12:00", "3월 1일~14일"],
    [2, "week", "2027-01-13T10:00", "2027-02-09T12:00", "2월 8일~21일"],
    [1, "month", "2027-01-31T10:00", "2027-02-28T23:59", "2월"],
    [1, "month", "2027-01-31T10:00", "2027-03-01T00:00", "3월"],
    [1, "month", "2028-01-31T10:00", "2028-02-29T23:59", "2월"],
    [1, "month", "2026-12-31T10:00", "2027-01-01T00:00", "1월"],
    [3, "month", "2027-01-31T10:00", "2027-03-31T23:59", "1월~3월"],
    [3, "month", "2027-01-31T10:00", "2027-04-01T00:00", "4월~6월"],
    [3, "month", "2026-12-15T10:00", "2027-02-10T12:00", "12월~2027년 2월"],
  ] as const)("%i %s, %s 에 고르고 %s 이면 %s", (every, unit, since, at, expected) => {
    expect(title(every, unit, since, at)).toBe(expected);
  });

  it("날은 그 시간대의 것이다", () => {
    const at = new Date("2027-01-03T20:00:00Z");
    expect(dayOf(SEOUL, at)).toBe("2027-01-04");
    expect(dayOf("America/New_York", at)).toBe("2027-01-03");
    expect(periodAt({ every: 1, unit: "week" }, at, at, "America/New_York")).toEqual({
      from: "2026-12-28",
      to: "2027-01-03",
    });
  });

  it("서머타임이 든 주와 달도 날로 센다", () => {
    const since = new Date("2027-03-08T17:00:00Z");
    const at = new Date("2027-03-15T03:59:00Z"); // 뉴욕 3월 14일 23:59 — 그날 02시에 한 시간을 건너뛰었다
    const tz = "America/New_York";
    expect(periodAt({ every: 1, unit: "week" }, since, at, tz)).toEqual({
      from: "2027-03-08",
      to: "2027-03-14",
    });
    expect(periodAt({ every: 1, unit: "week" }, since, new Date(at.getTime() + 60_000), tz).from).toBe(
      "2027-03-15",
    );
  });

  it("다음 날은 달과 해를 넘는다", () => {
    expect(nextDay("2027-02-28")).toBe("2027-03-01");
    expect(nextDay("2026-12-31")).toBe("2027-01-01");
  });
});

describe("AutomationSession", () => {
  const period = (every: unknown, unit: string) =>
    AutomationSession.safeParse({ mode: "period", period: { every, unit } }).success;

  it("한도까지만 받는다", () => {
    expect([period(1, "day"), period(365, "day"), period(52, "week"), period(12, "month")]).toEqual(
      Array(4).fill(true),
    );
    expect([period(366, "day"), period(53, "week"), period(13, "month")]).toEqual(Array(3).fill(false));
  });

  it("0, 음수, 소수, 빈칸, 글자, 모르는 단위는 거절한다", () => {
    for (const every of [0, -1, 1.5, "", "2", null, undefined, Number.NaN])
      expect(period(every, "day")).toBe(false);
    expect(period(1, "year")).toBe(false);
    expect(AutomationSession.safeParse({ mode: "period" }).success).toBe(false);
  });

  it("적지 않으면 늘 같은 세션이다 — 옛 화면이 보낸 본문", () => {
    const body = {
      kind: "webhook",
      name: "배포",
      channelId: "01a09fc9-d204-7551-89d6-38544d07a102",
      bodyMd: "알림",
    };
    expect(CreateAutomationBody.parse(body).session).toEqual({ mode: "same" });
  });
});
