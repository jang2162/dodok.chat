import { AGENT_COMMANDS_MAX, type AgentCommand, COMMANDS_UNSUPPORTED_MESSAGE } from "@dodok/shared";
import { type Editor, Extension, type JSONContent, type Range } from "@tiptap/core";
import { type EditorState, PluginKey } from "@tiptap/pm/state";
import { ReactRenderer } from "@tiptap/react";
import Suggestion, { type SuggestionOptions, type SuggestionProps } from "@tiptap/suggestion";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useImperativeHandle, useState } from "react";
import { cn } from "@/lib/utils";
import { IdentityAvatar } from "@/ui/identity-avatar";
import { type AppCommandName, type AppCommandRow, matchAppCommands } from "./appCommands/catalog";
import { APP_COMMAND_NODE, headText, slashTyped } from "./appCommands/node";
import { commandTrigger, matchCommands } from "./commands";
import {
  pointTo,
  POPUP_CLASS,
  POPUP_GROUP_CLASS,
  POPUP_ROW_CLASS,
  POPUP_SCROLL_CLASS,
  raise,
  withinComposer,
} from "./popup";

/** 목록에 보이는 에이전트 */
export type CommandAgent = { id: string; handle: string; name: string; avatarUrl?: string | undefined };

/** 목록의 한 줄. `group` 은 갈래의 이름 — 갈래가 하나뿐인 에이전트 목록(멘션 칩 뒤)에는 없다 */
export type CommandItem =
  /** 에이전트의 명령. `agent` 가 있으면 고를 때 그 에이전트의 멘션까지 넣는다(채널의 맨 앞 `/`) */
  | { kind: "command"; command: AgentCommand; agent?: CommandAgent; group?: string }
  /** 그 에이전트가 명령을 받지 못한다는 한 줄(옛 러너·플러그인·끊김) */
  | { kind: "unsupported" }
  /** dodok 명령. `exact` 는 이름을 끝까지 쳤고 인수 없이 실행된다는 뜻 */
  | { kind: "app"; command: AppCommandRow; exact: boolean; group: string }
  /** 채널의 에이전트 한 줄 — 고르면 `@에이전트 /` 를 넣고 그 목록이 이어서 열린다 */
  | { kind: "agent"; agent: CommandAgent; group: string }
  | { kind: "more"; count: number; group: string };

/** 고른 것 */
export type CommandPick =
  | { kind: "command"; name: string; agent?: CommandAgent }
  | { kind: "app"; name: AppCommandName; run: boolean }
  | { kind: "agent"; agent: CommandAgent }
  | { kind: "more" };

export type CommandListHandle = { onKeyDown(event: KeyboardEvent): boolean };
type CommandListProps = {
  items: CommandItem[];
  /**
   * 처음부터 첫 줄을 강조하지 않는다 — Enter 는 보내기로 남고, 화살표로 들어와야 고른다. 에이전트 DM 에서 그 에이전트의 목록을 모를 때다:
   * 친 이름이 그 에이전트의 스킬일 수 있어 dodok 명령이 Enter 를 가로채면 안 된다
   */
  unarmed?: boolean;
  select: (picked: CommandPick) => void;
  onActive?: (optionId: string | undefined) => void;
  ref?: Ref<CommandListHandle>;
};

type Option = Exclude<CommandItem, { kind: "unsupported" }>;
const offOf = (o: Option) => (o.kind === "app" ? o.command.off : undefined);
const keyOf = (o: Option): string => {
  if (o.kind === "more") return "more";
  if (o.kind === "agent") return `agent:${o.agent.id}`;
  return `${o.kind}:${o.kind === "command" ? (o.agent?.id ?? "") : ""}:${o.command.name}`;
};

/**
 * `/` 명령 후보 팝업(에이전트 명령 스펙 5.5, dodok 명령 설계 5.3) — 갈래마다 이름을 두고, 줄은 이름·인자 힌트·설명. ↑↓ 이동, Enter·Tab 선택
 * (Esc 는 suggestion 플러그인이 닫는다). 쓸 수 없는 dodok 명령은 까닭과 함께 흐리게 두고 화살표가 지나친다. 명령을 못 받는 에이전트면
 * 그 자리에 업데이트 안내 한 줄(고를 수 없다)
 */
export function CommandList({ items, unarmed = false, select, onActive, ref }: CommandListProps) {
  const listboxId = useId();
  const options = items.filter((i): i is Option => i.kind !== "unsupported");
  const usable = options.filter((o) => offOf(o) === undefined);
  const start = unarmed ? -1 : 0;
  const [active, setActive] = useState({ items, index: start });
  const index = active.items === items ? active.index : start;
  const now = usable[index];
  const move = (delta: number) => {
    const from = index === -1 && delta === -1 ? 0 : index;
    setActive({ items, index: (from + delta + usable.length) % usable.length });
  };
  const pick = (o: Option | undefined, enter = false) => {
    if (!o || offOf(o) !== undefined) return;
    if (o.kind === "app") select({ kind: "app", name: o.command.name, run: enter && o.exact });
    else if (o.kind === "command")
      select({ kind: "command", name: o.command.name, ...(o.agent ? { agent: o.agent } : {}) });
    else if (o.kind === "agent") select({ kind: "agent", agent: o.agent });
    else select({ kind: "more" });
  };
  const optionId = (o: Option) => `${listboxId}-${options.indexOf(o)}`;
  const activeId = now && optionId(now);
  useEffect(() => {
    onActive?.(activeId);
    return () => onActive?.(undefined);
  }, [activeId, onActive]);
  useEffect(() => {
    if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  useImperativeHandle(ref, () => ({
    onKeyDown(event) {
      if (usable.length === 0) return false;
      if (event.key === "ArrowUp") move(-1);
      else if (event.key === "ArrowDown") move(1);
      else if (now && (event.key === "Enter" || event.key === "Tab")) pick(now, event.key === "Enter");
      else return false;
      return true;
    },
  }));

  if (items.length === 0) return null;
  const unsupported = items.some((i) => i.kind === "unsupported") && (
    <div role="status" className="p-2 text-sm text-ui-muted">
      {COMMANDS_UNSUPPORTED_MESSAGE}
    </div>
  );
  if (options.length === 0)
    return <div className="max-w-80 rounded-ui border bg-ui-popover shadow-md">{unsupported}</div>;

  const row = (o: Option) => {
    const off = offOf(o);
    return (
      <div
        key={keyOf(o)}
        id={optionId(o)}
        role="option"
        aria-selected={o === now}
        {...(off === undefined ? {} : { "aria-disabled": true })}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => pick(o)}
        className={cn(
          POPUP_ROW_CLASS,
          o === now && "bg-ui-hover text-ui-fg",
          off !== undefined && "cursor-default text-ui-muted",
        )}
      >
        <RowFace item={o} off={off} />
      </div>
    );
  };
  const groups: { name: string | undefined; rows: Option[] }[] = [];
  for (const o of options) {
    const last = groups.at(-1);
    if (last && last.name === o.group) last.rows.push(o);
    else groups.push({ name: o.group, rows: [o] });
  }
  return (
    <div className={POPUP_CLASS}>
      {unsupported && <div className="border-b">{unsupported}</div>}
      <div
        id={listboxId}
        role="listbox"
        aria-label={groups.some((g) => g.name !== undefined) ? "명령" : "명령 후보"}
        className={POPUP_SCROLL_CLASS}
      >
        {groups.map(({ name, rows }, i) =>
          name === undefined ? (
            rows.map(row)
          ) : (
            <div key={name} role="group" aria-labelledby={`${listboxId}-g${i}`}>
              <div id={`${listboxId}-g${i}`} className={POPUP_GROUP_CLASS}>
                {name}
              </div>
              {rows.map(row)}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

function RowFace({ item, off }: { item: Option; off: string | undefined }): ReactNode {
  if (item.kind === "more") return <span className="text-ui-muted">{`더 보기 (${item.count})`}</span>;
  if (item.kind === "agent") {
    const { id, name, handle, avatarUrl } = item.agent;
    return (
      <>
        <IdentityAvatar
          aria-hidden
          kind="agent"
          id={id}
          name={name}
          handle={handle}
          avatarUrl={avatarUrl ?? null}
          size={24}
          className="shrink-0"
        />
        <span className="max-w-[50%] shrink-0 truncate font-medium">@{handle}</span>
        <span className="min-w-0 flex-1 truncate text-ui-muted">{name}의 명령</span>
        <ChevronRightIcon className="size-4 shrink-0 text-ui-muted" aria-hidden />
      </>
    );
  }
  const hint = item.kind === "app" ? item.command.hint : item.command.argumentHint;
  return (
    <>
      <span className="max-w-[70%] shrink-0 truncate font-medium">
        {item.kind === "command" && item.agent ? `@${item.agent.handle} ` : ""}/{item.command.name}
      </span>
      {hint && <span className="max-w-[30%] shrink-0 truncate text-xs text-ui-muted">{hint}</span>}
      <span className="min-w-0 flex-1 truncate text-ui-muted">{item.command.description}</span>
      {off !== undefined && <span className="shrink-0 text-xs max-md:max-w-[45%]">{off}</span>}
    </>
  );
}

/** 지금 그 에이전트의 목록 — 아직 못 받았으면 undefined(빈 목록), 못 받는 에이전트면 supported false */
export type AgentCommandsLookup = (
  agentId: string,
) => { supported: boolean; listFailed?: boolean | undefined; commands: AgentCommand[] } | undefined;

/** dodok 명령을 함께 보일 때 — 작성기가 준다 */
export type AppCommandSource = {
  rows: () => AppCommandRow[];
  /** 채널의 맨 앞 `/` 에 보일 에이전트들. 1:1 에이전트 DM 이면 그 에이전트 하나 */
  agents: () => CommandAgent[];
  /** 칩을 넣은 뒤 곧바로 실행한다 */
  run: () => void;
};

type CommandSuggestion = Omit<SuggestionOptions<CommandItem, CommandPick>, "editor">;

/** 에이전트 DM 의 빈 목록에서 접어 두는 수 — 다 보이면 dodok 갈래가 밀려나 보이지 않는다 */
const DIRECT_FOLD = 5;
/** 채널에서 글자를 쳤을 때 보이는 에이전트 명령의 수 */
const CHANNEL_MATCHES = 6;

/**
 * `/` 의 suggestion 설정. 문서가 명령 모양일 때만 연다 — 에이전트의 명령(`commandTrigger`)이거나, `app` 을 주었고 사람이 맨 앞에 `/` 를
 * 쳤을 때. 글 중간·경로의 `/` 에는 뜨지 않는다. 에이전트의 명령을 고르면 `/<이름> ` 을 글자로, dodok 명령은 칩으로 넣는다. 목록은 처음
 * `/` 를 칠 때 받기 시작한다(onTrigger) — 받으면 작성기가 `refresh()` 로 열린 목록을 다시 그린다
 */
export function commandSuggestion(opts: {
  lookup: AgentCommandsLookup;
  directAgentId: () => string | undefined;
  onTrigger: () => void;
  menu: { open: boolean };
  app?: AppCommandSource;
  /** 목록이 열리고 닫힐 때 */
  onOpenChange?: (open: boolean) => void;
}): { suggestion: CommandSuggestion; refresh: () => void } {
  // 문서는 부르는 쪽이 준다 — allow 는 플러그인 apply 안에서 불려 editor.state 가 아직 옛 문서다(새 state 를 받는다)
  const trigger = (doc: JSONContent) => {
    const directAgentId = opts.directAgentId();
    return commandTrigger(doc, directAgentId === undefined ? {} : { directAgentId });
  };
  /** 사람이 문서 맨 앞에 친 `/` 뒤의 글 */
  const appQuery = (state: EditorState): string | null => {
    if (!opts.app || !slashTyped(state)) return null;
    const { doc } = state;
    if (doc.childCount !== 1 || doc.firstChild?.childCount !== 1) return null;
    return /^\/([^\s/]*)$/.exec(headText(doc) ?? "")?.[1] ?? null;
  };
  let unfolded = false;

  /** 그 에이전트의 명령 목록을 다 아는가 — 모르면 친 이름이 그 에이전트의 스킬인지 가를 수 없다 */
  const knows = (agentId: string) => agentListKnown(opts.lookup(agentId));

  const appItems = (query: string): CommandItem[] =>
    matchAppCommands(opts.app?.rows() ?? [], query).map((command) => ({
      kind: "app",
      command,
      exact: command.bare && command.name === query.toLowerCase(),
      group: "dodok",
    }));

  const directItems = (agentId: string, query: string, app: CommandItem[]): CommandItem[] => {
    const entry = opts.lookup(agentId);
    if (!entry) return app;
    if (!entry.supported) return [{ kind: "unsupported" }, ...app];
    if (app.length === 0)
      return matchCommands(entry.commands, query).map((command) => ({ kind: "command", command }));
    const handle = opts.app?.agents().find((a) => a.id === agentId)?.handle ?? "";
    const group = `@${handle}에게 보내기`;
    const found = matchCommands(entry.commands, query, Number.POSITIVE_INFINITY);
    const shown = unfolded ? found : found.slice(0, DIRECT_FOLD);
    return [
      ...shown.map((command): CommandItem => ({ kind: "command", command, group })),
      ...(found.length > shown.length
        ? [{ kind: "more", count: found.length - shown.length, group } satisfies CommandItem]
        : []),
      ...app,
    ];
  };

  const channelItems = (query: string, app: CommandItem[]): CommandItem[] => {
    const group = "에이전트에게 보내기";
    const agents = opts.app?.agents() ?? [];
    if (query === "")
      return [...app, ...agents.map((agent): CommandItem => ({ kind: "agent", agent, group }))];
    const found = agents.flatMap((agent) =>
      matchCommands(opts.lookup(agent.id)?.commands ?? [], query).map((command): CommandItem => ({
        kind: "command",
        command,
        agent,
        group,
      })),
    );
    return [...app, ...found.slice(0, CHANNEL_MATCHES)];
  };

  const itemsFor = (editor: Editor): CommandItem[] => {
    const at = trigger(editor.getJSON());
    const query = appQuery(editor.state);
    if (!at && query === null) return [];
    opts.onTrigger();
    const app = query === null ? [] : appItems(query);
    // 한글로 찾는 중이면 에이전트 명령의 모양이 아니다(at 없음) — DM 이어도 dodok 갈래만 남는다
    if (at) return directItems(at.agentId, at.query, app);
    return opts.directAgentId() === undefined ? channelItems(query ?? "", app) : app;
  };
  /** 에이전트 DM 에서 친 글이 그 에이전트의 명령일 수 있는데 확인할 수 없다 — `CommandList` 의 `unarmed` */
  const unarmed = (editor: Editor, items: CommandItem[]) => {
    const at = trigger(editor.getJSON());
    return at !== null && !knows(at.agentId) && !items.some((i) => i.kind === "command");
  };

  // 열린 목록 — 목록이 늦게 도착하면 refresh 가 이것으로 다시 그린다
  let current:
    | { props: SuggestionProps<CommandItem, CommandPick>; redraw: (items: CommandItem[]) => void }
    | undefined;
  const refresh = () => {
    if (current) current.redraw(itemsFor(current.props.editor));
  };

  const suggestion: CommandSuggestion = {
    char: "/",
    pluginKey: new PluginKey("agentCommand"),
    placement: "top-start",
    floatingUi: withinComposer,
    allow: ({ state }) =>
      trigger(state.doc.toJSON() as JSONContent) !== null ||
      (opts.app !== undefined && appQuery(state) !== null),
    items: ({ editor }) => itemsFor(editor),
    command: ({ editor, range, props }: { editor: Editor; range: Range; props: CommandPick }) => {
      if (props.kind === "more") {
        unfolded = true;
        refresh();
        return;
      }
      const mention = (agent: CommandAgent) => ({
        type: "mention",
        attrs: { id: `a:${agent.id}`, label: agent.handle },
      });
      const content = (): JSONContent[] | string => {
        if (props.kind === "app")
          return [
            { type: APP_COMMAND_NODE, attrs: { name: props.name } },
            { type: "text", text: " " },
          ];
        if (props.kind === "agent") return [mention(props.agent), { type: "text", text: " /" }];
        return props.agent
          ? [mention(props.agent), { type: "text", text: ` /${props.name} ` }]
          : `/${props.name} `;
      };
      editor.chain().focus().insertContentAt(range, content()).run();
      if (props.kind === "app" && props.run) opts.app?.run();
    },
    render: () => {
      let renderer: ReactRenderer<CommandListHandle, CommandListProps> | undefined;
      let unmount: (() => void) | undefined;
      let editorDom: HTMLElement | undefined;
      const onActive = (activeId: string | undefined) => {
        const listbox = renderer?.element.querySelector('[role="listbox"]');
        if (editorDom) pointTo(editorDom, listbox?.id, activeId);
        // 강조한 줄이 있을 때만 Enter 를 가로챈다 — 없으면 Enter 는 보내기다
        opts.menu.open = activeId !== undefined;
      };
      const propsOf = (p: SuggestionProps<CommandItem, CommandPick>): CommandListProps => ({
        items: p.items,
        unarmed: unarmed(p.editor, p.items),
        select: (c) => p.command(c),
        onActive,
      });
      // 강조한 줄은 그린 뒤에 알 수 있다(onActive) — 그 사이의 Enter 를 위해 미리 가늠한다
      const armed = (p: SuggestionProps<CommandItem, CommandPick>) =>
        !unarmed(p.editor, p.items) &&
        p.items.some((i) => i.kind !== "unsupported" && !(i.kind === "app" && i.command.off !== undefined));
      const show = (p: SuggestionProps<CommandItem, CommandPick>) => {
        opts.menu.open = armed(p);
        opts.onOpenChange?.(p.items.length > 0);
      };
      const track = (p: SuggestionProps<CommandItem, CommandPick>) => {
        current = {
          props: p,
          redraw: (items) => {
            const next = { ...p, items };
            show(next);
            renderer?.updateProps(propsOf(next));
          },
        };
      };
      // 이 판의 suggestion 은 items 를 비동기로 받아 늦은 onUpdate 가 옛 목록으로 덮는다 — 그릴 때마다 지금 목록으로 다시 계산한다
      const fresh = (p: SuggestionProps<CommandItem, CommandPick>) => ({ ...p, items: itemsFor(p.editor) });
      return {
        onStart: (raw) => {
          unfolded = false;
          const p = fresh(raw);
          editorDom = p.editor.view.dom;
          renderer = new ReactRenderer(CommandList, { editor: p.editor, props: propsOf(p) });
          show(p);
          raise(renderer.element);
          unmount = p.mount(renderer.element);
          track(p);
        },
        onUpdate: (raw) => {
          const p = fresh(raw);
          show(p);
          renderer?.updateProps(propsOf(p));
          track(p);
        },
        onKeyDown: ({ event }) => renderer?.ref?.onKeyDown(event) ?? false,
        onExit: () => {
          current = undefined;
          if (editorDom) pointTo(editorDom, undefined, undefined);
          unmount?.();
          renderer?.destroy();
          opts.menu.open = false;
          opts.onOpenChange?.(false);
          renderer = undefined;
          unmount = undefined;
          editorDom = undefined;
        },
      };
    },
  };
  return { suggestion, refresh };
}

/**
 * 에이전트의 명령 목록을 다 받았는가. 끊겼거나 옛 버전이면(`supported` 거짓) 스킬이 있는지 알 수 없고, 상한을 채운 목록은 잘린 것일 수 있다
 */
export const agentListKnown = (entry: ReturnType<AgentCommandsLookup>): boolean =>
  entry?.supported === true && entry.listFailed !== true && entry.commands.length < AGENT_COMMANDS_MAX;

/** `/` 명령 자동완성 확장 — Mention 확장과 나란히 둔다 */
export const AgentCommandSuggestion = Extension.create<{ suggestion: CommandSuggestion | null }>({
  name: "agentCommandSuggestion",
  addOptions: () => ({ suggestion: null }),
  addProseMirrorPlugins() {
    return this.options.suggestion ? [Suggestion({ editor: this.editor, ...this.options.suggestion })] : [];
  },
});
