import type { TableCell, TableView } from "@dodok/shared";
import { STATE_TEXT } from "./states";

/** 칸의 글 — 숫자는 꾸미지 않는다 */
export function cellText(cell: TableCell): string {
  if (cell.kind === "blank") return "";
  if (cell.kind === "number") return String(cell.value);
  return cell.kind === "state" ? (cell.text ?? STATE_TEXT[cell.state]) : cell.text;
}

const FORMULA = /^[=+\-@＝＋－＠]/;
/** 끝까지 수일 때만이다. `-$5+A1` 처럼 뒤에 식이 이어지면 실행된다 */
const NUMBER = /^[+-]?[$₩€£¥]?[\d.,]+%?$/;
/**
 * 스프레드시트는 붙여 넣은 글이 `=` 같은 글자로 시작하면 수식으로 실행한다(다른 칸의 값을 바깥 주소로 보내는 수식도). 앞에 `'` 를 붙여 글로
 * 둔다. 「-3.1%」 같은 수와, 빈칸 자리에 적는 「-」 하나는 실행되지 않으므로 그대로다
 */
function pasteText(cell: TableCell): string {
  const text = cellText(cell).replace(/\s+/g, " ").trim();
  return cell.kind !== "number" && text.length > 1 && FORMULA.test(text) && !NUMBER.test(text)
    ? `'${text}`
    : text;
}

const escape = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

export type CopiedTable = Pick<TableView, "columns" | "rows"> & Partial<Pick<TableView, "total">>;

/** 클립보드에 넣을 두 벌: 문서와 스프레드시트가 읽는 HTML, 그 밖이 읽는 탭으로 나눈 글. 화면에 안 보이는 줄까지 모두 넣는다 */
export function tableClipboard({ columns, rows, total }: CopiedTable): { html: string; text: string } {
  const head = columns.map((name): TableCell => ({ kind: "text", text: name }));
  const lines = [head, ...rows, ...(total ? [total] : [])];
  const row = (cells: readonly TableCell[], tag: "th" | "td") =>
    `<tr>${cells
      .map((cell) => {
        const text = escape(pasteText(cell));
        return `<${tag}>${cell.kind === "text" && cell.url ? `<a href="${escape(cell.url)}">${text}</a>` : text}</${tag}>`;
      })
      .join("")}</tr>`;
  return {
    html: `<table>${lines.map((cells, i) => row(cells, i === 0 ? "th" : "td")).join("")}</table>`,
    text: lines.map((cells) => cells.map(pasteText).join("\t")).join("\n"),
  };
}
