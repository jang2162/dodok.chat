import { type Editor, Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { mendBrokenHangul } from "./brokenHangul";

/** 여럿 고르는 목록(`@` 목록, `/invite` 의 대상)과 작성기가 함께 보는 상태 */
export type PickMenu = {
  /** 목록이 Enter 를 쓰는 동안 참 — 작성기의 Enter 전송이 양보한다 */
  open: boolean;
  /** 빈칸을 목록이 썼으면 참. 거짓이면 빈칸은 글자다(손으로 끝까지 친 이름) */
  space?: (() => boolean) | undefined;
};

/** 입력기가 쥔 키 — 막아도 글자는 들어온다 */
export const byIme = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

const isSpace = (text: string) => text === " " || text === "\u00a0";

/**
 * 키를 거치지 않고 글자로 들어온 빈칸을 여럿 고르는 목록에 넘긴다. 조합이 아닐 때의 빈칸은 목록이 keydown 에서 받는다.
 *
 * 한글을 조합하는 중의 빈칸은 keydown 이 229 이고, 조합이 끝난 뒤 글자로 온다. 화면 키보드에는 keydown 이 없기도 하다. 어느 쪽이든
 * ProseMirror 가 바뀐 DOM 을 읽어 `handleTextInput` 을 부르므로 여기 한곳에서 받는다. 붙여넣기와 프로그램이 넣은 글은 이 길로 오지 않는다
 */
export const PickSpace = Extension.create<{ menus: () => readonly PickMenu[] }>({
  name: "dodokPickSpace",
  // 목록의 키 처리보다 먼저
  priority: 1000,
  addOptions: () => ({ menus: () => [] }),
  addProseMirrorPlugins() {
    const { editor, options } = this;
    const menu = () => options.menus().find((m) => m.open);
    let taken = -Infinity;
    const take = (m: PickMenu | undefined) => {
      if (!m?.space?.()) return false;
      taken = performance.now();
      mendSoon(editor);
      return true;
    };
    return [
      new Plugin({
        key: new PluginKey("dodokPickSpace"),
        props: {
          handleTextInput: (view, from, to, text) => {
            const open = menu();
            if (!open) return false;
            if (isSpace(text)) return take(open);
            // 입력기가 마지막 음절과 빈칸을 한 번에 넣었다 — 음절을 먼저 넣고, 목록이 그 검색어로 바뀐 뒤에 묻는다
            const word = text.slice(0, -1);
            if (!isSpace(text.slice(-1)) || /\s/.test(word)) return false;
            view.dispatch(view.state.tr.insertText(word, from, to));
            setTimeout(() => {
              if (!editor.isDestroyed && !take(menu())) view.dispatch(view.state.tr.insertText(" "));
            }, 0);
            return true;
          },
          // WKWebView 는 글자를 넣은 뒤에 그 글쇠의 keydown 을 보낸다 — 같은 빈칸을 두 번 세지 않는다
          handleKeyDown: (_view, event) => event.key === " " && event.timeStamp < taken,
          handleDOMEvents: {
            // 조합 중의 Tab 은 ProseMirror 가 목록에 넘기지 않는다 — 초점이 새어 체크를 잃지 않게 막고 조합만 끝낸다
            keydown: (_view, event) => {
              if (event.key !== "Tab" || !byIme(event) || !menu()?.space) return false;
              event.preventDefault();
              return true;
            },
          },
        },
      }),
    ];
  },
});

/** 빈칸을 목록이 쓰면 글자로 들어오지 않는다 — 말이 끝난 것은 같으므로 풀린 한글을 여기서 모은다 */
export const mendSoon = (editor: Editor) => setTimeout(() => mendBrokenHangul(editor), 0);
