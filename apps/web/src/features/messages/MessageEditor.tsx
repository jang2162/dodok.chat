import { Button } from "@develma/ui";
import { MENTION_TOKEN_RE, type Message } from "@dodok/shared";
import { Extension, type JSONContent } from "@tiptap/core";
import Mention from "@tiptap/extension-mention";
import { EditorContent, useEditor } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import { useId, useRef } from "react";
import { formError } from "@/api/formErrors";
import { EDITOR_BOX } from "@/ui/leaveEditor";
import { mentionSuggestion } from "@/features/composer/MentionList";
import { BrokenHangul, mendBrokenHangul } from "@/features/composer/brokenHangul";
import { type PickMenu, PickSpace } from "@/features/composer/pickSpace";
import { SubmitKeys } from "@/features/composer/submitKeys";
import { useMentionCandidates } from "@/features/composer/useMentionCandidates";
import { useSessionInvites } from "@/features/conversations/invitedAgents";
import { useAuthors } from "./useAuthors";
import { useMessageMutations } from "./useMessageMutations";

type LabelOf = (kind: "a" | "u", id: string) => string | undefined;

/**
 * 저장된 본문 → 편집 문서. 줄마다 문단 하나, 멘션 토큰은 멘션 칩(이름을 모르면 토큰 글자 그대로 — 저장하면 그대로 돌아간다). 마크다운
 * 표시(`**`·`- ` 등)는 글자 그대로 둔다 — 편집기는 원문을 고치고, 고치지 않은 글은 글자 하나 바뀌지 않고 돌아간다
 */
export function bodyToDoc(bodyMd: string, labelOf: LabelOf): JSONContent {
  const paragraph = (line: string): JSONContent => {
    const content: JSONContent[] = [];
    let at = 0;
    for (const m of line.matchAll(MENTION_TOKEN_RE)) {
      const [token, kind, id] = m as unknown as [string, "a" | "u", string];
      const label = labelOf(kind, id);
      if (label === undefined) continue;
      if (m.index > at) content.push({ type: "text", text: line.slice(at, m.index) });
      content.push({ type: "mention", attrs: { id: `${kind}:${id}`, label } });
      at = m.index + token.length;
    }
    if (at < line.length) content.push({ type: "text", text: line.slice(at) });
    return content.length === 0 ? { type: "paragraph" } : { type: "paragraph", content };
  };
  return { type: "doc", content: bodyMd.split("\n").map(paragraph) };
}

/** 편집 문서 → 본문. 문단·줄바꿈은 `\n`, 후보에서 온 멘션은 토큰. 앞뒤 공백은 자른다(보내기와 같다) */
export function docToBody(doc: JSONContent): string {
  const inline = (n: JSONContent): string => {
    if (n.type === "mention") {
      const id = String(n.attrs?.id ?? "");
      return /^[au]:/.test(id) ? `<@${id}>` : `@${String(n.attrs?.label ?? id)}`;
    }
    if (n.type === "hardBreak") return "\n";
    return n.text ?? (n.content ?? []).map(inline).join("");
  };
  return (doc.content ?? [])
    .map((p) => (p.content ?? []).map(inline).join(""))
    .join("\n")
    .trim();
}

const EDITOR_CLASS = [
  "max-h-[40vh] min-h-6 overflow-y-auto px-2 py-1.5 text-[15px] leading-normal [@media(pointer:coarse)]:text-base break-words whitespace-pre-wrap outline-none",
].join(" ");

/**
 * 내 글을 그 자리에서 고친다(메시지 수정·삭제 스펙 5.6) — 작성기와 같은 @ 후보, Enter 저장·Shift+Enter 줄바꿈·Esc 취소. 굵게·목록 같은
 * 서식 단축은 끈다(본문은 마크다운 원문으로 고친다). 바뀌지 않았으면 요청 없이 닫는다. VALIDATION·CONFLICT 는 칸 아래에, 그 밖의 거절은
 * 전역 토스트(`useMessageMutations`)
 */
export function MessageEditor({ message, onDone }: { message: Message; onDone: () => void }) {
  const { mention } = useAuthors();
  const invited = useSessionInvites(message.channelId, message.conversationId).invited;
  const candidates = useMentionCandidates(message.channelId, invited);
  const { edit } = useMessageMutations(message);
  const hintId = useId();
  const live = useRef({ candidates, save: () => {}, cancel: () => {} });
  live.current.candidates = candidates;
  const menu = useRef<PickMenu>({ open: false }).current;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        blockquote: false,
        bold: false,
        bulletList: false,
        code: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        italic: false,
        link: false,
        listItem: false,
        listKeymap: false,
        orderedList: false,
        strike: false,
        underline: false,
      }),
      Mention.configure({
        HTMLAttributes: { class: "rounded-ui-sm bg-ui-accent-soft px-0.5 font-medium text-ui-accent-text" },
        renderText: ({ node }) => `@${String(node.attrs.label ?? "")}`,
        suggestion: mentionSuggestion(() => live.current.candidates, menu),
      }),
      PickSpace.configure({ menus: () => [menu] }),
      BrokenHangul,
      SubmitKeys.configure({ onSubmit: () => live.current.save(), menuOpen: () => menu.open }),
      // 작성기 키보다 먼저 — 목록 확장이 없어 줄바꿈은 늘 줄 나눔, Esc 는 @ 후보가 닫혀 있을 때만 취소
      Extension.create({
        name: "dodokEditKeys",
        priority: 1001,
        addKeyboardShortcuts: () => ({
          "Shift-Enter": ({ editor: ed }) => ed.commands.setHardBreak(),
          Escape: () => {
            if (menu.open) return false;
            live.current.cancel();
            return true;
          },
        }),
      }),
    ],
    content: bodyToDoc(message.bodyMd, mention),
    autofocus: "end",
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": "메시지 수정",
        "aria-describedby": hintId,
        "aria-autocomplete": "list",
        class: EDITOR_CLASS,
      },
    },
  });

  live.current.cancel = () => {
    if (!edit.isPending) onDone();
  };
  live.current.save = () => {
    if (!editor || edit.isPending) return;
    mendBrokenHangul(editor);
    const bodyMd = docToBody(editor.getJSON());
    if (bodyMd === message.bodyMd) {
      onDone();
      return;
    }
    edit.mutate(bodyMd, { onSuccess: onDone });
  };
  const error = edit.isError ? formError(edit.error) : undefined;

  return (
    <div {...EDITOR_BOX} data-slot="message-editor" className="my-1 flex flex-col gap-1">
      <div className="rounded-ui border border-ui-control bg-ui-bg focus-within:ring-2 focus-within:ring-ui-focus">
        <EditorContent editor={editor} />
      </div>
      {error !== undefined && (
        <p role="alert" className="text-xs text-ui-danger-text">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <p id={hintId} className="mr-auto text-xs text-ui-muted">
          Enter 저장 · Shift+Enter 줄바꿈 · Esc 취소
        </p>
        {/* 좁은 화면에서 안내가 줄을 차지해도 두 단추는 한 줄에 붙어 다닌다 */}
        <div className="ml-auto flex gap-2">
          <Button
            size="sm"
            color="neutral"
            buttonStyle="plain"
            onClick={() => live.current.cancel()}
            disabled={edit.isPending}
          >
            취소
          </Button>
          <Button size="sm" onClick={() => live.current.save()} disabled={edit.isPending}>
            저장
          </Button>
        </div>
      </div>
    </div>
  );
}
