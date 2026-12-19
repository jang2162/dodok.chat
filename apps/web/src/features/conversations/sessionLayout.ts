import {
  type Conversation,
  SESSION_LAYOUT_LIMITS,
  type SessionGroup,
  type SessionLayout,
} from "@dodok/shared";
import type { DndData } from "@/features/grouping/dnd";
import { dropIndex, moveGroup, moveItem } from "@/features/grouping/groups";
import { byActivity } from "./cache";

// 세션 고정과 그룹의 배치 바꾸기(세션 그룹 스펙 G3~G6·G10·G13) — 순수 함수. 받은 배치를 고치지 않고, 바뀐 것이 없으면 같은 배치를
// 돌려준다(저장하지 않게)

/** 「고정」의 container·zone 이름 — 그룹 id 자리에 온다(그룹 id 는 UUID 라 겹치지 않는다) */
export const PINNED = "pinned";

const withGroups = (l: SessionLayout, groups: SessionGroup[]): SessionLayout =>
  groups === l.groups ? l : { ...l, groups };

export const groupOf = (l: SessionLayout, id: string): string | undefined =>
  l.groups.find((g) => g.items.includes(id))?.id;

/** 넣을 수 있는가 — 이미 고정했거나 그룹에 들었으면 늘, 아니면 서로 다른 세션이 상한보다 적을 때(G13) */
export function canPlace(l: SessionLayout, id: string): boolean {
  const placed = new Set([...l.pinned, ...l.groups.flatMap((g) => g.items)]);
  return placed.has(id) || placed.size < SESSION_LAYOUT_LIMITS.sessions;
}

/** 고정한다 — 들어 있던 그룹은 기억한다(G4). index 를 주지 않으면 맨 아래이고, 이미 고정했으면 그대로 */
export function pinSession(l: SessionLayout, id: string, index?: number): SessionLayout {
  if (!canPlace(l, id) || (index === undefined && l.pinned.includes(id))) return l;
  const pinned = l.pinned.filter((x) => x !== id);
  pinned.splice(index ?? pinned.length, 0, id);
  return pinned.length === l.pinned.length && pinned.every((x, i) => x === l.pinned[i])
    ? l
    : { ...l, pinned };
}

/** 고정을 푼다 — 그룹에 들어 있었으면 그 자리로 돌아간다 */
export const unpinSession = (l: SessionLayout, id: string): SessionLayout =>
  l.pinned.includes(id) ? { ...l, pinned: l.pinned.filter((x) => x !== id) } : l;

/** 그룹으로 옮기고 고정을 푼다. index 를 주지 않으면 맨 아래 */
export function moveToGroup(l: SessionLayout, id: string, groupId: string, index = Infinity): SessionLayout {
  if (!canPlace(l, id) || !l.groups.some((g) => g.id === groupId)) return l;
  return unpinSession(withGroups(l, moveItem(l.groups, id, { groupId, index })), id);
}

/** 그룹에서만 뺀다 — 고정은 그대로 */
export const removeFromGroup = (l: SessionLayout, id: string): SessionLayout =>
  withGroups(l, moveItem(l.groups, id, null));

/** 고정도 그룹도 뺀다 — 「나머지」로 */
export const toRest = (l: SessionLayout, id: string): SessionLayout =>
  unpinSession(removeFromGroup(l, id), id);

/** 세션을 놓은 자리가 어디인가 — `PINNED`·그룹 id, 「나머지」면 null */
export const dropTarget = (over: DndData): string | null =>
  over.kind === "item" ? over.container : over.kind === "zone" ? over.sectionId : over.id;

/**
 * 놓은 자리 → 배치 바꾸기(스펙 5장의 표). 자리는 놓을 때의 배치(끌기 중 온 다른 탭의 배치일 수 있다)에서 놓은 줄을 찾아 정한다 —
 * 그 줄이나 그룹이 없어졌으면 그대로
 */
export function dropSession(
  active: DndData,
  over: DndData,
  after: boolean,
): (l: SessionLayout) => SessionLayout {
  return (l) => {
    if (active.kind === "section") {
      if (over.kind !== "section") return l;
      const ids = l.groups.map((g) => g.id);
      const index = dropIndex(ids, active.id, over.id, after);
      return index === undefined ? l : withGroups(l, moveGroup(l.groups, active.id, index));
    }
    if (active.kind !== "item") return l;
    const { id } = active;
    const target = dropTarget(over);
    if (target === null) return toRest(l, id);
    // 줄이 아닌 자리(머리·빈 고정 자리)는 맨 아래
    let index = Infinity;
    if (over.kind === "item") {
      const items = target === PINNED ? l.pinned : l.groups.find((g) => g.id === target)?.items;
      const at = dropIndex(items ?? [], id, over.id, after);
      if (at === undefined) return l;
      index = at;
    }
    return target === PINNED ? pinSession(l, id, index) : moveToGroup(l, id, target, index);
  };
}

/**
 * 화면에 그릴 묶음(G3) — 고정, 그룹, 나머지(최근 활동순). 열린 세션은 어딘가에 꼭 있다: 배치와 함께 받은 세션(`known`)은 아직 받지
 * 않은 쪽의 것이라도, 배치에서 빠졌어도 「나머지」에 둔다. 닫힌 세션은 그리지 않고 배치에만 남는다(G6). 같은 세션이 양쪽에 있으면 목록의
 * 값을 쓴다
 */
export function arrangeSessions({
  layout,
  known,
  listed,
}: {
  layout: SessionLayout;
  /** 배치와 함께 받은 것 */
  known: readonly Conversation[];
  /** 열림 목록의 받은 쪽 */
  listed: readonly Conversation[];
}): {
  pinned: Conversation[];
  groups: { group: SessionGroup; conversations: Conversation[] }[];
  rest: Conversation[];
} {
  const open = new Map<string, Conversation>();
  for (const c of [...known, ...listed]) {
    if (c.closedAt === undefined) open.set(c.id, c);
    else open.delete(c.id);
  }
  const placed = new Set<string>();
  /** 아직 어디에도 두지 않은 열린 세션만 — 고정이 먼저라 고정한 세션은 그룹에서 빠진다(G4) */
  const take = (ids: readonly string[]): Conversation[] =>
    ids.flatMap((id) => {
      const c = open.get(id);
      if (!c || placed.has(id)) return [];
      placed.add(id);
      return [c];
    });
  const pinned = take(layout.pinned);
  const groups = layout.groups.map((group) => ({ group, conversations: take(group.items) }));
  return { pinned, groups, rest: [...open.values()].filter((c) => !placed.has(c.id)).sort(byActivity) };
}
