import { trimJosa } from "@dodok/shared";

/** mdast 에서 쓰는 만큼만 */
type Node = {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { autolink?: boolean };
};

const visit = (node: Node, link: (node: Node, parent: Node, at: number) => void): void => {
  const { children } = node;
  if (!children) return;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.type === "link") link(child, node, i);
    else visit(child, link);
  }
};

/** 글에서 저절로 링크가 된 주소에 표시를 남긴다 — `<주소>` 와 `[글](주소)` 는 원문이 보이는 글보다 길다 */
export function markAutolinks() {
  return (tree: Node): void =>
    visit(tree, (node) => {
      const text = node.children?.length === 1 ? node.children[0]!.value : undefined;
      if (text === undefined || !node.url?.endsWith(text)) return;
      const { start, end } = node.position ?? {};
      const written =
        start?.offset === undefined || end?.offset === undefined ? undefined : end.offset - start.offset;
      if (written === undefined || written === text.length) node.data = { ...node.data, autolink: true };
    });
}

/** 표시한 주소의 끝에 붙은 조사를 링크 밖으로 뺀다. 한글 문장 부호에서 자르는 것(@streamdown/cjk) 뒤에 돈다 */
export function trimAutolinks() {
  return (tree: Node): void =>
    visit(tree, (node, parent, at) => {
      const text = node.children?.[0];
      if (!node.data?.autolink || text?.value === undefined) return;
      const kept = trimJosa(text.value);
      if (kept === text.value) return;
      const rest = text.value.slice(kept.length);
      node.url = node.url!.slice(0, -rest.length);
      text.value = kept;
      parent.children!.splice(at + 1, 0, { type: "text", value: rest });
    });
}
