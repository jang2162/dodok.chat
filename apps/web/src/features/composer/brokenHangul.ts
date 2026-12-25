import { type Editor, Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { isLoneConsonant, isLoneVowel, recompose } from "./hangul";

/** 입력기가 넣은 글자 하나 — 그 글쇠의 keydown 이 뒤에 온다(WKWebView 의 두벌식) */
type Typed = { data: string; at: number; prevAt: number; late: boolean };
/** 풀렸을지 모르는 말. 끝에 이어 치는 동안(`open`) 함께 자란다 */
type Run = { from: number; to: number; open: boolean; vowel: Typed };
type Store = {
  runs: Run[];
  /** 아직 제 keydown 을 만나지 못한 글자들 — 온 순서대로 짝짓는다 */
  waiting: Typed[];
  last: Typed | undefined;
};

const NAME = "dodokBrokenHangul";
const storeOf = (editor: Editor) => (editor.storage as unknown as Record<string, Store | undefined>)[NAME];

/** 치던 말이 끝났다 — 알아 둔 말은 남기고 더 자라지 않게 한다 */
function close(store: Store) {
  store.waiting = [];
  store.last = undefined;
  for (const run of store.runs) run.open = false;
}

/**
 * 풀린 채 남은 말을 다시 모은다 — 보내기·저장 바로 앞에 부른다. 이어 치는 중에는 부르지 않는다(입력기가 제 자리를 글자 수로 세어, 앞의
 * 글이 줄면 치던 음절을 또 놓친다)
 */
export function mendBrokenHangul(editor: Editor): void {
  const store = storeOf(editor);
  if (!store || editor.isDestroyed) return;
  const late = store.runs.filter((r) => r.vowel.late).sort((a, b) => b.from - a.from);
  store.runs = [];
  const { tr } = editor.state;
  for (const { from, to } of late) {
    const text = editor.state.doc.textBetween(from, to, "\n", "\ufffc");
    const word = /^[ㄱ-ㅣ가-힣]+/.exec(text)?.[0] ?? "";
    const whole = recompose(word);
    if (whole !== word) tr.insertText(whole, from, from + word.length);
  }
  if (tr.docChanged) editor.view.dispatch(tr);
}

/**
 * 첫 음절이 풀린 채 들어온 한글(「ㅇㅏㄴ녕하세요」)을 알아보고 다시 모은다.
 *
 * WKWebView 의 두벌식은 조합 이벤트 없이 낱자를 넣고, 다음 글쇠마다 웹 프로세스에 커서 자리를 물어 앞 음절을 바꾼다. 웹 프로세스가 잠깐
 * 바빠 앞 글쇠의 글자가 아직 들어가지 않았으면 옛 자리를 듣고, 입력기는 앞 음절을 놓은 채 낱자를 새로 넣는다. 편집기가 없는 맨 입력 칸에서도
 * 그렇다. 글쇠 사이보다 오래 멈춘 때만이라 드물다.
 *
 * 낱자 모음이 낱자 닿소리 바로 뒤에 이어서 들어오고, 그 모음의 글쇠가 앞 글자가 들어가기 **전에** 눌렸으면 그 일이다. 제때 친 글쇠는 늘
 * 앞 글자가 들어간 뒤라, 사람이 일부러 쓴 낱자(ㅋㅋ, ㅇㅏ)는 건드리지 않는다. 고치는 것은 그 말이 끝난 뒤(빈칸·초점을 잃음·보내기)다
 */
export const BrokenHangul = Extension.create<object, Store>({
  name: NAME,
  addStorage: () => ({ runs: [], waiting: [], last: undefined }),

  onTransaction({ transaction: tr }) {
    if (!tr.docChanged) return;
    const store = this.storage;
    store.runs = store.runs
      .map((run) => ({
        ...run,
        from: tr.mapping.map(run.from, 1),
        to: tr.mapping.map(run.to, run.open ? 1 : -1),
      }))
      .filter((run) => run.from < run.to);
    const { last } = store;
    const { $from, empty, from } = tr.selection;
    if (!empty || !last || !isLoneVowel(last.data) || store.runs.some((r) => r.vowel === last)) return;
    const at = $from.parentOffset;
    const before = at < 2 ? "" : $from.parent.textBetween(at - 2, at, "\n", "\ufffc");
    if (isLoneConsonant(before.slice(0, 1)) && before.slice(1) === last.data)
      store.runs.push({ from: from - 2, to: from, open: true, vowel: last });
  },

  addProseMirrorPlugins() {
    const { editor, storage: store } = this;
    const mendSoon = () => setTimeout(() => mendBrokenHangul(editor), 0);
    return [
      new Plugin({
        key: new PluginKey(NAME),
        props: {
          // 모두 보기만 한다 — true 를 돌려주면 ProseMirror 가 그 이벤트를 다루지 않는다
          handleDOMEvents: {
            // input 이 아니다 — ProseMirror 의 트랜잭션이 input 의 처리보다 먼저 온다
            beforeinput: (_view, event) => {
              const { inputType, data } = event as InputEvent;
              if (inputType !== "insertText" && inputType !== "insertReplacementText") {
                close(store);
                return false;
              }
              const at = performance.now();
              store.last = { data: data ?? "", at, prevAt: store.last?.at ?? -Infinity, late: false };
              store.waiting.push(store.last);
              if (data === " " || data === "\u00a0") mendSoon();
              return false;
            },
            keydown: (_view, event) => {
              // 입력기가 쓰지 않은 키(화살표 등)는 치던 말을 끝낸다. Shift 는 쌍자음에 함께 눌린다
              if (event.keyCode !== 229) {
                if (event.key !== "Shift") close(store);
                return false;
              }
              const typed = store.waiting.shift();
              if (typed && event.timeStamp < typed.prevAt) typed.late = true;
              return false;
            },
            mousedown: () => {
              close(store);
              return false;
            },
            blur: () => {
              close(store);
              mendSoon();
              return false;
            },
          },
        },
      }),
    ];
  },
});
