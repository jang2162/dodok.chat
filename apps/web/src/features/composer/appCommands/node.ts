import { type Editor, mergeAttributes, Node } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import type { AppCommandName } from "./catalog";

export const APP_COMMAND_NODE = "appCommand";

/** 문서 맨 앞의 글이 `/` 로 시작하는가 — 그 글. 서식이 붙은 글(인라인 코드 등)은 명령이 아니다 */
export function headText(doc: PmNode): string | null {
  const first = doc.firstChild;
  const text = first?.type.name === "paragraph" ? first.firstChild : null;
  return text?.isText && text.marks.length === 0 && text.text?.startsWith("/") ? text.text : null;
}

type InputState = { typed: boolean };
const inputKey = new PluginKey<InputState>("dodokAppCommandInput");
const UNCHIP = "dodokUnchip";

/**
 * 맨 앞의 `/` 를 사람이 이 자리에서 쳤는가. 붙여 넣거나, 끌어 놓거나, 초안에서 되살리거나, 칩을 글자로 푼 `/이름` 은 거짓이다 — 거짓이면
 * dodok 명령이 되지 않는다(목록도 열리지 않는다)
 */
export const slashTyped = (state: EditorState): boolean => inputKey.getState(state)?.typed ?? false;

const NOT_TYPED = /^insertFrom(Paste|Drop|Yank)/;

/**
 * dodok 명령의 칩(dodok 명령 설계 3장). **앱의 명령은 글자가 아니라 이 노드일 때만 실행된다** — 에이전트가 쓴 글, 붙여 넣은 글, 경로가
 * 명령이 될 길이 없다. 그래서 HTML 에서 읽는 규칙(parseHTML)을 두지 않는다: 붙여 넣은 HTML 이 칩이 되면 안 된다.
 *
 * 문서 맨 앞에만 있다. 앞에 글을 쓰거나 목록 안으로 들어가면 글자로 풀린다
 */
export const AppCommandNode = Node.create<{ canConvert: (name: string) => boolean }>({
  name: APP_COMMAND_NODE,
  // 목록(suggestion)의 allow 가 같은 트랜잭션의 `slashTyped` 를 읽는다 — 플러그인 상태는 앞선 확장부터 계산된다
  priority: 900,
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,

  addOptions: () => ({ canConvert: () => false }),
  addAttributes: () => ({
    name: { default: "" },
    /** `/invite` 만 — 에이전트를 초대할 곳. 칩과 함께 사라져 다음 명령에 남지 않는다 */
    scope: { default: "session" },
  }),
  parseHTML: () => [],
  renderHTML: ({ node, HTMLAttributes }) => [
    "span",
    mergeAttributes(HTMLAttributes, {
      class: "rounded-ui-sm border border-ui-accent px-1 font-medium text-ui-accent-text",
    }),
    `/${String(node.attrs.name)}`,
  ],
  renderText: ({ node }) => `/${String(node.attrs.name)}`,

  addProseMirrorPlugins() {
    const { editor, options, type } = this;
    // 바로 다음 변경이 사람이 친 것인가
    let pending = false;
    const expect = () => {
      pending = true;
      return false;
    };
    return [
      new Plugin<InputState>({
        key: inputKey,
        state: {
          init: () => ({ typed: false }),
          apply(tr, prev, old) {
            if (!tr.docChanged) return prev;
            const byHand = pending;
            pending = false;
            const ui = tr.getMeta("uiEvent");
            if (headText(tr.doc) === null || tr.getMeta(UNCHIP) || ui === "paste" || ui === "drop")
              return { typed: false };
            // 문서를 통째로 바꿔도(초안 되살리기) 앞뒤가 모두 `/` 로 시작할 수 있다 — 그 글자가 살아남았을 때만 앞의 값을 잇는다
            const kept = headText(old.doc) !== null && !tr.mapping.mapResult(2, -1).deletedBefore;
            return kept ? prev : { typed: byHand };
          },
        },
        props: {
          // 모두 보기만 한다
          handleDOMEvents: {
            beforeinput: (_view, event) => {
              const { inputType } = event as InputEvent;
              pending = inputType.startsWith("insert") && !NOT_TYPED.test(inputType);
              return false;
            },
            keypress: expect,
            compositionstart: expect,
          },
          handleKeyDown: (view, event) =>
            event.key === "Backspace" && !view.composing && unchip(view.state, view.dispatch),
        },
        appendTransaction: (trs, old, state) => {
          if (!trs.some((tr) => tr.docChanged)) return null;
          return release(state) ?? (editor.view.composing ? null : convert(old, state));
        },
      }),
    ];

    /**
     * 이름을 끝까지 치고 바로 뒤에 빈칸을 쳤다 → 칩. 그 순간에만 바꾼다 — 나중에 바꾸면 에이전트에게 쓰던 글이, 명령 목록이 늦게 도착한
     * 뒤의 한 글자에서 dodok 명령이 된다
     */
    function convert(old: EditorState, state: EditorState): Transaction | null {
      if (!slashTyped(state)) return null;
      const name = /^\/([a-z]+)\s/.exec(headText(state.doc) ?? "")?.[1];
      if (name === undefined || !options.canConvert(name)) return null;
      const { empty, from } = state.selection;
      const afterSpace = empty && from === 3 + name.length;
      const already = new RegExp(`^/${name}\\s`).test(headText(old.doc) ?? "");
      if (!afterSpace || already) return null;
      return state.tr.replaceWith(1, 2 + name.length, type.create({ name }));
    }
  },
});

/** 맨 앞이 아닌 칩은 글자로 */
function release(state: EditorState): Transaction | null {
  const stray: { pos: number; name: string }[] = [];
  const headIsParagraph = state.doc.firstChild?.type.name === "paragraph";
  state.doc.descendants((node, pos) => {
    if (node.type.name === APP_COMMAND_NODE && !(pos === 1 && headIsParagraph))
      stray.push({ pos, name: String(node.attrs.name) });
  });
  if (stray.length === 0) return null;
  const { tr } = state;
  for (const { pos, name } of stray.reverse()) tr.replaceWith(pos, pos + 1, state.schema.text(`/${name}`));
  return tr;
}

/** 칩 바로 뒤(또는 칩 뒤의 빈칸 하나뿐일 때 그 뒤)의 Backspace — 글자로 푼다. 「/close 를 쓰세요」 같은 글을 보내는 길이다 */
function unchip(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const { empty, from } = state.selection;
  const first = state.doc.firstChild;
  const chip = first?.firstChild;
  if (!empty || !first || chip?.type.name !== APP_COMMAND_NODE) return false;
  const onlySpace = first.childCount === 2 && /^\s$/.test(first.child(1).text ?? "");
  if (from !== 2 && !(from === 3 && onlySpace)) return false;
  dispatch(
    state.tr.replaceWith(1, from, state.schema.text(`/${String(chip.attrs.name)}`)).setMeta(UNCHIP, true),
  );
  return true;
}

/** 칩이 맨 앞에 있으면 그 노드 */
export function headChip(doc: PmNode): { name: AppCommandName; scope: InviteScope } | null {
  const first = doc.firstChild;
  const chip = first?.type.name === "paragraph" ? first.firstChild : null;
  return chip?.type.name === APP_COMMAND_NODE
    ? { name: chip.attrs.name as AppCommandName, scope: chip.attrs.scope as InviteScope }
    : null;
}

export type InviteScope = "session" | "channel";

export function setInviteScope(editor: Editor, scope: InviteScope): void {
  if (headChip(editor.state.doc)) editor.view.dispatch(editor.state.tr.setNodeAttribute(1, "scope", scope));
}
