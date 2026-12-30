import { Button } from "@develma/ui";
import { type Editor, Extension, type JSONContent } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import { ReactRenderer } from "@tiptap/react";
import Suggestion, { type SuggestionProps } from "@tiptap/suggestion";
import { type Ref, useEffect, useId, useImperativeHandle, useState } from "react";
import { cn } from "@/lib/utils";
import { IdentityAvatar } from "@/ui/identity-avatar";
import { CheckMark } from "../MentionCandidateRow";
import { byIme, mendSoon, type PickMenu } from "../pickSpace";
import {
  pointTo,
  POPUP_CLASS,
  POPUP_GROUP_CLASS,
  POPUP_ROW_CLASS,
  POPUP_SCROLL_CLASS,
  raise,
  withinComposer,
} from "../popup";
import { headChip, type InviteScope, setInviteScope } from "./node";
import { type InviteTarget, isTypedTarget, matchTargets } from "./place";

const SCOPES: { scope: InviteScope; label: string }[] = [
  { scope: "session", label: "이 세션에만" },
  { scope: "channel", label: "채널에" },
];

export type InviteSource = {
  targets: (scope: InviteScope) => InviteTarget[];
  /**
   * 채널을 고를 수 있는 자리인가 — DM 에는 채널에 넣는 일이 없어 고르는 자리도 없다. `off` 는 고를 수 없는 까닭
   */
  channel: () => { shown: boolean; off: string | undefined; isPrivate?: boolean };
};

type Handle = { onKeyDown(event: KeyboardEvent): boolean; onSpace(): boolean };
type InvitePickerProps = {
  query: string;
  targets: InviteTarget[];
  scope: InviteScope;
  channel: { shown: boolean; off: string | undefined; isPrivate?: boolean };
  onScope: (scope: InviteScope) => void;
  onPick: (picked: InviteTarget[]) => void;
  /** 편집기가 가리킬 지금 줄 */
  onActive?: (optionId: string | undefined) => void;
  /** 이 목록이 Enter 를 쓰는가 — 아니면 Enter 는 보내기다 */
  onHolds?: (holds: boolean) => void;
  ref?: Ref<Handle>;
};

/**
 * `/invite` 의 대상 고르기(dodok 명령 설계 5.4) — 맨 위에 에이전트를 초대할 곳, 아래에 사람과 에이전트. 손놀림은 멘션 목록과 같다: ↑↓ 이동,
 * 빈칸·클릭은 체크, Enter·Tab 은 체크한 것(없으면 강조한 하나)을 넣는다. 핸들을 손으로 끝까지 친 것도 실행되므로, 체크한 것이 없으면 그
 * 뒤의 빈칸은 글자다.
 *
 * 곳을 고르는 자리는 아무 글도 치지 않았을 때 첫 대상에서 ↑ 로 올라가야 닿고, 거기서만 ←→·Enter·빈칸이 값을 바꾼다(체크한 것이 있으면
 * Enter 는 넣기다). 이름을 치면 늘 첫 대상으로 돌아온다 — 찾는 중에 넓은 쪽으로 바뀌지 않게
 */
export function InvitePicker({
  query,
  targets,
  scope,
  channel,
  onScope,
  onPick,
  onActive,
  onHolds,
  ref,
}: InvitePickerProps) {
  const id = useId();
  const shown = matchTargets(targets, query);
  const [at, setAt] = useState<{ query: string; index: number }>({ query, index: 0 });
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  // -1 은 곳을 고르는 자리. 곳을 바꾸면 대상이 달라지므로 넘친 자리는 끝으로
  const index = at.query === query ? Math.min(at.index, shown.length - 1) : Math.min(0, shown.length - 1);
  const onScopeRow = channel.shown && (at.query === query ? at.index : 0) === -1;
  const now = onScopeRow ? undefined : shown[index];
  const go = (next: number) => setAt({ query, index: next });
  const move = (delta: number) => {
    if (onScopeRow) {
      if (delta === 1) go(0);
      return;
    }
    // 찾는 중에는 곳을 고르는 자리로 올라가지 않는다 — 이어서 누른 Enter 가 넓은 쪽으로 바꾸지 않게
    if (delta === -1 && index <= 0 && channel.shown && query === "") return go(-1);
    if (shown.length > 0) go((index + delta + shown.length) % shown.length);
  };
  const toggle = (t: InviteTarget) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (!next.delete(t.key)) next.add(t.key);
      return next;
    });
  const choose = (next: InviteScope) => {
    if (next !== "channel" || channel.off === undefined) onScope(next);
  };
  const flip = () => choose(scope === "session" ? "channel" : "session");
  // 곳을 바꿔 대상에서 빠진 것(이미 이 세션에 있는 에이전트)은 넣지 않는다
  const picked = targets.filter((t) => checked.has(t.key));

  const activeId = onScopeRow ? `${id}-${scope}` : now && `${id}-${now.key}`;
  useEffect(() => {
    onActive?.(activeId);
    return () => onActive?.(undefined);
  }, [activeId, onActive]);
  const holds = activeId !== undefined || picked.length > 0;
  useEffect(() => {
    onHolds?.(holds);
  }, [holds, onHolds]);
  useEffect(() => {
    if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  const onSpace = () => {
    if (onScopeRow) flip();
    else if (picked.length === 0 && (!now || isTypedTarget(targets, query))) return false;
    else if (now) toggle(now);
    return true;
  };
  useImperativeHandle(ref, () => ({
    onSpace,
    onKeyDown(event) {
      const { key } = event;
      if (key === " ") return !byIme(event) && onSpace();
      if (key === "Tab" && event.shiftKey) return holds;
      const enters = key === "Enter" || key === "Tab";
      if (
        onScopeRow &&
        ((key === "Enter" && picked.length === 0) || key === "ArrowLeft" || key === "ArrowRight")
      ) {
        if (key === "ArrowLeft") choose("session");
        else if (key === "ArrowRight") choose("channel");
        else flip();
        return true;
      }
      if (key === "ArrowUp") move(-1);
      else if (key === "ArrowDown") move(1);
      else if (key === "Tab" && onScopeRow) move(1);
      else if (enters && picked.length > 0) onPick(picked);
      else if (enters && now) onPick([now]);
      else return false;
      return true;
    },
  }));

  const row = (t: InviteTarget) => (
    <div
      key={t.key}
      id={`${id}-${t.key}`}
      role="option"
      aria-label={`${t.name} @${t.handle}`}
      aria-selected={t === now}
      aria-checked={checked.has(t.key)}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => toggle(t)}
      className={cn(POPUP_ROW_CLASS, t === now && "bg-ui-hover text-ui-fg")}
    >
      <CheckMark checked={checked.has(t.key)} />
      <IdentityAvatar
        aria-hidden
        kind={t.kind === "agent" ? "agent" : "person"}
        id={t.id}
        name={t.name}
        handle={t.handle}
        avatarUrl={t.avatarUrl ?? null}
        size={24}
        className="shrink-0"
      />
      <span className="min-w-0 shrink-[4] truncate font-medium">{t.name}</span>
      <span className="min-w-12 flex-1 truncate text-ui-muted">@{t.handle}</span>
      {t.connection && (
        <span className="max-w-[30%] shrink-0 truncate text-xs text-ui-muted">{t.connection}</span>
      )}
    </div>
  );
  const group = (key: string, title: string, rows: InviteTarget[]) =>
    rows.length > 0 && (
      <div role="group" aria-labelledby={`${id}-${key}`}>
        <div id={`${id}-${key}`} className={POPUP_GROUP_CLASS}>
          {title}
        </div>
        {rows.map(row)}
      </div>
    );

  return (
    <div className={POPUP_CLASS}>
      <div
        id={id}
        role="listbox"
        aria-label="초대할 대상"
        aria-multiselectable
        className="flex min-h-0 flex-col"
      >
        {channel.shown && (
          <div
            role="group"
            aria-labelledby={`${id}-where`}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2 text-sm"
          >
            <span id={`${id}-where`} className="min-w-0 flex-1 text-ui-muted">
              에이전트를 초대할 곳
            </span>
            <span
              className={cn(
                "flex shrink-0 rounded-ui border border-ui-control p-0.5",
                onScopeRow && "border-ui-focus ring-2 ring-ui-focus/40",
              )}
            >
              {SCOPES.map(({ scope: s, label }) => {
                const off = s === "channel" && channel.off !== undefined;
                return (
                  <span
                    key={s}
                    id={`${id}-${s}`}
                    role="option"
                    aria-selected={onScopeRow && s === scope}
                    aria-checked={s === scope}
                    {...(off ? { "aria-disabled": true } : {})}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => choose(s)}
                    className={cn(
                      "flex cursor-pointer items-center rounded-ui-sm px-2.5 py-1 max-md:min-h-10",
                      s === scope ? "bg-ui-accent-soft font-medium text-ui-accent-text" : "text-ui-muted",
                      off && "cursor-default opacity-60",
                    )}
                  >
                    {label}
                  </span>
                );
              })}
            </span>
            {channel.off !== undefined && (
              <span className="basis-full text-xs text-ui-muted">
                채널에 초대할 수 없습니다. {channel.off}
              </span>
            )}
          </div>
        )}
        <div className={POPUP_SCROLL_CLASS}>
          {group(
            "people",
            "사람 · 채널에 초대",
            shown.filter((t) => t.kind === "user"),
          )}
          {group(
            "agents",
            scope === "channel" ? "에이전트 · 채널에 초대" : "에이전트 · 이 세션에만 초대",
            shown.filter((t) => t.kind === "agent"),
          )}
          {shown.length === 0 && (
            <div className="px-2 py-1.5 text-sm text-ui-muted">
              {query === "" ? "초대할 대상이 없습니다" : "검색 결과가 없습니다"}
            </div>
          )}
        </div>
      </div>
      {channel.isPrivate && (
        <p className="border-t px-3 py-2 text-xs text-ui-muted">
          비공개 채널입니다. 채널에 초대한 대상은 지난 대화도 모두 볼 수 있습니다.
        </p>
      )}
      {picked.length > 0 && (
        <div className="border-t p-1">
          <Button
            size="sm"
            className="w-full"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(picked)}
          >
            {`${picked.length}명 선택`}
          </Button>
        </div>
      )}
    </div>
  );
}

/** 고른 대상을 멘션 노드로 — 노드마다 뒤에 빈칸 하나 */
export const targetContent = (picked: readonly Pick<InviteTarget, "key" | "handle">[]): JSONContent[] =>
  picked.flatMap((t): JSONContent[] => [
    { type: "mention", attrs: { id: t.key, label: t.handle } },
    { type: "text", text: " " },
  ]);

/**
 * `/invite` 칩 뒤에서 대상 목록을 연다. `@` 를 치지 않아도 열린다. 하나라도 고른 뒤에는 글자를 쳐야 다시 열린다 — 바로 다시 열리면 Enter
 * 가 실행이 아니라 또 고르기가 된다
 */
export const InviteSuggestion = Extension.create<{
  source: InviteSource;
  /** Enter 를 이 목록이 쓰는가. 함수로 준다 — `configure` 는 객체 옵션을 깊은 복사해 밖의 값과 끊어진다 */
  onHolds: (holds: boolean) => void;
  /** 빈칸을 받을 함수 — 닫히면 undefined */
  onSpaceKey: (space: PickMenu["space"]) => void;
  onOpenChange: (open: boolean) => void;
}>({
  name: "dodokInviteSuggestion",
  addOptions: () => ({
    source: { targets: () => [], channel: () => ({ shown: false, off: undefined }) },
    onHolds: () => {},
    onSpaceKey: () => {},
    onOpenChange: () => {},
  }),
  addProseMirrorPlugins() {
    const { source, onHolds, onSpaceKey, onOpenChange } = this.options;
    const scopeOf = (editor: Editor): InviteScope => headChip(editor.state.doc)?.scope ?? "session";
    return [
      Suggestion<InviteTarget, InviteTarget[]>({
        editor: this.editor,
        pluginKey: new PluginKey("dodokInvite"),
        placement: "top-start",
        floatingUi: withinComposer,
        findSuggestionMatch: ({ $position }) => {
          const { parent } = $position;
          if ($position.depth !== 1 || $position.index(0) !== 0) return null;
          if (headChip($position.doc)?.name !== "invite" || !$position.nodeBefore?.isText) return null;
          const m = /(?:^|\s)(@?(\S*))$/.exec($position.nodeBefore.text ?? "");
          const [text, query] = [m?.[1], m?.[2]];
          if (text === undefined || query === undefined) return null;
          let mentioned = false;
          parent.forEach((n) => (mentioned ||= n.type.name === "mention"));
          if (text === "" && mentioned) return null;
          return { range: { from: $position.pos - text.length, to: $position.pos }, query, text };
        },
        // 초점 없이 되살린 초안에서는 열지 않는다
        allow: ({ editor }) => editor.isFocused,
        items: () => [],
        command: ({ editor, range, props }) =>
          editor.chain().focus().insertContentAt(range, targetContent(props)).run(),
        render: () => {
          let renderer: ReactRenderer<Handle, InvitePickerProps> | undefined;
          let unmount: (() => void) | undefined;
          let dom: HTMLElement | undefined;
          let latest: SuggestionProps<InviteTarget, InviteTarget[]> | undefined;
          const props = (p: SuggestionProps<InviteTarget, InviteTarget[]>): InvitePickerProps => {
            const scope = scopeOf(p.editor);
            return {
              query: p.query,
              targets: source.targets(scope),
              scope,
              channel: source.channel(),
              onScope: (next) => {
                setInviteScope(p.editor, next);
                // 글이 그대로라 suggestion 은 다시 그리지 않는다
                if (latest) renderer?.updateProps(props(latest));
              },
              onPick: (picked) => latest?.command(picked),
              onActive: (activeId) => {
                const listbox = renderer?.element.querySelector('[role="listbox"]');
                if (dom) pointTo(dom, listbox?.id, activeId);
              },
              onHolds,
            };
          };
          return {
            onStart: (p) => {
              latest = p;
              dom = p.editor.view.dom;
              const first = props(p);
              onHolds(matchTargets(first.targets, p.query).length > 0);
              onOpenChange(true);
              renderer = new ReactRenderer(InvitePicker, { editor: p.editor, props: first });
              onSpaceKey(() => renderer?.ref?.onSpace() ?? false);
              raise(renderer.element);
              unmount = p.mount(renderer.element);
            },
            onUpdate: (p) => {
              latest = p;
              renderer?.updateProps(props(p));
            },
            onKeyDown: ({ event }) => {
              const used = renderer?.ref?.onKeyDown(event) ?? false;
              if (used && event.key === " " && latest) mendSoon(latest.editor);
              return used;
            },
            onExit: () => {
              if (dom) pointTo(dom, undefined, undefined);
              unmount?.();
              renderer?.destroy();
              onHolds(false);
              onSpaceKey(undefined);
              onOpenChange(false);
              renderer = undefined;
              unmount = undefined;
              dom = undefined;
              latest = undefined;
            },
          };
        },
      }),
    ];
  },
});
