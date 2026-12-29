import type { SuggestionFloatingUiOptions } from "@tiptap/suggestion";

/** 편집기(role=textbox)가 팝업을 가리키게 한다 — 텍스트 상자에는 aria-expanded 를 달 수 없어(ARIA 1.2) 목록·지금 줄만 가리킨다 */
export function pointTo(editorDom: HTMLElement, listboxId: string | undefined, activeId: string | undefined) {
  if (listboxId === undefined) editorDom.removeAttribute("aria-controls");
  else editorDom.setAttribute("aria-controls", listboxId);
  if (activeId === undefined) editorDom.removeAttribute("aria-activedescendant");
  else editorDom.setAttribute("aria-activedescendant", activeId);
}

/**
 * 명령 팝업의 가로 자리 — 커서에 맞추되 작성기 상자를 넘지 않는다. 폰에서는 목록이 화면만큼 넓어 커서 자리에 서면 오른쪽으로 넘친다.
 * suggestion 이 자리를 주는 라이브러리(Floating UI)를 직접 의존하지 않으려고 미들웨어 꼴만 맞춘다
 */
export const withinComposer: SuggestionFloatingUiOptions = {
  middleware: [
    {
      name: "withinComposer",
      fn: ({ rects, elements }) => {
        const anchor = elements.reference as { contextElement?: Element };
        const box = anchor.contextElement?.closest("[data-editor-box]")?.getBoundingClientRect();
        if (!box) return {};
        // 스레드 패널의 작성기는 목록보다 좁다 — 오른쪽 끝을 맞추고 왼쪽으로 나간다
        // 커서의 자리에서 다시 센다. 앞의 flip 이 좁은 자리에서 목록을 커서 왼쪽으로 뒤집어 두었을 수 있다
        return { x: Math.max(8, Math.min(rects.reference.x, box.right - rects.floating.width)) };
      },
    },
  ],
};

/** 팝업을 감싼 요소 — 패널의 너비 조정 선보다 위에 있게. 안쪽 상자의 z-index 는 감싼 요소에 갇힌다 */
export const raise = (element: HTMLElement) => (element.style.zIndex = "50");

/** 두 명령 팝업(`/` 목록·초대할 대상)의 겉과 스크롤 상자. 높이는 화면 키보드가 올라온 폰에서도 작성기 위에 든다 */
export const POPUP_CLASS =
  "flex w-[30rem] max-w-[calc(100vw-2rem)] flex-col rounded-ui border bg-ui-popover text-ui-fg shadow-md";
export const POPUP_SCROLL_CLASS = "max-h-[min(27rem,50dvh)] overflow-y-auto p-1";
export const POPUP_ROW_CLASS =
  "flex min-w-0 cursor-pointer items-center gap-2 rounded-ui-sm px-2 py-1.5 text-sm max-md:min-h-11";
export const POPUP_GROUP_CLASS = "px-2 pt-2 pb-1 text-xs font-medium text-ui-muted";
