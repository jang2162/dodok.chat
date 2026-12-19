import { describe, expect, it } from "vitest";
import * as root from "../src/index";
import { EMPTY_SESSION_LAYOUT, SessionGroup, SessionLayout, SessionLayoutView } from "../src/session-layout";

const ID = (n: number) => `01a09fc9-d204-7551-89d6-38544d07${n.toString(16).padStart(4, "0")}`;
const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => ID(from + i));
const group = (n: number, items: string[] = []) => ({
  id: ID(n),
  name: `그룹 ${n}`,
  collapsed: false,
  items,
});
const passes = (pinned: string[], groups: object[] = []) =>
  SessionLayout.safeParse({ pinned, groups }).success;

describe("SessionLayout", () => {
  it("정상 배치를 받는다 — 그룹 이름은 앞뒤 공백을 깎는다", () => {
    const parsed = SessionLayout.parse({
      pinned: [ID(1000)],
      groups: [{ ...group(1, [ID(1001), ID(1002)]), name: "  업무  " }, group(2)],
    });
    expect(parsed.groups[0]?.name).toBe("업무");
    expect(parsed.groups[0]?.items).toEqual([ID(1001), ID(1002)]);
    expect(SessionLayout.parse(EMPTY_SESSION_LAYOUT)).toEqual({ pinned: [], groups: [] });
  });

  it("이름은 trim 뒤 1~40자 — 공백만·41자는 거절", () => {
    expect(SessionGroup.safeParse({ ...group(1), name: "   " }).success).toBe(false);
    expect(SessionGroup.safeParse({ ...group(1), name: ` ${"가".repeat(40)} ` }).success).toBe(true);
    expect(SessionGroup.safeParse({ ...group(1), name: "가".repeat(41) }).success).toBe(false);
  });

  it("그룹은 50개까지 — 51번째는 거절", () => {
    const fifty = Array.from({ length: 50 }, (_, i) => group(i + 1));
    expect(passes([], fifty)).toBe(true);
    expect(passes([], [...fifty, group(51)])).toBe(false);
  });

  it("겹침은 거절 — 그룹 id, pinned 안, 한 그룹 안, 두 그룹 사이", () => {
    expect(passes([], [group(1), group(1)])).toBe(false);
    expect(passes([ID(1000), ID(1000)])).toBe(false);
    expect(passes([], [group(1, [ID(1000), ID(1000)])])).toBe(false);
    expect(passes([], [group(1, [ID(1000)]), group(2, [ID(1000)])])).toBe(false);
  });

  it("고정과 한 그룹에 함께 든 세션은 통과한다(G4)", () => {
    expect(passes([ID(1000)], [group(1, [ID(1000)])])).toBe(true);
  });

  it("서로 다른 세션은 500개까지 — 고정과 그룹을 합쳐 세고, 둘 다 든 것은 하나로 센다", () => {
    expect(passes(ids(1000, 250), [group(1, ids(2000, 250))])).toBe(true);
    expect(passes(ids(1000, 250), [group(1, ids(2000, 251))])).toBe(false);
    expect(passes(ids(1000, 500), [group(1, ids(1000, 500))])).toBe(true);
    expect(passes(ids(1000, 500), [group(1, ids(1001, 500))])).toBe(false);
  });

  it("SessionLayoutView 는 배치와 그 세션들", () => {
    const view = { layout: { pinned: [ID(1000)], groups: [] }, conversations: [] };
    expect(SessionLayoutView.parse(view)).toEqual(view);
    expect(SessionLayoutView.safeParse({ layout: view.layout }).success).toBe(false);
  });

  it("패키지 루트에서 내보낸다", () => {
    expect(root.SessionLayout).toBe(SessionLayout);
    expect(root.EMPTY_SESSION_LAYOUT).toBe(EMPTY_SESSION_LAYOUT);
    expect(root.SESSION_LAYOUT_LIMITS).toEqual({ groups: 50, nameMax: 40, sessions: 500 });
  });
});
