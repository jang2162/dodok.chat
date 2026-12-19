// 이름 붙인 묶음(사이드바 개인 섹션·세션 그룹)의 바꾸기 — 순수 함수. 받은 배열을 고치지 않고, 바뀐 것이 없으면 같은 배열을 돌려준다.
// 없는 그룹 id·항목 id 를 받아도 배치를 깨지 않는다(낡은 메뉴·끌기에서 올 수 있다)

export type Group = { id: string; name: string; collapsed: boolean; items: string[] };

const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));
const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * 항목을 그룹의 index 자리로 옮긴다(다른 그룹에서 왔으면 거기서 뺀다 — 한 항목은 한 그룹에만). index 는 옮긴 뒤 목록의 자리이고 넘치면
 * 맨 아래. `to` 가 null 이면 그룹에서 뺀다
 */
export function moveItem(
  groups: Group[],
  itemId: string,
  to: { groupId: string; index: number } | null,
): Group[] {
  if (to && !groups.some((g) => g.id === to.groupId)) return groups;
  const next = groups.map((g) => {
    const items = g.items.filter((id) => id !== itemId);
    if (g.id === to?.groupId) items.splice(clamp(to.index, items.length), 0, itemId);
    return sameOrder(items, g.items) ? g : { ...g, items };
  });
  return next.every((g, i) => g === groups[i]) ? groups : next;
}

/** 새 그룹은 맨 아래, 빈 채 펼친 채 */
export const addGroup = (groups: Group[], name: string, id: string): Group[] => [
  ...groups,
  { id, name: name.trim(), collapsed: false, items: [] },
];

export function patchGroup(
  groups: Group[],
  id: string,
  change: Partial<Pick<Group, "name" | "collapsed">>,
): Group[] {
  const group = groups.find((g) => g.id === id);
  if (!group) return groups;
  const next = { ...group, ...change, name: (change.name ?? group.name).trim() };
  if (next.name === group.name && next.collapsed === group.collapsed) return groups;
  return groups.map((g) => (g === group ? next : g));
}

/** 그룹을 지운다 — 안의 항목은 어느 그룹에도 없게 된다 */
export const removeGroup = (groups: Group[], id: string): Group[] =>
  groups.some((g) => g.id === id) ? groups.filter((g) => g.id !== id) : groups;

/** 그룹을 index 자리로(옮긴 뒤 목록의 자리, 넘치면 맨 아래) */
export function moveGroup(groups: Group[], id: string, index: number): Group[] {
  const group = groups.find((g) => g.id === id);
  if (!group) return groups;
  const next = groups.filter((g) => g !== group);
  next.splice(clamp(index, next.length), 0, group);
  return next.every((g, i) => g === groups[i]) ? groups : next;
}

/** 놓은 줄의 자리(끄는 것을 뺀 목록에서). after 면 그 뒤. 없으면 undefined */
export function dropIndex(
  items: readonly string[],
  activeId: string,
  overId: string,
  after: boolean,
): number | undefined {
  const index = items.filter((id) => id !== activeId).indexOf(overId);
  return index < 0 ? undefined : index + (after ? 1 : 0);
}
