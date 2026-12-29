import type { KeyboardEvent } from "react";

const SEARCH = "input[type=search]";
const ROW = "button[aria-pressed]:enabled, input[type=checkbox]:enabled";

/**
 * 여럿 고르는 창의 키 — 작성기의 `@` 목록과 같은 손놀림이다. 검색칸에서 ↓ 는 첫 줄로, 줄 사이는 ↑↓(첫 줄에서 ↑ 는 검색칸으로), 빈칸은
 * 줄이 스스로 켜고 끈다(버튼·체크박스), Enter 는 어디서든 `onEnter`. 검색칸 안의 빈칸은 글자이고 Tab 으로 다니는 길은 그대로다.
 *
 * 검색칸과 줄을 함께 감싼 요소에 펼친다. 줄은 `aria-pressed` 버튼이나 체크박스이고 잠긴 줄은 건너뛴다. `row` 는 초점이 있는 줄이 (잠기지
 * 않은 것 가운데) 몇째인지 — 검색칸이면 undefined. 버튼과 react-aria 가 Enter 를 먼저 쓰지 않게 내려가는 길에서 받는다
 */
export function pickerKeys(onEnter: (row: number | undefined) => void) {
  return {
    onKeyDownCapture(e: KeyboardEvent<HTMLElement>) {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const search = e.currentTarget.querySelector<HTMLElement>(SEARCH);
      const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(ROW)];
      const at = rows.indexOf(e.target as HTMLElement);
      if (at === -1 && e.target !== search) return;
      if (e.key === "Enter") onEnter(at === -1 ? undefined : at);
      else if (e.key === "ArrowDown") rows[at + 1]?.focus();
      else if (e.key === "ArrowUp" && at !== -1) (at === 0 ? search : rows[at - 1])?.focus();
      else return;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}
