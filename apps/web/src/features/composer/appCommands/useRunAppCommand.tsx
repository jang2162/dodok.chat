import {
  type Channel,
  BOARD_LIMITS,
  BoardItemCreateBody,
  type CloseBlocked,
  type Conversation,
  ConversationTitle as TitleSchema,
  MAX_INVITED_AGENTS,
} from "@dodok/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import type { JSONContent } from "@tiptap/core";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { ApiRequestError, NetworkError } from "@/api/http";
import { formError } from "@/api/formErrors";
import { qk } from "@/api/queries";
import { useAddItem, useKnownBoard } from "@/features/board/queries";
import { CloseConversationDialog } from "@/features/conversations/ConversationTitle";
import { useInviteAgent, useNewSessionInvites } from "@/features/conversations/invitedAgents";
import { usePatchAnyConversation } from "@/features/conversations/mutations";
import { useCloseNow } from "@/features/conversations/useCloseSession";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { useAddMember, usePatchChannel } from "@/features/settings/mutations";
import { useOpenFor } from "@/hooks/useOpenFor";
import { josa } from "@/lib/josa";
import { toast } from "@/ui/toast";
import { openAgentSettings } from "../insertMention";
import { targetContent } from "./InvitePicker";
import { APP_COMMAND_NODE, type InviteScope } from "./node";
import type { ParsedAppCommand } from "./parse";
import { appCommandsAt, inviteTargets, type InviteTarget, type Place, runnersHere } from "./place";

/** 끝. `error` 면 실행하지 못했다 — 작성기가 글을 남기고 까닭을 보인다. `keep` 은 남길 글(일부만 됐을 때) */
export type RunResult = "done" | "waiting" | { error: string; keep?: JSONContent };

/** 서버가 준 까닭을 그대로 — 모르는 오류는 할 일만 */
const failed = (e: unknown, what: string): string => {
  const why = formError(e) ?? (e instanceof ApiRequestError && e.status < 500 ? e.message : undefined);
  if (why !== undefined) return `${what}. ${why}`;
  return e instanceof NetworkError
    ? `${what}. 서버와 연결을 확인하고 다시 시도하세요.`
    : `${what}. 다시 시도하세요.`;
};

/**
 * dodok 명령의 실행(dodok 명령 설계 5.5·5.6). 화면의 버튼이 부르는 것과 같은 REST 를 부른다 — 새 API 가 없고 권한은 서버가 본다.
 * `/new` 와 `/stop` 은 작성기가 스스로 한다. `onClosed` 는 닫기 확인 창에서 닫았을 때
 */
export function useRunAppCommand(
  place: Place,
  { returnFocus, onClosed }: { returnFocus: RefObject<HTMLElement | null>; onClosed: () => void },
): { run: (command: ParsedAppCommand) => Promise<RunResult>; dialog: ReactNode } {
  const { channelId, conversationId, threadRootId } = place;
  const qc = useQueryClient();
  const router = useRouter({ warn: false });
  // 실패는 작성기 아래에 보인다
  const silent = { silent: true };
  const addMember = useAddMember(channelId, silent);
  const inviteAgent = useInviteAgent(conversationId);
  const addToNewSession = useNewSessionInvites((s) => s.add);
  const board = useKnownBoard(channelId);
  const addItem = useAddItem(board?.id ?? "");
  const patchChannel = usePatchChannel(channelId, silent);
  const patchConversation = usePatchAnyConversation(silent);
  const { closeNow } = useCloseNow();
  const [blocked, setBlocked] = useState<CloseBlocked>({});
  const [closing, setClosing] = useOpenFor(conversationId);
  // 확인 창을 띄운 뒤 다른 세션으로 옮겼으면 그 창은 이미 닫혔다
  const latest = useRef({ onClosed });
  latest.current = { onClosed };

  async function invite({ scope, mentions, loose }: ParsedAppCommand): Promise<RunResult> {
    const targets = inviteTargets(qc, place, scope);
    const wanted = new Map<string, InviteTarget>();
    for (const m of mentions) {
      const t = targets.find((x) => x.key === m.id);
      if (!t)
        return {
          error: `@${m.label}${josa(m.label, "은", "는")} 초대할 수 없습니다. 이미 있거나 없는 대상입니다.`,
        };
      wanted.set(t.key, t);
    }
    for (const word of loose.split(/\s+/).filter(Boolean)) {
      const handle = word.replace(/^@/, "").normalize("NFC").toLowerCase();
      const t = targets.find((x) => x.handle.normalize("NFC").toLowerCase() === handle);
      if (!t) return { error: "초대할 대상을 목록에서 선택하세요" };
      wanted.set(t.key, t);
    }
    const all = [...wanted.values()];
    if (all.length === 0) return { error: "초대할 대상을 선택하세요" };
    const agents = all.filter((t) => t.kind === "agent");
    if (scope === "session" && place.invitedIds.length + agents.length > MAX_INVITED_AGENTS)
      return { error: `한 세션에는 에이전트를 ${MAX_INVITED_AGENTS}개까지 초대할 수 있습니다` };

    // 하나씩 — 서버의 첫 Gateway 프롬프트 동기화가 겹치지 않게(InviteMembersDialog 와 같다)
    const left: InviteTarget[] = [];
    const toChannel: InviteTarget[] = [];
    let error: string | undefined;
    for (const t of all) {
      try {
        if (t.kind === "user" || scope === "channel") {
          await addMember.mutateAsync({ memberType: t.kind, memberId: t.id });
          toChannel.push(t);
        } else if (conversationId === NEW_CONVERSATION) addToNewSession(channelId, t.id);
        else await inviteAgent.mutateAsync(t.id);
      } catch (e) {
        left.push(t);
        error ??= failed(e, `@${t.handle}${josa(t.handle, "을", "를")} 초대하지 못했습니다`);
      }
    }
    // 채널에 들어온 것은 대화에 줄이 남지 않는다. 세션에 초대한 에이전트는 서버가 모두에게 한 줄을 남긴다
    const [only] = toChannel;
    if (only && toChannel.length === 1)
      toast(
        only.kind === "user"
          ? `${only.name} 님을 채널에 초대했습니다`
          : `@${only.handle}${josa(only.handle, "을", "를")} 채널에 초대했습니다`,
      );
    else if (only) toast(`${toChannel.length}명을 채널에 초대했습니다`);
    return error === undefined ? "done" : { error, keep: inviteDoc(scope, left) };
  }

  async function addTodo({ text }: ParsedAppCommand): Promise<RunResult> {
    const lines = text.split("\n");
    const body = { title: lines[0]!.trim(), description: lines.slice(1).join("\n").trim() };
    if (body.title === "") return { error: "제목을 입력하세요" };
    if (body.title.length > BOARD_LIMITS.titleMax)
      return { error: `제목은 ${BOARD_LIMITS.titleMax}자까지 입력하세요. 둘째 줄부터는 설명입니다.` };
    if (!BoardItemCreateBody.safeParse(body).success)
      return { error: `설명은 ${BOARD_LIMITS.descriptionMax.toLocaleString()}자까지 입력하세요` };
    if (!board) return { error: "현황판을 불러오지 못했습니다. 다시 시도하세요." };
    try {
      const item = await addItem.mutateAsync(body);
      const itemId = item.id;
      toast(`현황에 ${item.number}번으로 추가했습니다`, {
        duration: 8000,
        action: {
          label: "열기",
          onClick: () =>
            void router?.navigate({
              to: "/c/$channelId/s/$conversationId/board/$itemId",
              params: { channelId, conversationId, itemId },
            }),
        },
      });
      return "done";
    } catch (e) {
      return { error: failed(e, "추가하지 못했습니다") };
    }
  }

  async function rename({ text }: ParsedAppCommand): Promise<RunResult> {
    const conversation = qc.getQueryData<Conversation>(qk.conversation(conversationId));
    if (text === "") return { error: "제목을 입력하세요" };
    const title = TitleSchema.safeParse(text.replace(/\s*\n\s*/g, " "));
    if (!title.success) return { error: "제목은 1~80자로 입력하세요" };
    const before = conversation?.title;
    if (before === title.data) return "done";
    const send = (next: string) => patchConversation.mutateAsync({ id: conversationId, title: next });
    try {
      await send(title.data);
    } catch (e) {
      return { error: failed(e, "세션 이름을 바꾸지 못했습니다") };
    }
    if (before !== undefined) toast.undo("세션 이름을 바꿨습니다", () => undo(send(before)));
    return "done";
  }

  async function setTopic({ text }: ParsedAppCommand): Promise<RunResult> {
    if (text === "") return { error: "주제를 입력하세요" };
    const topic = text.replace(/\s*\n\s*/g, " ");
    if (topic.length > TOPIC_MAX) return { error: `주제는 ${TOPIC_MAX}자까지 입력하세요` };
    const before = qc.getQueryData<Channel>(qk.channel(channelId))?.topic ?? null;
    if (before === topic) return "done";
    try {
      await patchChannel.mutateAsync({ topic });
    } catch (e) {
      return { error: failed(e, "채널 주제를 변경하지 못했습니다") };
    }
    toast.undo("채널 주제를 변경했습니다", () => undo(patchChannel.mutateAsync({ topic: before })));
    return "done";
  }

  /** 「되돌리기」는 작성기를 떠난 뒤에도 눌린다 — 실패는 알림으로 */
  const undo = (sent: Promise<unknown>) =>
    void sent.catch((e: unknown) => toast.error(failed(e, "되돌리지 못했습니다")));

  function close(): Promise<RunResult> {
    const conversation = qc.getQueryData<Conversation>(qk.conversation(conversationId));
    if (!conversation) return Promise.resolve({ error: "세션을 불러오지 못했습니다. 다시 시도하세요." });
    return new Promise((resolve) => {
      closeNow(
        conversation,
        (why) => {
          setBlocked(why);
          setClosing(true);
          resolve("waiting");
        },
        () => resolve("done"),
        (e) => resolve({ error: failed(e, "세션을 닫지 못했습니다") }),
      );
    });
  }

  function model(): RunResult {
    const [first] = runnersHere(qc, place);
    const at = { channelId, conversationId, ...(threadRootId === undefined ? {} : { threadRootId }) };
    return first && openAgentSettings(at, first.id, { menu: true })
      ? "done"
      : { error: "설정을 변경할 수 있는 에이전트가 없습니다" };
  }

  async function run(command: ParsedAppCommand): Promise<RunResult> {
    // 칩을 넣은 뒤 권한이 바뀌었거나, 다른 자리에서 되살린 초안이다
    const row = appCommandsAt(qc, place).find((c) => c.name === command.name);
    if (!row) return { error: `여기서는 \`/${command.name}\` 명령을 사용할 수 없습니다` };
    if (row.off !== undefined) return { error: row.off };
    if (row.hint === undefined && command.text !== "")
      return { error: `\`/${command.name}\` 뒤의 글을 지우세요` };
    switch (command.name) {
      case "invite":
        return invite(command);
      case "todo":
        return addTodo(command);
      case "rename":
        return rename(command);
      case "topic":
        return setTopic(command);
      case "close":
        return close();
      case "model":
        return model();
      default:
        return "done";
    }
  }

  return {
    run,
    dialog: closing && (
      <CloseConversationDialog
        conversationId={conversationId}
        blocked={blocked}
        open
        onOpenChange={setClosing}
        returnFocus={returnFocus}
        onClosed={() => latest.current.onClosed()}
      />
    ),
  };
}

/** `Channel` 의 주제 길이(shared) */
const TOPIC_MAX = 500;

/** 초대하지 못한 것만 남긴 글 */
const inviteDoc = (scope: InviteScope, left: InviteTarget[]): JSONContent => ({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: APP_COMMAND_NODE, attrs: { name: "invite", scope } },
        { type: "text", text: " " },
        ...targetContent(left),
      ],
    },
  ],
});
