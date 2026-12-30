import { describe, expect, it } from "vitest";
import { type ApprovalPlace, approvalRefusal, dmAccessAllows, type DmAccess } from "../src";

// 도구 승인을 누가 결정하는가 — 서버와 웹이 함께 쓰는 표 하나. 여기서 한 칸이 바뀌면 둘이 함께 바뀐다
const PEOPLE = {
  owner: { id: "owner", role: "owner" },
  admin: { id: "admin", role: "admin" },
  requester: { id: "requester", role: "member" },
  keeper: { id: "keeper", role: "member" },
  member: { id: "member", role: "member" },
  gone: { id: "gone", role: undefined },
} as const;
type Who = keyof typeof PEOPLE;

/** 결정할 수 있는 사람 — keeper 는 채널 관리자이자 DM 의 주인이다 */
const deciders = (
  place: ApprovalPlace,
  kind: string,
  requestedBy: string | null,
  agent: { active: boolean; dmAccess: DmAccess } | undefined,
) =>
  (Object.keys(PEOPLE) as Who[]).filter(
    (name) =>
      approvalRefusal({
        place,
        approval: { kind, requestedBy },
        who: PEOPLE[name],
        dmOwnerId: "keeper",
        agent,
        channelAdmin: name === "keeper",
      }) === null,
  );
const everyone = { active: true, dmAccess: "everyone" } as const;
const admins = { active: true, dmAccess: "admins" } as const;
const off = { active: true, dmAccess: "off" } as const;
const ADMINS: Who[] = ["owner", "admin"];

describe("approvalRefusal", () => {
  it.each([
    [
      "DM 이 모두에게 열린 에이전트, 시킨 사람 있음 — 참여자 누구나",
      "requester",
      everyone,
      [...ADMINS, "requester", "keeper", "member"],
    ],
    ["시킨 사람이 나갔어도 같다", "left", everyone, [...ADMINS, "requester", "keeper", "member"]],
    ["시킨 사람 없음 — 채널 관리자", null, everyone, [...ADMINS, "keeper"]],
    ["DM 이 관리자에게만 열림 — 시킨 사람도 넘지 못한다", "requester", admins, ADMINS],
    ["DM 이 관리자에게만 열림, 시킨 사람 없음", null, admins, ADMINS],
    ["DM 끔", "requester", off, ADMINS],
    ["꺼졌거나 보관한 에이전트", "requester", { ...everyone, active: false }, ADMINS],
    ["찾지 못한 에이전트", null, undefined, ADMINS],
  ] as [string, string | null, typeof everyone | undefined, Who[]][])(
    "비공개 채널 — %s",
    (_, requestedBy, agent, expected) => {
      expect(deciders("private", "exec", requestedBy, agent)).toEqual(expected);
      expect(deciders("private", "tool", requestedBy, agent)).toEqual(expected);
    },
  );

  it("공개 채널은 관리자만 — 에이전트의 DM 허용도 채널 관리자도 보지 않는다", () => {
    for (const by of ["requester", null]) expect(deciders("public", "exec", by, everyone)).toEqual(ADMINS);
  });

  it("확인 카드는 두 채널에서 시킨 사람만, 없으면 아무도", () => {
    for (const place of ["public", "private"] as const) {
      expect(deciders(place, "dodok_control", "requester", everyone)).toEqual(["requester"]);
      expect(deciders(place, "dodok_control", null, everyone)).toEqual([]);
    }
  });

  it("DM 은 주인만, 그룹 DM 은 시킨 사람만 — 모르는 자리는 아무도", () => {
    for (const kind of ["exec", "dodok_control"]) {
      expect(deciders("dm", kind, "requester", everyone)).toEqual(["keeper"]);
      expect(deciders("direct", kind, "requester", everyone)).toEqual(["requester"]);
      expect(deciders("direct", kind, null, everyone)).toEqual([]);
      expect(deciders("unknown", kind, "requester", everyone)).toEqual([]);
    }
  });

  it("누구인지 모르면 결정하지 못한다 — 비어 있는 값끼리 같다고 보지 않는다", () => {
    for (const place of ["public", "private", "dm", "direct"] as const)
      expect(
        approvalRefusal({
          place,
          approval: { kind: "exec", requestedBy: undefined },
          who: { id: undefined, role: "owner" },
          dmOwnerId: undefined,
          agent: everyone,
          channelAdmin: true,
        }),
      ).toBe("not_member");
  });
});

it("dmAccessAllows", () => {
  const allowed = (access: DmAccess) =>
    ["owner", "admin", "member", "guest", undefined].filter((role) => dmAccessAllows(access, role));
  expect(allowed("off")).toEqual([]);
  expect(allowed("admins")).toEqual(["owner", "admin"]);
  expect(allowed("everyone")).toEqual(["owner", "admin", "member"]);
});
