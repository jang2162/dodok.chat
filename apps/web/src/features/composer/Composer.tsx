import { Checkbox, IconButton } from "@develma/ui";
import { findMessageLinks } from "@dodok/shared";
import type { Editor, JSONContent } from "@tiptap/core";
import Mention from "@tiptap/extension-mention";
import { Placeholder } from "@tiptap/extension-placeholder";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import { PaperclipIcon, SendHorizontalIcon, XIcon } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { type DragEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { EDITOR_BOX } from "@/ui/leaveEditor";
import { toast } from "@/ui/toast";
import { useAgents } from "@/api/queries";
import { useComposerAttachments } from "@/features/attachments/useComposerAttachments";
import { LinkedMessageCards } from "@/features/messages/LinkedMessageCard";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { abortErrorMessage } from "@/features/runs/abortError";
import { selectScopeRuns, TERMINAL, useRunStore } from "@/features/runs/runStore";
import { emitAck, useWireStatus, type WireSocket } from "@/realtime/wire";
import { useDmView } from "@/features/dms/context";
import { registerReplyBox } from "@/features/threads/threadOpener";
import { useChannelArchived } from "@/features/channels/archived";
import { useConversationClosed } from "@/features/conversations/closed";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { cn } from "@/lib/utils";
import { useWire } from "@/realtime/WireProvider";

import { IconTooltip } from "@/ui/icon-tooltip";
import { AgentSettingsBar, type PendingAgentSettings } from "./AgentSettingsBar";
import { useNewSessionInvites, useSessionInvites } from "@/features/conversations/invitedAgents";
import { mentionedAgentIds, sameIds } from "./mentionedAgents";
import { type MentionCandidate, mentionContent, mentionIdsIn } from "./mentions";
import { useMentionCandidates } from "./useMentionCandidates";
import { MentionPicker } from "./MentionPicker";
import { draftsOf } from "./drafts";
import { registerComposer } from "./insertMention";
import { mentionSuggestion } from "./MentionList";
import {
  AgentCommandSuggestion,
  agentListKnown,
  type AgentCommandsLookup,
  commandSuggestion,
} from "./CommandList";
import { InviteSuggestion } from "./appCommands/InvitePicker";
import { isAppCommandName } from "./appCommands/catalog";
import { AppCommandNode, headChip, headText, slashTyped } from "./appCommands/node";
import { type ParsedAppCommand, parseAppCommand, whereTo } from "./appCommands/parse";
import {
  agentsHere,
  appCommandsAt,
  channelInviteOff,
  inviteTargets,
  isPrivateAt,
  type Place,
} from "./appCommands/place";
import { useRunAppCommand } from "./appCommands/useRunAppCommand";
import { commandBlock, useAgentCommands } from "./commands";
import { PendingAttachments, usePendingViews } from "./PendingAttachments";
import { onMentionRequest } from "@/features/profile/openProfile";
import { toBodyMd } from "./serialize";
import { parseSlash } from "./slash";
import { BrokenHangul, mendBrokenHangul } from "./brokenHangul";
import { type PickMenu, PickSpace } from "./pickSpace";
import { SubmitKeys } from "./submitKeys";
import { UNFOLDED_ONLY, useComposerFold } from "./useComposerFold";
import { forgetSettled, settledFromNew, useSendMessage } from "./useSendMessage";
import { useTyping } from "./useTyping";

const PLACEHOLDER = "메시지 입력. @로 에이전트 멘션";
const THREAD_PLACEHOLDER = "답글 입력. @로 에이전트 멘션";
/** 에이전트 DM 에는 멘션이 없다(에이전트 DM 계획 판정 PD6) — 모든 글이 그 에이전트에게 간다. 에이전트 없는 사람 DM 도 이 문구 */
const DM_PLACEHOLDER = "메시지 보내기";

const NO_AGENTS: ReadonlySet<string> = new Set();
const NOT_HERE = "여기서 사용할 수 없는 명령입니다";
const NO_ATTACHMENTS = "명령에는 파일을 첨부할 수 없습니다";

/**
 * 실행하는 사이 고친 글은 지우지 않고, 실행한 것만 뺀다 — 칩과, 초대였으면 그 대상의 멘션(남으면 다음 Enter 가 그 에이전트를 부른다)
 */
function dropRun(editor: Editor, command: ParsedAppCommand) {
  const { doc, tr } = editor.state;
  if (!headChip(doc)) return;
  const invited = new Set(command.name === "invite" ? command.mentions.map((m) => m.id) : []);
  const gone: number[] = [1];
  doc.firstChild?.forEach((n, offset) => {
    if (n.type.name === "mention" && invited.has(String(n.attrs.id))) gone.push(offset + 1);
  });
  for (const pos of gone.sort((a, b) => b - a)) tr.delete(pos, pos + 1);
  editor.view.dispatch(tr);
}

/** 보내기를 막는 사유 — 우선순위 순(끊김이 먼저) */
const BLOCKED = {
  disconnected: "연결되면 보낼 수 있습니다",
  uploading: "파일을 업로드하는 중입니다",
  failed: "업로드하지 못한 파일을 제거하세요",
} as const;

const draggingFiles = (e: { dataTransfer: DataTransfer | null }) =>
  e.dataTransfer?.types.includes("Files") ?? false;

export const DROP_FOLDER = "폴더는 보낼 수 없습니다";
const DROP_FOLDER_TOAST_ID = "drop-folder";

/**
 * 놓은 것 가운데 파일만 — 폴더도 `files` 에 `type` 빈 항목으로 들어와 올리면 오류 칩이 된다. 폴더인지는 `items` 의
 * `webkitGetAsEntry()` 만 안다(drop 처리 안에서만 읽힌다). `items` 가 없는 환경이면 `files` 그대로
 */
function droppedFiles(dt: DataTransfer | null): { files: File[]; folders: number } {
  if (!dt) return { files: [], folders: 0 };
  const items = Array.from(dt.items ?? []).filter((item) => item.kind === "file");
  if (items.length === 0) return { files: Array.from(dt.files), folders: 0 };
  let folders = 0;
  const files: File[] = [];
  for (const item of items) {
    if (item.webkitGetAsEntry?.()?.isDirectory) folders++;
    else {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return { files, folders };
}

/** 손가락 화면에서는 16px — iOS Safari 는 그보다 작은 입력 칸에 초점이 가면 화면을 확대한다. ProseMirror 요소 — 입력 영역 높이 제한, 자리표시(Placeholder 의 data-placeholder), 목록·코드·인용·멘션 모양 */
const EDITOR_CLASS = [
  "max-h-[40vh] min-h-6 overflow-y-auto py-1 text-[15px] leading-normal [@media(pointer:coarse)]:text-base break-words outline-none",
  "[&_p.is-editor-empty:first-child]:before:pointer-events-none [&_p.is-editor-empty:first-child]:before:float-left",
  "[&_p.is-editor-empty:first-child]:before:h-0 [&_p.is-editor-empty:first-child]:before:text-ui-muted",
  "[&_p.is-editor-empty:first-child]:before:content-[attr(data-placeholder)]",
  "[&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_blockquote]:border-l-2 [&_blockquote]:pl-3",
  "[&_code]:rounded [&_code]:bg-ui-sunken [&_code]:px-1 [&_code]:font-mono [&_code]:text-[13px]",
  "[&_pre]:my-1 [&_pre]:rounded [&_pre]:bg-ui-sunken [&_pre]:p-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
].join(" ");

/**
 * 접힌 줄의 입력 — 누르는 자리 44px, 안내 글은 한 줄로 자른다. EDITOR_CLASS 와 겹치는 속성은 `.tiptap` 을 더한 선택자로 이긴다
 * (같은 무게면 Tailwind 가 낸 순서에 맡겨진다)
 */
const FOLDED_EDITOR_CLASS = [
  "[&_.tiptap]:min-h-11 [&_.tiptap]:pt-3 [&_.tiptap]:pb-2 [&_.tiptap_p.is-editor-empty]:relative",
  "[&_.tiptap_p.is-editor-empty:first-child]:before:absolute [&_.tiptap_p.is-editor-empty:first-child]:before:inset-x-0",
  "[&_.tiptap_p.is-editor-empty:first-child]:before:h-auto [&_.tiptap_p.is-editor-empty:first-child]:before:truncate",
].join(" ");

/**
 * 작성기(스펙 5.1·4.4·6.1): Tiptap + @멘션. Enter 전송(토큰 본문 `toBodyMd`), `/stop` 은 메시지로 보내지 않는다.
 * wire 가 connected 가 아니면 입력은 받되 전송은 막는다. 초안은 세션·스레드마다 따로 두고, 작성기가 내려가도 남는다(`draftsOf`).
 * 다만 새 세션 창의 첫 보내기가 세션을 만들어 주소가 그 세션으로 바뀔 때는 세션 전환이 아니다 — ack 를 기다리는 사이 쓰던 초안·넣은 첨부
 * 칩을 그대로 들고 간다(`settledFromNew` — 채널 세션 계획 Task 6 의 ④).
 * 파일(사진 포함)은 첨부 버튼·붙여넣기·끌어 놓기로 넣는 즉시 올린다. 올리기가 모두 끝나야(오류 칩 없이) 보낼 수 있고, 글 없이 첨부만도 된다.
 * 메시지는 그 세션으로(`conversationId` — 새 세션 창이면 첫 보내기가 세션을 만든다, `useSendMessage`), `/stop` 은 그 세션의 런만.
 * `threadRootId` 를 주면 스레드 작성기다(스레드·검색 스펙 4.2) — 메시지는 그 스레드로, `/stop` 은 그 스레드의 런만.
 * 작성 중 알림(`typing`)은 세션 단위라 스레드 작성기는 보내지 않는다 —
 * 스레드에서 쓰는 사람을 세션 작성기 아래에 「입력 중」으로 보이면 어디에 답하는지 틀리게 읽힌다.
 * 에이전트 DM(`DmViewContext` 의 `dm`)에서는 @ 후보를 띄우지 않는다 — 에이전트 DM 은 멘션을 토큰으로 바꾸지 않고(서버가 토큰 꼴을 글로
 * 중화한다, 에이전트 DM 계획 판정 PD6) 모든 글이 그 에이전트에게 간다. 후보로 고른 칩이 `<@a:…>` 원문으로 남지 않게 한다. `@핸들` 을 손으로
 * 치면 그대로 글이다. 사람 DM·그룹 DM(`direct`)의 후보는 참여자(채널 멤버 행)만이다 — 서버는 참여자가 아닌 토큰을 중화한다(사람 간 DM
 * 계획 판정 PH6).
 * 좁은 화면에서 비어 있고 초점이 없으면 한 줄로 접는다(대화 화면 다듬기 스펙 4.3, `useComposerFold`) — 같은 DOM 에 클래스만 바꾼다.
 * 입력이나 설정 단추를 다시 마운트하면 초안과 초점을 잃는다
 */
export function Composer({
  channelId,
  conversationId,
  threadRootId,
  loading = false,
}: {
  channelId: string;
  conversationId: string;
  threadRootId?: string;
  /** 스레드를 아직 받는 중 — 쓸 수는 있고 보내지는 않는다(없는 스레드일 수 있고, 실패해도 보일 목록이 없다) */
  loading?: boolean;
}) {
  const { socket } = useWire();
  const qc = useQueryClient();
  const connected = useWireStatus((s) => s.status === "connected");
  const { send } = useSendMessage(channelId, conversationId, threadRootId);
  // 작성 자리 — 채널·세션이 바뀌면 새 자리(첨부를 비운다), 새 세션 창 → 그 창이 만든 세션이면 같은 자리(`carriedFrom` 은 들고 온 초안 키)
  const [place, setPlace] = useState({
    channelId,
    conversationId,
    n: 0,
    carriedFrom: undefined as string | undefined,
  });
  if (place.channelId !== channelId || place.conversationId !== conversationId) {
    const carry =
      threadRootId === undefined &&
      place.channelId === channelId &&
      place.conversationId === NEW_CONVERSATION &&
      conversationId !== NEW_CONVERSATION &&
      settledFromNew(qc, channelId) === conversationId;
    setPlace({
      channelId,
      conversationId,
      n: carry ? place.n : place.n + 1,
      carriedFrom: carry ? `${channelId}:${NEW_CONVERSATION}` : undefined,
    });
  }
  const carriedFrom = place.carriedFrom;
  // 새 세션 창에서 바꾼 러너 에이전트 설정 — 화면에만 들고 있다가 첫 글과 함께 간다(세션 설정 스펙 S11). 자리가 바뀌면(창을 떠나면) 버린다
  const isNewWindow = conversationId === NEW_CONVERSATION && threadRootId === undefined;
  const [pendingSettings, setPendingSettings] = useState<{ n: number; byAgent: PendingAgentSettings }>({
    n: place.n,
    byAgent: {},
  });
  if (pendingSettings.n !== place.n) setPendingSettings({ n: place.n, byAgent: {} });
  const attachments = useComposerAttachments(channelId, String(place.n));
  const fileInput = useRef<HTMLInputElement>(null);
  const attachButton = useRef<HTMLButtonElement>(null);
  const focusAttach = () => attachButton.current?.focus();
  const views = usePendingViews(attachments.items, focusAttach);
  const typing = useTyping(channelId, conversationId);
  const agents = useAgents();
  const hintId = useId();
  // 초안은 세션마다, 스레드 작성기는 스레드마다 — 같은 패널에서 다른 스레드로 옮겨도 이 인스턴스가 유지된다
  const draftKey =
    threadRootId === undefined
      ? `${channelId}:${conversationId}`
      : `${channelId}:${conversationId}:${threadRootId}`;

  const dmView = useDmView();
  const dmKind = dmView?.kind;
  // 1:1 에이전트 DM 이면 그 에이전트 — 맨 앞 `/이름` 이 그 에이전트의 명령이다(에이전트 명령 C2)
  const directAgentId = dmKind === "dm" ? (dmView?.channel.dmAgentId ?? undefined) : undefined;
  // 그 세션에 초대한 에이전트(세션 에이전트 초대 스펙 5.4·I14) — 일반 채널·DM·그룹 DM 의 세션, 새 세션 창이면 첫 글과 함께 보낼 고른 것
  // (I20). 다른 세션의 작성기에는 없다
  const sessionInvites = useSessionInvites(channelId, conversationId);
  const invited = sessionInvites.invited;
  const candidates = useMentionCandidates(channelId, invited);
  // 새 세션 창을 떠나면 고른 초대를 버린다(I20 — 다른 창으로 새지 않게)
  const clearInvites = useNewSessionInvites((st) => st.clear);
  useEffect(() => {
    if (!isNewWindow) return;
    return () => clearInvites(channelId);
  }, [isNewWindow, channelId, clearInvites]);
  // 부를 에이전트가 없는 자리(에이전트 DM·한 줄기 사람 DM)는 「@로 에이전트 부르기」를 권하지 않는다
  const archived = useChannelArchived();
  const closed = useConversationClosed();
  const writable = !archived && !closed && (dmView?.readOnly ?? null) === null;
  // @ 단추는 부를 에이전트가 하나라도 있을 때만(사람 1:1 DM·에이전트 DM 은 없다) — 후보에 사람이 섞이면 「사람」 갈래로 아래에
  const canPick = candidates.some((c) => c.kind === "agent");
  // 에이전트 DM 은 초대가 있는 세션에서만 @ 를 받는다(후보가 그때만 있다 — I16)
  const plain = dmKind !== undefined && !candidates.some((c) => c.kind === "agent");
  // dodok 명령(dodok 명령 설계) — 이 자리에서 무엇을 할 수 있는지는 칠 때 받아 둔 것으로 읽는다(appCommands/place)
  const router = useRouter({ warn: false });
  const appPlace: Place = {
    channelId,
    conversationId,
    threadRootId,
    dmKind,
    invitedIds: sessionInvites.invitedIds,
  };
  // 에이전트별 명령 목록(에이전트 명령 스펙 5.5) — 처음 명령 모양으로 `/` 를 칠 때 받기 시작한다(그 전에는 묻지 않는다)
  const [commandsWanted, setCommandsWanted] = useState(false);
  const agentCommands = useAgentCommands(channelId, conversationId, { enabled: commandsWanted });
  // 보내기 전에 막은 명령의 사유(C4) — 다음 입력에서 지운다
  const [commandError, setCommandError] = useState<string | undefined>(undefined);
  // 편집기는 한 번만 만든다 — 바뀌는 값은 ref 로 읽는다
  const live = useRef({
    candidates,
    placeholder: threadRootId === undefined ? PLACEHOLDER : THREAD_PLACEHOLDER,
    submit: () => {},
    notifyTyping: () => {},
    addFiles: (_files: readonly File[]) => {},
    commands: (() => undefined) as AgentCommandsLookup,
    directAgentId: undefined as string | undefined,
    clearCommandError: () => {},
    wantCommands: () => {},
    insertMentions: (_picked: readonly MentionCandidate[]) => false as boolean,
    onFocus: () => {},
    place: appPlace,
    draftKey,
  });
  live.current.place = appPlace;
  live.current.draftKey = draftKey;
  // 명령 목록이나 대상 목록이 열려 있다 — 그동안은 아래의 「어디로 가나」 를 보이지 않는다
  const [commandOpen, setCommandOpen] = useState(false);
  const inviteMenu = useRef<PickMenu>({ open: false }).current;
  const editorRef = useRef<Editor | null>(null);
  const inviting = () =>
    editorRef.current !== null && headChip(editorRef.current.state.doc)?.name === "invite";
  const menu = useRef<PickMenu>({ open: false }).current;
  const commandMenu = useRef({ open: false }).current;
  const commandsUi = useRef(
    commandSuggestion({
      lookup: (agentId) => live.current.commands(agentId),
      directAgentId: () => live.current.directAgentId,
      onTrigger: () => live.current.wantCommands(),
      menu: commandMenu,
      app: {
        rows: () => appCommandsAt(qc, live.current.place),
        agents: () => agentsHere(qc, live.current.place),
        run: () => live.current.submit(),
      },
      onOpenChange: setCommandOpen,
    }),
  ).current;
  /**
   * 친 `/이름` 이 dodok 명령이면 그 이름과, 여기서 쓸 수 없으면 그 까닭(`off`). 에이전트 DM 에서는 그 이름이 그 에이전트의 것이 아님을
   * 확인한 때만이다 — 목록을 모르거나 같은 이름의 스킬이 있으면 글자로 두어 지금처럼 그 에이전트에게 간다. 이 자리에 없는 명령(스레드의
   * `/close`)이나 채널 자료를 아직 받는 중이라 없어 보이는 명령도 까닭이 있는 것으로 친다 — 조용히 메시지로 나가지 않게
   */
  const ownCommand = useRef((name: string): { off?: string | undefined } | undefined => {
    const rows = appCommandsAt(qc, live.current.place);
    if (rows.length === 0 || !isAppCommandName(name)) return undefined;
    const row = rows.find((c) => c.name === name) ?? { off: NOT_HERE };
    const agentId = live.current.directAgentId;
    if (agentId === undefined || name === "stop") return row;
    const entry = live.current.commands(agentId);
    const theirs = entry?.commands.some((c) =>
      [c.name, ...(c.aliases ?? [])].some((n) => n.toLowerCase() === name),
    );
    return agentListKnown(entry) && !theirs ? row : undefined;
  }).current;
  const canConvert = useRef((name: string): boolean => {
    const row = ownCommand(name);
    return row !== undefined && row.off === undefined;
  }).current;
  /** 사람이 친 것이 dodok 명령인데 이 사람이 쓸 수 없는 까닭 — 글자로 채널에 내보내지 않는다 */
  const refusedCommand = (state: Editor["state"]): string | undefined => {
    const name = slashTyped(state) ? /^\/([a-z]+)(?:\s|$)/.exec(headText(state.doc) ?? "")?.[1] : undefined;
    return name === undefined ? undefined : ownCommand(name)?.off;
  };
  const [drafts] = useState(() => draftsOf(qc));

  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({ heading: false, horizontalRule: false, link: false, underline: false }),
        // 채널 ↔ DM 을 옮겨도 이 편집기는 그대로다 — 문구는 지금 값을 읽는다(아래 effect 가 다시 그리게 한다)
        Placeholder.configure({ placeholder: () => live.current.placeholder }),
        Mention.configure({
          HTMLAttributes: { class: "rounded-ui-sm bg-ui-accent-soft px-0.5 font-medium text-ui-accent-text" },
          renderText: ({ node }) => `@${String(node.attrs.label ?? "")}`,
          // `/invite` 뒤의 `@` 는 초대할 대상의 목록이 받는다
          suggestion: mentionSuggestion(() => (inviting() ? [] : live.current.candidates), menu),
        }),
        AppCommandNode.configure({ canConvert }),
        InviteSuggestion.configure({
          source: {
            targets: (scope) => inviteTargets(qc, live.current.place, scope),
            channel: () => ({
              shown: live.current.place.dmKind === undefined,
              off: channelInviteOff(qc),
              isPrivate: isPrivateAt(qc, live.current.place),
            }),
          },
          onHolds: (holds) => (inviteMenu.open = holds),
          onSpaceKey: (space) => (inviteMenu.space = space),
          onOpenChange: setCommandOpen,
        }),
        PickSpace.configure({ menus: () => [menu, inviteMenu] }),
        AgentCommandSuggestion.configure({ suggestion: commandsUi.suggestion }),
        BrokenHangul,
        SubmitKeys.configure({
          onSubmit: () => live.current.submit(),
          menuOpen: () => menu.open || commandMenu.open || inviteMenu.open,
        }),
      ],
      editorProps: {
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": threadRootId === undefined ? "메시지 입력" : "스레드 답글 입력",
          // @ 후보 목록이 뜬다 — 열렸을 때 목록·지금 줄은 MentionList 가 가리킨다(aria-controls·aria-activedescendant)
          "aria-autocomplete": "list",
          class: EDITOR_CLASS,
        },
        // 붙여넣은 파일은 모두 칩으로(파일함 스펙 6장). 글이 함께 오면 글도 들어간다
        handlePaste: (_view, event) => {
          const data = event.clipboardData;
          const files = Array.from(data?.files ?? []);
          if (files.length === 0) return false;
          live.current.addFiles(files);
          return !data?.getData("text/plain");
        },
        handleDOMEvents: {
          // 파일 끌기는 ProseMirror 가 손대지 않게 넘기고 작성기 상자(onDragOver·onDrop)가 받는다
          dragover: (_view, event) => draggingFiles(event),
          drop: (_view, event) => draggingFiles(event),
        },
      },
      onFocus: () => live.current.onFocus(),
      onUpdate: ({ editor: ed }) => {
        if (!ed.isEmpty) live.current.notifyTyping();
        live.current.clearCommandError();
      },
    },
    [],
  );
  editorRef.current = editor;
  const empty = useEditorState({ editor, selector: ({ editor: ed }) => ed.isEmpty });
  // 접어도 되는 빈 편집기 — `isEmpty` 는 글 없는 목록·코드 블록·인용도 비었다고 치는데, 접힌 한 줄에는 그 모양이 들지 않는다
  const blank = useEditorState({
    editor,
    selector: ({ editor: ed }) => {
      const { childCount, firstChild } = ed.state.doc;
      return childCount === 1 && firstChild?.type.name === "paragraph" && firstChild.childCount === 0;
    },
  });
  // 본문의 같은 앱 메시지 링크 — 작성기 위 인용 카드 미리보기(메시지 링크 스펙). ✕ 는 미리보기만 닫는다(웹 상태 — 자리가 바뀌거나 보내면 비운다)
  const linkedIds = useEditorState({
    editor,
    selector: ({ editor: ed }) => findMessageLinks(ed.getText(), window.location.origin),
    equalityFn: (a, b) => b !== null && a.join() === b.join(),
  });
  const [dismissedLinks, setDismissedLinks] = useState<{ n: number; ids: ReadonlySet<string> }>({
    n: place.n,
    ids: new Set(),
  });
  if (dismissedLinks.n !== place.n) setDismissedLinks({ n: place.n, ids: new Set() });
  const shownLinks = linkedIds.filter((id) => !dismissedLinks.ids.has(id));
  // 초안이 부르는 에이전트 — 도구 줄 알약의 강조(작성기 도구 줄 스펙 T6). 같은 집합이면 다시 그리지 않는다
  const mentioned = useEditorState({
    editor,
    selector: ({ editor: ed }) => (headChip(ed.state.doc) ? NO_AGENTS : mentionedAgentIds(ed.getJSON())),
    equalityFn: (a, b) => b !== null && sameIds(a, b),
  });

  // 맨 앞이 `/이름` 이면 보내기 전에 어디로 가는지
  const attachedCount = attachments.items.length;
  const destination = useEditorState({
    editor,
    selector: ({ editor: ed }) =>
      refusedCommand(ed.state) ??
      whereTo(ed.getJSON(), {
        ...(directAgentId === undefined ? {} : { directAgentId }),
        handleOf: (id) => agents.data?.find((a) => a.id === id)?.handle,
        attachments: attachedCount,
      }),
  });

  // 스레드 작성기의 「채널에도 보내기」(스레드 글 채널에도 보이기 설계) — 기본값은 초안이 서로 다른 에이전트 둘 이상을 멘션할 때 켜짐. 사람이
  // 손대면 그 초안(draftKey)과 함께 그 값을 지키고, 보내면 다시 자동으로 돌아간다. 떠날 때 적는 효과가 지금 값을 읽게 ref 에도 둔다 —
  // 다시 그려지기 전에 정리되면(StrictMode) 상태로는 막 되살린 값을 잃는다
  const [alsoChoice, setAlsoChoice] = useState<{ key: string; value: boolean } | undefined>(undefined);
  const alsoRef = useRef<typeof alsoChoice>(undefined);
  const chooseAlso = useCallback((choice: { key: string; value: boolean } | undefined) => {
    alsoRef.current = choice;
    setAlsoChoice(choice);
  }, []);
  const alsoInChannel =
    alsoChoice !== undefined && alsoChoice.key === draftKey ? alsoChoice.value : (mentioned?.size ?? 0) >= 2;

  const { folded, onEditorFocus, boxProps } = useComposerFold({
    narrow: useIsNarrow(),
    busy:
      !blank ||
      attachments.items.length > 0 ||
      shownLinks.length > 0 ||
      (isNewWindow && invited.length > 0) ||
      (threadRootId !== undefined && alsoInChannel),
  });

  // 자리를 옮기거나 작성기가 내려가면 지금 초안을 그 자리 몫으로 두고, 새 자리의 초안을 꺼낸다(없으면 비움). 새 세션 창에서 그 창이 만든 세션으로 옮겨
  // 갔으면 편집기를 그대로 두고 창 몫으로 막 넣어 둔 초안만 지운다 — 다음에 새 세션 창을 열면 빈 작성기다
  useEffect(() => {
    if (carriedFrom !== undefined) drafts.delete(carriedFrom);
    else {
      const saved = drafts.get(draftKey);
      if (saved) editor.commands.setContent(saved.doc, { emitUpdate: false });
      else if (!editor.isEmpty) editor.commands.clearContent(false);
      const also = saved?.alsoInChannel;
      chooseAlso(also === undefined ? undefined : { key: draftKey, value: also });
    }
    return () => {
      if (editor.isDestroyed || editor.isEmpty) drafts.delete(draftKey);
      else {
        const also = alsoRef.current;
        drafts.set(draftKey, {
          doc: editor.getJSON(),
          ...(also?.key === draftKey ? { alsoInChannel: also.value } : {}),
        });
      }
    };
  }, [editor, draftKey, drafts, carriedFrom, chooseAlso]);
  // 명령을 막은 까닭은 그 자리의 것이다
  useEffect(() => () => setCommandError(undefined), [draftKey]);
  // 「스레드에서 답하기」 — 남은 초안을 꺼낸 뒤(위 효과) 그 끝에서 이어 쓴다. 다음 프레임으로 미루지 않는다(그사이 친 글자를 잃는다)
  useEffect(() => {
    if (threadRootId === undefined) return;
    return registerReplyBox(threadRootId, () => {
      if (editor.isDestroyed) return;
      if (!editor.isFocused) editor.commands.setTextSelection(editor.state.doc.content.size);
      editor.view.focus();
    });
  }, [editor, threadRootId]);
  // 프로필 패널의 「멘션」(프로필 스펙 3.1) — 세션 작성기(스레드 답글 작성기 말고)에 `@핸들` 칩과 빈칸을 넣는다
  useEffect(() => {
    if (threadRootId !== undefined) return;
    return onMentionRequest(({ kind, id, handle }) => {
      if (editor.isDestroyed || !editor.isEditable) return;
      editor
        .chain()
        .focus()
        .insertContent([
          { type: "mention", attrs: { id: `${kind}:${id}`, label: handle } },
          { type: "text", text: " " },
        ])
        .run();
    });
  }, [editor, threadRootId]);
  // 바깥(참여자 목록의 「멘션」·메시지 작성자 이름 메뉴 — UI 시안 02·03)에서 이 자리 작성기에 멘션을 넣는다. 후보는 @ 자동완성과 같은 목록
  // 글을 쓸 수 없는 자리(보관 채널·닫힌 세션 — 작성기는 숨겨진 채 남는다, 읽기 전용 DM)는 등록하지 않는다 — 「멘션」 단추가 그려지지 않는다
  useEffect(() => {
    if (!writable) return;
    return registerComposer(
      { channelId, conversationId, ...(threadRootId === undefined ? {} : { threadRootId }) },
      {
        mention: (handle) => {
          const c = live.current.candidates.find((x) => x.label === handle);
          if (!c) return false;
          return live.current.insertMentions([c]);
        },
      },
    );
  }, [channelId, conversationId, threadRootId, writable]);
  // 명령 목록이 늦게 오거나(처음 `/`) 채널의 에이전트가 그사이 도착하면 열린 목록을 다시 그린다
  useEffect(() => {
    commandsUi.refresh();
  }, [commandsUi, agentCommands.data, candidates]);
  // 자리표시는 문서가 바뀔 때만 다시 그려진다 — 빈 작성기 그대로 채널 ↔ DM 을 옮기면 옛 문구가 남으므로 빈 트랜잭션으로 다시 그리게 한다
  useEffect(() => {
    if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr);
  }, [editor, plain]);
  // 옮겨 간 표는 새 세션 창을 떠나는 그 한 번만 쓴다(읽기는 위 렌더 중) — 그 세션으로 들고 갔든, 표가 생긴 뒤 주소가 바뀌기 전에 다른
  // 채널·화면으로 갔든 지운다(태스크 6 리뷰 L4). 남아 있으면 나중에 새 세션 창에서 같은 세션으로 갈 때 창의 초안을 잘못 들고 간다
  useEffect(() => {
    if (threadRootId !== undefined || conversationId !== NEW_CONVERSATION) return;
    return () => forgetSettled(qc, channelId);
  }, [qc, channelId, conversationId, threadRootId]);

  live.current.candidates = candidates;
  live.current.onFocus = onEditorFocus;
  live.current.insertMentions = (picked) => {
    if (editor.isDestroyed || !editor.isEditable || picked.length === 0) return false;
    return editor.chain().focus().insertContent(mentionContent(picked)).run();
  };
  live.current.placeholder =
    threadRootId !== undefined ? THREAD_PLACEHOLDER : plain ? DM_PLACEHOLDER : PLACEHOLDER;
  live.current.notifyTyping = threadRootId === undefined ? typing.notify : () => {};
  live.current.addFiles = (files) => {
    if (files.length > 0) attachments.add(files);
  };
  live.current.commands = (agentId) => agentCommands.data?.find((a) => a.agentId === agentId);
  live.current.directAgentId = directAgentId;
  live.current.wantCommands = () => {
    if (!commandsWanted) setCommandsWanted(true);
  };
  live.current.clearCommandError = () => {
    if (commandError !== undefined) setCommandError(undefined);
  };
  const blocked = !connected
    ? BLOCKED.disconnected
    : attachments.uploading
      ? BLOCKED.uploading
      : attachments.failed
        ? BLOCKED.failed
        : undefined;
  const editorDom = useRef<HTMLElement | null>(null);
  editorDom.current = editor.isDestroyed ? null : editor.view.dom;
  const appCommand = useRunAppCommand(appPlace, {
    returnFocus: editorDom,
    onClosed: () => {
      if (!editor.isDestroyed) editor.commands.clearContent();
    },
  });
  // 자리마다 하나 — 다른 세션에서 친 명령을 막지 않게
  const runningCommands = useRef(new Set<string>()).current;
  /** 새 세션 창으로 — 칩 뒤의 글을 그 창의 초안으로 들고 간다. 그 창에 쓰던 글이 있으면 덮지 않고 뒤에 잇는다 */
  const openNewSession = (rest: JSONContent | undefined) => {
    const key = `${channelId}:${NEW_CONVERSATION}`;
    const held = drafts.get(key);
    if (rest)
      drafts.set(key, {
        ...held,
        doc: { type: "doc", content: [...(held?.doc.content ?? []), ...(rest.content ?? [])] },
      });
    editor.commands.clearContent();
    void router
      ?.navigate({
        to: "/c/$channelId/s/$conversationId",
        params: { channelId, conversationId: NEW_CONVERSATION },
      })
      .then(() => {
        if (!editor.isDestroyed) editor.commands.focus("end");
      });
  };
  /** dodok 명령을 실행한다. 된 것을 확인한 뒤에 입력을 비우고, 안 되면 글을 남긴 채 까닭을 보인다 */
  const runAppCommand = async (command: ParsedAppCommand, doc: JSONContent) => {
    if (command.name === "stop") {
      if (socket) stopRuns(socket, channelId, conversationId, threadRootId);
      editor.commands.clearContent();
      return;
    }
    if (attachments.items.length > 0) return setCommandError(NO_ATTACHMENTS);
    const key = draftKey;
    if (runningCommands.has(key)) return;
    const before = JSON.stringify(doc);
    const same = (now: JSONContent | undefined) => JSON.stringify(now) === before;
    runningCommands.add(key);
    const result = await appCommand.run(command).finally(() => runningCommands.delete(key));
    if (result === "waiting") return;
    const here = !editor.isDestroyed && live.current.draftKey === key;
    if (result === "done") {
      if (command.name === "new" && here) return openNewSession(command.rest);
      if (!here) {
        // 실행하는 사이 자리를 옮겼다 — 거기 남겨 둔 초안이 그 명령이면 걷는다(다시 실행되지 않게)
        if (same(drafts.get(key)?.doc)) drafts.delete(key);
      } else if (same(editor.getJSON())) editor.commands.clearContent();
      else dropRun(editor, command);
      return;
    }
    if (!here) {
      if (result.keep && same(drafts.get(key)?.doc)) drafts.set(key, { doc: result.keep });
      toast.error(result.error);
      return;
    }
    if (result.keep && same(editor.getJSON())) {
      editor.commands.setContent(result.keep);
      editor.commands.setTextSelection(editor.state.doc.content.size);
    }
    setCommandError(result.error);
  };
  live.current.submit = () => {
    mendBrokenHangul(editor);
    const doc: JSONContent = editor.getJSON();
    const cmd = parseSlash(doc);
    // 메시지·명령은 붙어 있을 때만(입력은 그대로 둔다)
    if (!connected || !socket) return;
    // dodok 명령은 칩일 때만이다 — 글자로 적힌 `/이름` 은 아래로 흘러 지금처럼 간다
    const app = parseAppCommand(doc);
    if (app) {
      void runAppCommand(app, doc);
      return;
    }
    const refusedApp = refusedCommand(editor.state);
    if (refusedApp !== undefined) return setCommandError(refusedApp);
    if (cmd?.kind === "stop") {
      stopRuns(socket, channelId, conversationId, threadRootId);
      editor.commands.clearContent();
      return;
    }
    // 명령이 아니면 메시지 — 올리기가 끝나지 않았거나 오류 칩이 있으면 보내지 않는다(입력·칩은 그대로)
    if (blocked || loading) return;
    const bodyMd = toBodyMd(doc);
    if (!bodyMd && attachments.ready.length === 0) return;
    // 막는 명령(에이전트 명령 C4·C10)은 보내지 않고 작성기 아래에 사유 — 서버도 막는다. 입력은 그대로 둔다
    const refused = commandBlock(bodyMd, {
      attachments: attachments.ready.length,
      ...(directAgentId === undefined ? {} : { directAgentId }),
      agents: agents.data,
      commands: agentCommands.data,
    });
    if (refused) {
      setCommandError(refused.message);
      return;
    }
    const agentSettings = isNewWindow
      ? Object.entries(pendingSettings.byAgent).map(([agentId, patch]) => ({ agentId, ...patch }))
      : [];
    const invitedAgentIds = isNewWindow ? sessionInvites.invitedIds : [];
    void send(
      bodyMd,
      attachments.ready,
      agentSettings,
      threadRootId === undefined ? { invitedAgentIds } : { alsoInChannel },
    );
    if (agentSettings.length > 0) setPendingSettings({ n: place.n, byAgent: {} });
    if (invitedAgentIds.length > 0) clearInvites(channelId);
    if (alsoChoice !== undefined) chooseAlso(undefined);
    attachments.clear();
    setDismissedLinks({ n: place.n, ids: new Set() });
    editor.commands.clearContent();
  };

  // 작성기 상자 어디에 놓아도 받는다 — 창 전역 차단(fileDrop)보다 먼저 막아 그쪽이 건드리지 않게 한다
  const onDragOver = (e: DragEvent) => {
    if (!draggingFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDrop = (e: DragEvent) => {
    const { files, folders } = droppedFiles(e.dataTransfer);
    if (files.length === 0 && folders === 0) return;
    e.preventDefault();
    if (folders > 0) toast.info(DROP_FOLDER, { id: DROP_FOLDER_TOAST_ID });
    live.current.addFiles(files);
  };

  // 입력 상자 안 두 줄(작성기 도구 줄 스펙 T1·5.1) — 첨부 미리보기 → 입력(전체 폭) → 도구 줄 [첨부][@ 부르기(UI 시안 02)][에이전트 칸][보내기].
  // 접히면 도구 줄 상자를 없는 셈 치고(contents) 단추를 입력과 한 줄에 놓는다 — 첨부만 입력 앞으로
  return (
    <div className="@container px-4 pb-4 max-md:pb-2">
      <div
        {...boxProps}
        {...EDITOR_BOX}
        data-testid="composer-box"
        data-folded={folded || undefined}
        className={cn(
          "rounded-ui-lg border border-ui-control bg-ui-card px-3 py-1.5 shadow-xs focus-within:border-ui-focus focus-within:ring-2 focus-within:ring-ui-focus/30",
          folded && "flex items-center gap-1 px-1 py-0.5",
        )}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        <PendingAttachments
          items={attachments.items}
          views={views}
          onRemove={attachments.remove}
          onEmptied={focusAttach}
        />
        <LinkedMessageCards
          ids={shownLinks}
          onDismiss={(id) => {
            setDismissedLinks((d) => ({ n: d.n, ids: new Set(d.ids).add(id) }));
            // 누른 ✕ 가 카드와 함께 사라진다 — 초점이 body 로 떨어지지 않게 입력으로 돌려준다(이어서 Enter 로 보낸다)
            editor.commands.focus();
          }}
          className="flex flex-col gap-1.5 pt-1 pb-1.5"
        />
        {isNewWindow && invited.length > 0 && (
          // 새 세션 창에서 고른 초대(I20) — 첫 글과 함께 간다. 보내기 전에 ✕ 로 뺀다
          <ul aria-label="함께 초대" className="flex flex-wrap items-center gap-1 pt-1 pb-1.5 text-xs">
            <li className="text-ui-muted">함께 초대</li>
            {invited.map((agent) => (
              <li
                key={agent.id}
                className="flex items-center gap-0.5 rounded-full border px-2 py-0.5 text-ui-muted"
              >
                @{agent.handle}
                <IconTooltip label={`@${agent.handle} 초대 취소`}>
                  <button
                    type="button"
                    className="ml-0.5 rounded-full p-0.5 hover:bg-ui-sunken"
                    aria-label={`@${agent.handle} 초대 취소`}
                    onClick={() => sessionInvites.remove(agent.id)}
                  >
                    <XIcon className="size-3" />
                  </button>
                </IconTooltip>
              </li>
            ))}
          </ul>
        )}
        <EditorContent
          editor={editor}
          className={cn("min-w-0", folded && cn("flex-1", FOLDED_EDITOR_CLASS))}
        />
        <div
          data-testid="composer-toolbar"
          className={cn(
            // 폰의 단추는 44px — 「에이전트 멘션」는 감싼 요소가 같은 값을 준다
            "max-md:[&>button]:size-11",
            folded ? "contents" : "flex items-center gap-x-1.5 max-md:flex-wrap @max-md:flex-wrap",
          )}
        >
          <IconButton
            label="파일 첨부"
            icon={<PaperclipIcon />}
            ref={attachButton}
            className={cn("shrink-0", folded ? "order-first" : "-ml-2")}
            onClick={() => fileInput.current?.click()}
          />
          {canPick && !folded && (
            <span {...UNFOLDED_ONLY} className="contents max-md:[&>button]:size-11">
              <MentionPicker
                candidates={candidates}
                inDraft={() => mentionIdsIn(editor.getJSON())}
                onInsert={(picked) => live.current.insertMentions(picked)}
              />
            </span>
          )}
          <input
            ref={fileInput}
            type="file"
            multiple
            className="hidden"
            tabIndex={-1}
            aria-hidden
            onChange={(e) => {
              live.current.addFiles(Array.from(e.currentTarget.files ?? []));
              e.currentTarget.value = ""; // 같은 파일을 다시 고를 수 있게
            }}
          />
          <AgentSettingsBar
            channelId={channelId}
            conversationId={conversationId}
            {...(threadRootId === undefined ? {} : { threadRootId })}
            mentioned={mentioned}
            folded={folded}
            pending={pendingSettings.byAgent}
            onPendingChange={(agentId, patch) =>
              setPendingSettings((p) => ({
                n: p.n,
                byAgent: { ...p.byAgent, [agentId]: { ...p.byAgent[agentId], ...patch } },
              }))
            }
          />
          {threadRootId !== undefined && !folded && (
            // 폰과 좁은 패널에서는 도구 줄 위 한 줄 — 한 줄에 다 넣으면 설정 칩의 값이 보이지 않게 줄어든다
            <span
              {...UNFOLDED_ONLY}
              className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-ui-muted max-md:order-first max-md:ml-0 max-md:min-h-11 max-md:basis-full @max-md:order-first @max-md:ml-0 @max-md:basis-full"
            >
              <Checkbox
                isSelected={alsoInChannel}
                onChange={(v) => chooseAlso({ key: draftKey, value: v === true })}
              >
                채널에도 보내기
              </Checkbox>
            </span>
          )}
          {/* 에이전트 칸이 없으면(러너 없음) ml-auto 가 보내기를 오른쪽 끝으로 민다 — 있으면 칸이 남는 폭을 차지한다 */}
          <IconButton
            label="보내기"
            icon={<SendHorizontalIcon />}
            className="ml-auto shrink-0"
            aria-describedby={blocked ? hintId : undefined}
            disabled={!!blocked || loading || (empty && attachments.ready.length === 0)}
            onClick={() => live.current.submit()}
          />
        </div>
      </div>
      {views.viewer}
      {appCommand.dialog}
      {blocked && (
        <p id={hintId} className="mt-1 text-xs text-ui-muted">
          {blocked}
        </p>
      )}
      <p aria-live="polite" className="mt-1 text-xs text-ui-muted empty:hidden">
        {!blocked && !commandError && !commandOpen && destination}
      </p>
      {!blocked && commandError && (
        <p role="alert" className="mt-1 text-xs text-ui-danger-text">
          {commandError}
        </p>
      )}
    </div>
  );
}

/**
 * `/stop`(스펙 5.1): 이 세션(스레드 작성기면 그 스레드)의 끝나지 않은 런마다 `run.abort`. 없으면 알리고,
 * ack 실패는 코드별 토스트(스펙 8장). 세션 작성기의 `/stop` 은 스레드 런·다른 세션의 런을 멈추지 않는다 — 그 버블은 거기에 있다
 */
function stopRuns(socket: WireSocket, channelId: string, conversationId: string, threadRootId?: string) {
  const running = selectScopeRuns(
    channelId,
    conversationId,
    threadRootId,
  )(useRunStore.getState()).filter((v) => !TERMINAL.has(v.state.status));
  if (running.length === 0) {
    toast.info("진행 중인 실행이 없습니다");
    return;
  }
  for (const { state } of running) {
    void emitAck(socket, "run.abort", { runId: state.id }).catch((e: unknown) => {
      const message = abortErrorMessage(e);
      toast.error(message, { id: `run-abort:${message}` });
    });
  }
}
