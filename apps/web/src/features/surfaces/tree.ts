import {
  CATALOG_ID,
  childrenOf,
  type MessageSurface,
  readComponent,
  type SurfaceComponent,
  type SurfaceComponentName,
} from "@dodok/shared";

/** 카드의 부품 하나. `c` 가 없으면 이 웹이 그릴 줄 모르는 부품이다 */
export type SurfaceNode = { id: string; c: SurfaceComponent | undefined; children: SurfaceNode[] };

/**
 * `root` 부터의 나무. 부품마다 한 번만 넣는다 — 서버가 순환과 겹침을 거절하지만, 옛 행이 깨져 있어도 끝난다.
 * 모르는 카탈로그의 카드는 이름이 같아도 뜻이 다를 수 있어 통째로 모르는 것으로 본다
 */
export function surfaceTree(surface: MessageSurface): SurfaceNode {
  const { catalogId, components } = surface.message.createSurface;
  const byId = new Map(components.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const node = (id: string): SurfaceNode => {
    const raw = seen.has(id) || catalogId !== CATALOG_ID ? undefined : byId.get(id);
    seen.add(id);
    const c = raw && readComponent(raw);
    return { id, c, children: c && raw ? childrenOf(raw).map(node) : [] };
  };
  return node("root");
}

/** 이 웹이 그리지 못하는 부품이 들어 있는가 */
export const hasUnsupported = (node: SurfaceNode): boolean => !node.c || node.children.some(hasUnsupported);

/** 나무의 버튼들, 화면에 나오는 순서로 */
export function buttonsIn(
  node: SurfaceNode,
): (SurfaceNode & { c: Extract<SurfaceComponent, { component: "Button" }> })[] {
  const { c } = node;
  if (c?.component === "Button") return [{ ...node, c }];
  return node.children.flatMap(buttonsIn);
}

export const has = (node: SurfaceNode, name: SurfaceComponentName): boolean =>
  node.c?.component === name || node.children.some((child) => has(child, name));
