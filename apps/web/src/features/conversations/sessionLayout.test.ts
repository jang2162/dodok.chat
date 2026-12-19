import type { Conversation, SessionLayout } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import type { DndData } from "@/features/grouping/dnd";
import { CH, uid } from "../../../test/fixtures";
import { conversationOf } from "../../../test/shellApi";
import {
  arrangeSessions,
  canPlace,
  dropSession,
  groupOf,
  moveToGroup,
  PINNED,
  pinSession,
  removeFromGroup,
  toRest,
  unpinSession,
} from "./sessionLayout";

// 세션 고정과 그룹의 순수 함수(세션 그룹 스펙 G3~G6·G10·G13)

const [A, B, C, D, E] = [1, 2, 3, 4, 5].map((n) => uid(5_000 + n)) as [
  string,
  string,
  string,
  string,
  string,
];
const G1 = uid(9_001);
const G2 = uid(9_002);
const G3 = uid(9_003);
const at = (min: number) => new Date(Date.UTC(2027, 0, 15, 8, min)).toISOString();
const conv = (id: string, min: number, over: Partial<Conversation> = {}) =>
  conversationOf(CH, { id, title: id.slice(-1), createdAt: at(0), lastMessageAt: at(min), ...over });
const layout = (pinned: string[], ...groups: string[][]): SessionLayout => ({
  pinned,
  groups: groups.map((items, i) => ({
    id: [G1, G2, G3][i] as string,
    name: `그룹${i + 1}`,
    collapsed: false,
    items,
  })),
});
const shape = (l: SessionLayout) => [l.pinned, ...l.groups.map((g) => g.items)];
const ids = (cs: readonly Conversation[]) => cs.map((c) => c.id);
const arranged = (l: SessionLayout, known: Conversation[], listed: Conversation[] = []) => {
  const out = arrangeSessions({ layout: l, known, listed });
  return {
    pinned: ids(out.pinned),
    groups: out.groups.map((g) => ids(g.conversations)),
    rest: ids(out.rest),
  };
};

describe("고정과 그룹 바꾸기", () => {
  it("그룹에 든 세션을 고정하면 배치의 그룹에는 남고 화면에서는 「고정」에만 — 풀면 그 그룹의 원래 자리(G4)", () => {
    const all = [conv(A, 1), conv(B, 2), conv(C, 3)];
    const before = layout([], [A, B, C]);
    const pinned = pinSession(before, B);
    expect(shape(pinned)).toEqual([[B], [A, B, C]]);
    expect(arranged(pinned, all)).toEqual({ pinned: [B], groups: [[A, C]], rest: [] });
    const back = unpinSession(pinned, B);
    expect(shape(back)).toEqual([[], [A, B, C]]);
    expect(arranged(back, all)).toEqual({ pinned: [], groups: [[A, B, C]], rest: [] });
    // 받은 배치는 그대로
    expect(shape(before)).toEqual([[], [A, B, C]]);
  });

  it("고정된 세션을 그룹으로 옮기면 고정이 풀린다 — 기본 자리는 맨 아래, index 를 주면 그 자리", () => {
    const l = layout([A, B], [C], [D]);
    expect(shape(moveToGroup(l, A, G1))).toEqual([[B], [C, A], [D]]);
    expect(shape(moveToGroup(l, A, G1, 0))).toEqual([[B], [A, C], [D]]);
    // 다른 그룹에서 왔으면 거기서 빠진다
    expect(shape(moveToGroup(l, D, G1))).toEqual([[A, B], [C, D], []]);
    // 없는 그룹으로는 옮기지 않는다 — 고정도 그대로
    expect(moveToGroup(l, A, G3)).toBe(l);
  });

  it("고정의 기본 자리는 맨 아래, 이미 고정된 것은 index 를 줄 때만 옮긴다", () => {
    const l = layout([A, B]);
    expect(shape(pinSession(l, C))).toEqual([[A, B, C]]);
    expect(shape(pinSession(l, C, 1))).toEqual([[A, C, B]]);
    expect(shape(pinSession(l, B, 0))).toEqual([[B, A]]);
    expect(pinSession(l, A)).toBe(l);
    expect(pinSession(l, A, 0)).toBe(l);
  });

  it("빼기 — removeFromGroup 은 고정을 두고, toRest 는 둘 다 뺀다. 바뀔 것이 없으면 같은 배치", () => {
    const l = layout([A], [A, B]);
    expect(shape(removeFromGroup(l, A))).toEqual([[A], [B]]);
    expect(shape(toRest(l, A))).toEqual([[], [B]]);
    expect(removeFromGroup(l, C)).toBe(l);
    expect(unpinSession(l, B)).toBe(l);
    expect(toRest(l, C)).toBe(l);
    expect(groupOf(l, A)).toBe(G1);
    expect(groupOf(l, C)).toBeUndefined();
  });

  it("500개가 차면 새 세션은 어디에도 넣지 않는다(G13) — 이미 든 것은 고정하고 옮길 수 있다", () => {
    const many = Array.from({ length: 499 }, (_, i) => uid(20_000 + i));
    const almost = layout([A], many);
    expect(canPlace(layout([A], many.slice(1)), B)).toBe(true);
    expect(canPlace(almost, B)).toBe(false);
    expect(canPlace(almost, A)).toBe(true);
    expect(pinSession(almost, B)).toBe(almost);
    expect(moveToGroup(almost, B, G1)).toBe(almost);
    const inGroup = many[3] as string;
    expect(pinSession(almost, inGroup).pinned).toEqual([A, inGroup]);
    // 고정하고 그룹에도 든 것은 하나로 센다
    expect(canPlace(layout(many, many), B)).toBe(true);
  });
});

describe("arrangeSessions", () => {
  it("닫힌 세션은 어디에도 없다 — 배치에는 남아 다시 열면 제자리(G6)", () => {
    const l = layout([A, B], [C, D, E]);
    const closed = { closedAt: at(9) };
    const known = [conv(A, 1, closed), conv(B, 2), conv(C, 3), conv(D, 4, closed), conv(E, 5)];
    expect(arranged(l, known)).toEqual({ pinned: [B], groups: [[C, E]], rest: [] });
    const reopened = known.map(({ closedAt: _closed, ...c }) => c);
    expect(arranged(l, reopened)).toEqual({ pinned: [A, B], groups: [[C, D, E]], rest: [] });
  });

  it("고정·그룹 안은 배치 순서(활동 시각과 무관), 「나머지」는 최근 활동순", () => {
    const listed = [conv(A, 1), conv(B, 9), conv(C, 2), conv(D, 8), conv(E, 5)];
    expect(arranged(layout([], [A, B]), [], listed)).toEqual({
      pinned: [],
      groups: [[A, B]],
      rest: [D, E, C],
    });
    expect(arranged(layout([C, D]), [], listed).pinned).toEqual([C, D]);
  });

  it("known 에만 있고 배치에서 빠진 세션은 「나머지」에 — 받지 않은 쪽의 것이라도 사라지지 않는다", () => {
    expect(arranged(layout([], []), [conv(A, 1)], [conv(B, 9)])).toEqual({
      pinned: [],
      groups: [[]],
      rest: [B, A],
    });
  });

  it("known 과 listed 에 다 있으면 한 번, listed 의 값. 양쪽 다 모르는 id 는 건너뛴다", () => {
    const out = arrangeSessions({
      layout: layout([A, E], [D]),
      known: [conv(A, 1, { title: "옛 제목" }), conv(B, 1, { title: "옛 제목" })],
      listed: [conv(A, 3, { title: "새 제목" }), conv(B, 3, { title: "새 제목" })],
    });
    expect(out.pinned.map((c) => c.title)).toEqual(["새 제목"]);
    expect(out.rest.map((c) => c.title)).toEqual(["새 제목"]);
    expect(out.groups.map((g) => ids(g.conversations))).toEqual([[]]);
  });
});

describe("dropSession", () => {
  const item = (id: string, container: string | null): DndData => ({
    kind: "item",
    id,
    label: id,
    container,
  });
  const zone = (sectionId: string | null): DndData => ({ kind: "zone", sectionId, label: "자리" });
  const group = (id: string): DndData => ({ kind: "section", id, label: "그룹" });
  const l = layout([A, B], [C, D]);

  it("고정 줄 위·아래 — 순서 바꾸기와 밖에서 넣기(들어 있던 그룹은 기억한다)", () => {
    expect(shape(dropSession(item(B, PINNED), item(A, PINNED), false)(l))).toEqual([
      [B, A],
      [C, D],
    ]);
    expect(shape(dropSession(item(A, PINNED), item(B, PINNED), true)(l))).toEqual([
      [B, A],
      [C, D],
    ]);
    expect(shape(dropSession(item(C, G1), item(B, PINNED), false)(l))).toEqual([
      [A, C, B],
      [C, D],
    ]);
  });

  it("그룹 줄과 그룹 머리(맨 아래) — 고정은 풀린다", () => {
    expect(shape(dropSession(item(A, PINNED), item(D, G1), false)(l))).toEqual([[B], [C, A, D]]);
    expect(shape(dropSession(item(C, G1), item(D, G1), true)(l))).toEqual([
      [A, B],
      [D, C],
    ]);
    for (const over of [zone(G1), group(G1)])
      expect(shape(dropSession(item(E, null), over, false)(l))).toEqual([
        [A, B],
        [C, D, E],
      ]);
  });

  it("빈 고정 자리와 나머지(줄·머리)", () => {
    expect(shape(dropSession(item(C, G1), zone(PINNED), false)(layout([], [C])))).toEqual([[C], [C]]);
    for (const over of [zone(null), item(E, null)]) {
      expect(shape(dropSession(item(C, G1), over, false)(l))).toEqual([[A, B], [D]]);
      expect(shape(dropSession(item(A, PINNED), over, false)(layout([A], [A])))).toEqual([[], []]);
    }
  });

  it("그룹 순서 — 다른 그룹의 앞·뒤로", () => {
    const three = layout([], [A], [B], [C]);
    const order = (x: SessionLayout) => x.groups.map((g) => g.id);
    expect(order(dropSession(group(G3), group(G1), false)(three))).toEqual([G3, G1, G2]);
    expect(order(dropSession(group(G1), group(G2), true)(three))).toEqual([G2, G1, G3]);
    expect(dropSession(group(G1), item(A, G1), false)(three)).toBe(three);
  });

  it("자기 자리·없는 자리에 놓거나 501번째면 같은 배치", () => {
    expect(dropSession(item(A, PINNED), item(A, PINNED), false)(l)).toBe(l);
    expect(dropSession(item(C, G1), item(C, G1), false)(l)).toBe(l);
    expect(dropSession(item(C, G1), item(D, G1), false)(l)).toBe(l);
    expect(dropSession(item(D, G1), zone(G1), false)(l)).toBe(l);
    expect(dropSession(item(E, null), item(uid(1), null), false)(l)).toBe(l);
    expect(dropSession(group(G1), group(G1), false)(l)).toBe(l);
    // 끌기 중 온 다른 탭의 배치에서 사라진 줄·그룹
    expect(dropSession(item(C, G1), item(E, PINNED), false)(l)).toBe(l);
    expect(dropSession(item(A, PINNED), zone(G3), false)(l)).toBe(l);
    const full = layout(
      [],
      Array.from({ length: 500 }, (_, i) => uid(20_000 + i)),
    );
    for (const over of [zone(PINNED), zone(G1), item(uid(20_000), G1)])
      expect(dropSession(item(A, null), over, false)(full)).toBe(full);
  });
});
