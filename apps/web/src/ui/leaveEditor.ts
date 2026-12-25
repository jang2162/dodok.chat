/** 편집기와 그 도구를 감싼 요소에 붙인다 — 이 안에서는 편집기를 떠난 것이 아니다 */
export const EDITOR_BOX = { "data-editor-box": "" } as const;

const EDITOR = '.tiptap[contenteditable="true"]';
const ACTION = 'a[href], button, summary, [role="button"], [role="tab"], [role="option"], [role^="menuitem"]';
const FIELD = 'input, textarea, select, [contenteditable="true"]';

/** `target` 이 `root` 안이거나, `root` 안 단추가 연 팝오버(포털이라 DOM 으로는 밖이다) 안인가 */
export function owns(root: Element, target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (root.contains(target)) return true;
  return Array.from(root.querySelectorAll("[aria-controls]")).some((trigger) =>
    document.getElementById(trigger.getAttribute("aria-controls") ?? "")?.contains(target),
  );
}

const editorAt = (node: Node | null | undefined) =>
  (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>(EDITOR) ?? undefined;

/** 편집기 밖의 `target` 으로 떠났으면 초점과 선택을 걷는다. 편집기는 제 커서를 기억해, 다시 초점을 받으면 그 자리로 돌아간다 */
function leaveFor(target: Element): void {
  const selection = document.getSelection();
  const selected = editorAt(selection?.anchorNode);
  const editor = selected ?? editorAt(document.activeElement);
  if (!editor || owns(editor.closest("[data-editor-box]") ?? editor, target)) return;
  if (editor.contains(document.activeElement)) editor.blur();
  if (selected) selection?.removeAllRanges();
}

/**
 * Safari(WebKit)는 초점이 링크나 단추로 옮겨 가도 선택이 편집기 안에 남아 있으면 친 글자를 그 편집기에 넣고 초점까지 되돌린다.
 * 마우스로 누른 링크와 단추에는 초점을 주지도 않는다. 그래서 작성기에서 쓰다 다른 것을 연 뒤 친 글이 채널로 나갔다.
 * 편집기를 떠나는 초점 이동과 누름을 앱에서 이 한 곳이 본다.
 * 누름은 capture 로 받는다 — 누른 단추가 편집기에 초점을 주는 일(「멘션」)은 그 뒤에 일어나 그대로 산다.
 */
export function watchEditorLeave(): () => void {
  let down: MouseEvent | undefined;
  const onDown = (e: MouseEvent) => (down = e);
  const onClick = (e: MouseEvent) => {
    // 누름을 막은 단추는 편집기에 초점을 두려는 것이다
    const keeps = down?.defaultPrevented === true && down.target === e.target;
    down = undefined;
    if (keeps || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !(e.target instanceof Element)) return;
    const action = e.target.closest(ACTION);
    if (action) leaveFor(action);
  };
  const onFocus = (e: FocusEvent) => {
    // 글 칸은 제 선택을 갖는다
    if (e.target instanceof Element && !e.target.matches(FIELD)) leaveFor(e.target);
  };
  window.addEventListener("mousedown", onDown, true);
  window.addEventListener("click", onClick, true);
  window.addEventListener("focusin", onFocus, true);
  return () => {
    window.removeEventListener("mousedown", onDown, true);
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("focusin", onFocus, true);
  };
}
