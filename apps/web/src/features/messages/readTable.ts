import type { TableCell } from "@dodok/shared";
import type { CopiedTable } from "@/features/surfaces/tableCopy";

/** 보이는 글만 읽는다. 각주 번호는 빼야 한다: `12.5` 뒤에 붙어 `12.51` 이 된다 */
function readCell(cell: Element): TableCell {
  const el = cell.cloneNode(true) as Element;
  for (const hidden of el.querySelectorAll("sup, [aria-hidden='true']")) hidden.remove();
  for (const br of el.querySelectorAll("br")) br.replaceWith(" ");
  const text = el.textContent.trim();
  if (text === "") return { kind: "blank" };
  // 스프레드시트의 칸은 주소를 하나만 갖는다. 글 사이의 링크를 넣으면 칸 전체가 그 링크가 된다
  const links = el.querySelectorAll("a");
  const href = links.length === 1 && links[0]!.textContent.trim() === text && links[0]!.getAttribute("href");
  return { kind: "text", text, ...(href && /^(https?|mailto):/i.test(href) ? { url: href } : {}) };
}

/** 화면에 그린 마크다운 표를 카드의 표와 같은 꼴로 읽는다 */
export function readTable(table: HTMLTableElement): CopiedTable {
  const [head = [], ...rows] = [...table.rows].map((row) => [...row.cells].map(readCell));
  return { columns: head.map((cell) => (cell.kind === "text" ? cell.text : "")), rows };
}
