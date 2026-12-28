import { describe, expect, it } from "vitest";
import {
  BOARD_BRIEF_CLOSING,
  BOARD_LIMITS,
  BoardItemCloseBody,
  BoardItemCreateBody,
  BoardItemPatchBody,
  BoardLinkBody,
  boardBrief,
  boardItemPath,
  findBoardItemLinks,
  SUBSESSION_BRIEF_MAX,
} from "../src";

const CH = "01a2ba24-e7ac-7463-b553-ae5bfb4240c1";
const ID = "01a2ba25-7f32-7368-94af-486d250a597e";
const item = {
  number: 12,
  title: "쿠폰 되돌리기",
  description: "취소하면 되돌린다",
  doneMeans: "- 1분 안에",
};

describe("boardBrief", () => {
  it("가장 길게 채워도 서브세션의 요청 내용 한도 안이다", () => {
    const longest = boardBrief({
      number: 999_999_999,
      title: "가".repeat(BOARD_LIMITS.titleMax),
      description: "나".repeat(BOARD_LIMITS.descriptionMax),
      doneMeans: "다".repeat(BOARD_LIMITS.doneMeansMax),
    });
    expect(longest).toContain(BOARD_BRIEF_CLOSING);
    expect(longest.length).toBeLessThanOrEqual(SUBSESSION_BRIEF_MAX);
  });
  it("완료 조건이 있을 때만 조건마다 답하라는 문장이 끝에 붙는다", () => {
    expect(boardBrief(item)).toBe(
      `쿠폰 되돌리기 (현황판 12번)\n\n취소하면 되돌린다\n\n완료 조건\n- 1분 안에\n\n${BOARD_BRIEF_CLOSING}`,
    );
    expect(boardBrief({ ...item, description: "", doneMeans: "" })).toBe("쿠폰 되돌리기 (현황판 12번)");
  });
});

describe("요청 본문", () => {
  it("한도의 경계 — 앞뒤 공백은 세지 않는다", () => {
    const ok = (b: unknown) => BoardItemCreateBody.safeParse(b).success;
    expect(ok({ title: ` ${"가".repeat(120)} ` })).toBe(true);
    expect(ok({ title: "가".repeat(121) })).toBe(false);
    expect(ok({ title: "   " })).toBe(false);
    expect(ok({ title: "가", description: "가".repeat(6001) })).toBe(false);
    expect(ok({ title: "가", doneMeans: "가".repeat(1501) })).toBe(false);
    expect(ok({ title: "가", status: "done" })).toBe(false);
  });
  it("수정은 contentVersion 만으로는 받지 않고, 상태는 직접 하기뿐이다", () => {
    expect(BoardItemPatchBody.safeParse({ contentVersion: 1 }).success).toBe(false);
    expect(BoardItemPatchBody.safeParse({ contentVersion: 1, status: "in_progress" }).success).toBe(true);
    for (const status of ["waiting", "suggested", "done", "needs_you"])
      expect(BoardItemPatchBody.safeParse({ contentVersion: 1, status }).success).toBe(false);
  });
  it("닫기에는 글이 있어야 한다", () => {
    expect(BoardItemCloseBody.safeParse({ version: 1, status: "done", text: " " }).success).toBe(false);
    expect(BoardItemCloseBody.parse({ version: 1, status: "done", text: "됨" }).force).toBe(false);
  });
  it("링크는 https 만", () => {
    const ok = (url: string) => BoardLinkBody.safeParse({ url }).success;
    expect(ok("https://example.com/a")).toBe(true);
    for (const url of ["http://example.com", "javascript:alert(1)", "data:text/html,x", "example.com", ""])
      expect(ok(url)).toBe(false);
  });
});

describe("findBoardItemLinks", () => {
  const O = "https://chat.example.com";
  const link = `${O}${boardItemPath(CH, ID)}`;
  it("채널 주소와 세션 주소를 모두 찾고 같은 항목은 한 번만", () => {
    expect(
      findBoardItemLinks(`${link} (${O}/c/${CH}/s/${CH}/board/${ID.toUpperCase()}?view=main)`, O),
    ).toEqual([{ channelId: CH, itemId: ID }]);
  });
  it("다른 오리진, 이어진 글자, 목록 주소는 아니다", () => {
    for (const text of [
      link.replace("chat.", "evil."),
      `${link}0`,
      `${link}-x`,
      `${O}/c/${CH}/board`,
      `${O}/board/${ID}`,
    ])
      expect(findBoardItemLinks(text, O)).toEqual([]);
  });
  it("다섯 개까지", () => {
    const many = Array.from({ length: 8 }, (_, i) => link.replace(/.$/, String(i))).join(" ");
    expect(findBoardItemLinks(many, O)).toHaveLength(5);
  });
});
