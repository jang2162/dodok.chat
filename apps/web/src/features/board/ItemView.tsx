import {
  type BoardActivity,
  type BoardItemDetail,
  BOARD_LIMITS,
  type BoardLink,
  boardItemPath,
} from "@dodok/shared";
import { Alert, Badge, Button, IconButton, Textarea } from "@develma/ui";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FileTextIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { useConversationPermissions } from "@/features/conversations/permissions";
import { SubsessionStateDot } from "@/features/conversations/SubsessionHeader";
import { copyWithToast, SelectedField } from "@/features/messages/copyText";
import { MessageBody } from "@/features/messages/MessageBody";
import { cn } from "@/lib/utils";
import { AppMenu, AppMenuItem } from "@/ui/app-menu";
import { LinkButton, LinkIconButton } from "@/ui/link-button";
import { toast } from "@/ui/toast";
import { CloseDialog, ItemDialog, LinkDialog, StartDialog, WaitDialog } from "./dialogs";
import { activityText, isClosed, isDue, stateText } from "./labels";
import { Face, fullTime, shortTime, useNames } from "./parts";
import {
  failText,
  useAcceptItem,
  useAddComment,
  useBoardItem,
  useCloseItem,
  useEditItem,
  useReadItem,
  useRemoveLink,
  useReopenItem,
  conflictItem,
  useAnswerQuestions,
  useResendAnswer,
} from "./queries";
import { Queued, TreeSection } from "./Trees";
import { QuestionForm, useCanAnswer } from "./QuestionForm";

const ROW =
  "flex min-w-0 flex-1 items-center gap-2 rounded-ui px-2 py-1.5 text-sm hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none [@media(hover:none)]:min-h-11";
const ICON = "size-4 shrink-0 text-ui-muted";

function LinkRow({
  channelId,
  conversationId,
  link,
}: {
  channelId: string;
  conversationId: string;
  link: BoardLink;
}) {
  if (link.kind === "conversation")
    return (
      <Link
        to="/c/$channelId/s/$conversationId"
        params={{ channelId, conversationId: link.conversationId }}
        className={ROW}
      >
        <MessagesSquareIcon aria-hidden className={ICON} />
        <span className="min-w-0 flex-1 truncate">{link.title}</span>
        <SubsessionStateDot state={link.state} label />
      </Link>
    );
  if (link.kind === "document")
    return (
      <Link
        to="/c/$channelId/s/$conversationId/d/$documentId"
        params={{ channelId, conversationId, documentId: link.documentId }}
        search={{}}
        className={ROW}
      >
        <FileTextIcon aria-hidden className={ICON} />
        <span className="min-w-0 flex-1 truncate">{link.title}</span>
      </Link>
    );
  if (link.kind === "message") {
    const at = { channelId, conversationId: link.conversationId };
    const inside = (
      <>
        <MessageSquareIcon aria-hidden className={ICON} />
        <span className="min-w-0 flex-1 truncate">원본 메시지</span>
      </>
    );
    return link.threadRootId === undefined ? (
      <Link to="/c/$channelId/s/$conversationId" params={at} search={{ m: link.messageId }} className={ROW}>
        {inside}
      </Link>
    ) : (
      <Link
        to="/c/$channelId/s/$conversationId/t/$rootId"
        params={{ ...at, rootId: link.threadRootId }}
        search={{ m: link.messageId }}
        className={ROW}
      >
        {inside}
      </Link>
    );
  }
  return (
    <a href={link.url} title={link.url} target="_blank" rel="noopener noreferrer" className={ROW}>
      <ExternalLinkIcon aria-hidden className={ICON} />
      <span className="min-w-0 flex-1 truncate">{link.title}</span>
      {link.pr && <span className="shrink-0 text-xs text-ui-muted">{PR_STATE[link.pr.state]}</span>}
    </a>
  );
}
const PR_STATE = { open: "열림", merged: "병합됨", closed: "닫힘" } as const;
const linkName = (link: BoardLink) => (link.kind === "message" ? "원본 메시지" : link.title);

const Section = ({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) => (
  <section aria-label={title} className="flex flex-col gap-1">
    <div className="flex min-h-7 items-center justify-between">
      <h3 className="text-sm font-semibold">{title}</h3>
      {action}
    </div>
    {children}
  </section>
);

/** 지금 할 일 — 상태마다 하나의 주요 버튼 */
function NextStep({
  channelId,
  item,
  writable,
  onStart,
  onClose,
  onWait,
  onMoved,
}: {
  channelId: string;
  item: BoardItemDetail;
  writable: boolean;
  onStart: () => void;
  onClose: () => void;
  onWait: () => void;
  /** 누른 버튼이 사라진 뒤 초점을 둘 자리로 */
  onMoved: () => void;
}) {
  const { name } = useNames();
  const canStart = useConversationPermissions(channelId).canCreate === true;
  const edit = useEditItem(item.id);
  const reopen = useReopenItem(item.id);
  const accept = useAcceptItem(item.id);
  const remove = useCloseItem(item.id);
  const resend = useResendAnswer();
  const answer = useAnswerQuestions();
  // 폼이 사라지는 두 때(보냈거나, 다른 사람이 먼저 답했거나)에 초점을 잃지 않게
  const answered = answer.isSuccess || conflictItem(answer.error) !== undefined;
  const moved = useEffectEvent(onMoved);
  useEffect(() => {
    if (answered) moved();
  }, [answered]);
  const canAnswer = useCanAnswer(item.unsentAnswer?.askedTo ?? [], item.channelId);
  const failure = (
    [
      [edit.error, "변경하지 못했습니다"],
      [reopen.error, "다시 열지 못했습니다"],
      [accept.error, "추가하지 못했습니다"],
      [remove.error, "제거하지 못했습니다"],
      [resend.error, "답을 보내지 못했습니다"],
      [answer.error, "답을 보내지 못했습니다"],
    ] as const
  ).find(([error]) => error !== null);
  const failed = failure && failText(failure[0], failure[1]);
  const sub = item.links.findLast((l) => l.kind === "conversation");
  const openSub = (main = false) =>
    sub?.kind === "conversation" && (
      <LinkButton
        key="sub"
        size="sm"
        color={main ? "primary" : "neutral"}
        to="/c/$channelId/s/$conversationId"
        params={{ channelId, conversationId: sub.conversationId }}
      >
        {main ? "서브세션에서 답하기" : "서브세션 열기"}
      </LinkButton>
    );
  const again = canStart && (
    <Button key="again" size="sm" color="neutral" onClick={onStart}>
      다시 맡기기
    </Button>
  );
  const row = (...children: ReactNode[]) => (
    <>
      {failed !== undefined && <Alert color="danger">{failed}</Alert>}
      {writable && children.some(Boolean) && <div className="flex flex-wrap gap-2">{children}</div>}
    </>
  );
  const start = (main: boolean) =>
    canStart && (
      <Button key="start" size="sm" {...(main ? {} : { color: "neutral" })} onClick={onStart}>
        에이전트에게 맡기기
      </Button>
    );
  const take = (
    <Button
      key="take"
      size="sm"
      color="neutral"
      loading={edit.isPending}
      onClick={() =>
        edit.mutate({ contentVersion: item.contentVersion, status: "in_progress" }, { onSuccess: onMoved })
      }
    >
      직접 하기
    </Button>
  );
  if (item.status === "suggested")
    return row(
      <Button
        key="accept"
        size="sm"
        loading={accept.isPending}
        disabled={remove.isPending}
        onClick={() => accept.mutate(item.version, { onSuccess: onMoved })}
      >
        예정에 추가
      </Button>,
      <Button
        key="remove"
        size="sm"
        color="neutral"
        loading={remove.isPending}
        disabled={accept.isPending}
        onClick={() =>
          remove.mutate(
            { version: item.version, status: "canceled", text: "제안을 제거했습니다", force: false },
            { onSuccess: onMoved },
          )
        }
      >
        제거
      </Button>,
    );
  if (item.status === "planned") return row(start(true), take);
  if (item.status === "waiting")
    return (
      <div className="flex flex-col gap-2">
        <p className="text-sm wrap-anywhere">
          {item.waitingOn}
          {item.wakeAt && <span className="block text-ui-muted">{fullTime(item.wakeAt)}에 다시 확인</span>}
        </p>
        {row(start(false), take)}
      </div>
    );
  if (item.question)
    return (
      <div className="flex flex-col gap-4">
        {item.attentionText && <MessageBody bodyMd={item.attentionText} />}
        {item.priorResult && <PriorResult text={item.priorResult} />}
        <QuestionForm
          key={item.question.id}
          item={item}
          set={item.question}
          writable={writable}
          send={answer}
        />
      </div>
    );
  if (isDue(item))
    return (
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold">기다리던 것을 다시 확인하세요</h3>
        <p className="text-sm wrap-anywhere">{item.waitingOn}</p>
        {row(
          // 아직 오지 않은 때가 더 많고, 잘못 닫는 것보다 되돌리기 쉽다
          <Button key="wait" size="sm" onClick={onWait}>
            더 기다리기
          </Button>,
          start(false),
          take,
          <Button key="close" size="sm" color="neutral" onClick={onClose}>
            닫기
          </Button>,
        )}
      </div>
    );
  if (item.status === "in_progress")
    return item.assignee?.type === "agent" ? (
      <div className="flex flex-col gap-2">
        {item.approvalPending && (
          <Alert color="warn">에이전트가 도구 승인을 기다립니다. 서브세션에서 허용하거나 거부하세요.</Alert>
        )}
        {row(openSub())}
      </div>
    ) : (
      row(
        <Button key="close" size="sm" onClick={onClose}>
          닫기
        </Button>,
      )
    );
  if (item.status === "needs_you" && item.attentionReason === "stalled")
    return (
      <div className="flex flex-col gap-3">
        <Alert color="warn">
          {item.attentionText ?? "에이전트의 실행이 멈췄습니다."}
          {item.unsentAnswer && " 답은 저장되어 있습니다."}
        </Alert>
        {row(
          item.unsentAnswer && canAnswer && (
            <Button
              key="resend"
              size="sm"
              loading={resend.isPending}
              onClick={() => resend.mutate(item.unsentAnswer!.questionSetId, { onSuccess: onMoved })}
            >
              답 다시 보내기
            </Button>
          ),
          openSub(),
          again,
        )}
      </div>
    );
  if (item.status === "needs_you") {
    const asked = item.attentionReason === "question";
    const who = item.assignee ? name(item.assignee) : undefined;
    return (
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold">
          {asked ? (who ? `${who}의 질문` : "질문") : who ? `${who}의 결과` : "결과"}
        </h3>
        {item.attentionText ? (
          <MessageBody bodyMd={item.attentionText} />
        ) : (
          <p className="text-sm text-ui-muted">
            {asked
              ? "적은 글이 없습니다. 서브세션을 확인하세요."
              : "적은 결과가 없습니다. 서브세션을 확인하세요."}
          </p>
        )}
        {asked
          ? row(openSub(true), again)
          : row(
              <Button key="close" size="sm" onClick={onClose}>
                완료로 닫기
              </Button>,
              again,
              openSub(),
            )}
      </div>
    );
  }
  if (!isClosed(item)) return null;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">{item.result ? "결과" : "이유"}</h3>
      <MessageBody bodyMd={item.result ?? item.closeReason ?? ""} />
      {row(
        <Button
          key="reopen"
          size="sm"
          color="neutral"
          loading={reopen.isPending}
          onClick={() => reopen.mutate(item.version, { onSuccess: onMoved })}
        >
          다시 열기
        </Button>,
      )}
    </div>
  );
}

/** 질문이 오기 전에 온 결과 — 접어 두고 답할 때 펴 본다 */
function PriorResult({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div className="rounded-ui border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 rounded-ui px-2.5 py-2 text-left text-sm font-medium hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none focus-visible:ring-inset [@media(hover:none)]:min-h-11"
      >
        <Icon aria-hidden className="size-4 text-ui-muted" />
        앞서 온 결과
      </button>
      {open && (
        <div className="px-3 pb-2.5">
          <MessageBody bodyMd={text} />
        </div>
      )}
    </div>
  );
}

const SHOWN = 6;
function History({ item }: { item: BoardItemDetail }) {
  const { name } = useNames();
  const [all, setAll] = useState(false);
  const shown = all ? item.activities : item.activities.slice(-SHOWN);
  const hidden = item.activities.length - shown.length;
  const text = (a: BoardActivity) =>
    activityText(a, a.agentId === undefined ? "에이전트" : name({ type: "agent", id: a.agentId }));
  /** 닫을 때 적은 글과 질문의 답 — 다시 연 항목의 앞 결과와 무엇을 정했는지를 볼 수 있는 자리가 여기뿐이다 */
  const note = (a: BoardActivity) =>
    a.kind === "done" || a.kind === "canceled" || a.kind === "answered" ? a.text : undefined;
  return (
    <ol className="flex flex-col gap-3">
      {hidden > 0 && (
        <li>
          <Button size="sm" color="neutral" buttonStyle="plain" onClick={() => setAll(true)}>
            이전 기록 {hidden}개 보기
          </Button>
        </li>
      )}
      {all && item.earlierActivities > 0 && (
        <li className="text-sm text-ui-muted">더 오래된 기록 {item.earlierActivities}개는 보이지 않습니다</li>
      )}
      {shown.map((a) =>
        a.kind === "comment" && a.by ? (
          <li key={a.seq} className="flex gap-2">
            <Face who={a.by} />
            <div className="min-w-0 flex-1">
              <p className="text-xs text-ui-muted">
                <span className="text-sm font-medium text-ui-fg">{name(a.by)}</span>{" "}
                <time dateTime={a.createdAt} title={fullTime(a.createdAt)}>
                  {shortTime(a.createdAt)}
                </time>
              </p>
              <MessageBody bodyMd={a.text ?? ""} />
            </div>
          </li>
        ) : (
          <li key={a.seq} className="text-sm text-ui-muted">
            {a.by ? `${name(a.by)} · ${text(a)}` : text(a)}{" "}
            <time dateTime={a.createdAt} title={fullTime(a.createdAt)} className="text-xs whitespace-nowrap">
              {shortTime(a.createdAt)}
            </time>
            {note(a) !== undefined && !(isClosed(item) && a === item.activities.at(-1)) && (
              <p
                className={cn(
                  "mt-0.5 whitespace-pre-wrap text-ui-fg wrap-anywhere",
                  a.kind !== "answered" && "line-clamp-3",
                )}
              >
                {note(a)}
              </p>
            )}
          </li>
        ),
      )}
    </ol>
  );
}

function CommentForm({ itemId }: { itemId: string }) {
  const qc = useQueryClient();
  const key = ["board", "draft", itemId] as const;
  // 크게 보기로 옮기면 이 자리가 새로 만들어진다 — 쓰는 동안 적어 두었다가 이어 쓴다(새 자리가 앞 자리의 정리보다 먼저 읽는다)
  const [text, setLocal] = useState(() => qc.getQueryData<string>(key) ?? "");
  const setText = (value: string) => {
    setLocal(value);
    qc.setQueryData(key, value);
  };
  const add = useAddComment(itemId);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim() !== "" && !add.isPending) add.mutate(text.trim(), { onSuccess: () => setText("") });
      }}
    >
      <Textarea
        aria-label="댓글"
        rows={2}
        maxLength={BOARD_LIMITS.commentMax}
        placeholder="댓글 입력. 에이전트는 실행되지 않습니다."
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {add.error && <Alert color="danger">{failText(add.error, "댓글을 등록하지 못했습니다")}</Alert>}
      <div className="flex justify-end">
        <Button type="submit" size="sm" color="neutral" disabled={text.trim() === ""} loading={add.isPending}>
          등록
        </Button>
      </div>
    </form>
  );
}

function Links({
  item,
  conversationId,
  editable,
  onAdd,
}: {
  item: BoardItemDetail;
  conversationId: string;
  editable: boolean;
  onAdd: () => void;
}) {
  const remove = useRemoveLink(item.id);
  const adder = useRef<HTMLButtonElement>(null);
  return (
    <Section
      title="연결"
      action={
        editable && <IconButton ref={adder} label="링크 추가" size="sm" icon={<PlusIcon />} onClick={onAdd} />
      }
    >
      {item.links.length > 0 && (
        <ul className="-mx-2 flex flex-col">
          {item.links.map((l) => (
            <li key={l.id} className="flex min-w-0 items-center">
              <LinkRow channelId={item.channelId} conversationId={conversationId} link={l} />
              {/* 맡긴 서브세션은 지우지 않는다 — 진행을 잃는다 */}
              {editable && l.kind !== "conversation" && (
                <IconButton
                  label={`‘${linkName(l)}’ 연결 제거`}
                  size="sm"
                  icon={<XIcon />}
                  disabled={remove.isPending}
                  onClick={() =>
                    remove.mutate(l.id, {
                      onSuccess: () => adder.current?.focus(),
                      onError: (e) => toast.error(failText(e, "연결을 제거하지 못했습니다")),
                    })
                  }
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** 보고 있는 항목을 읽은 것으로 — 창이 보일 때만. 뒤에 있는 창이 점을 지우지 않게 */
function useMarkRead(item: BoardItemDetail | null | undefined, shown: boolean) {
  const { mutate } = useReadItem(item?.id ?? "");
  const seq = item?.activities.at(-1)?.seq;
  const unread = shown && item?.unread === true;
  useEffect(() => {
    if (!unread || seq === undefined) return;
    const mark = () => {
      if (document.visibilityState === "visible") mutate(seq);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [unread, seq, mutate]);
}

/** 항목 하나 — 패널의 상세와 크게 볼 때의 오른쪽 칸이 같이 쓴다 */
export function ItemView({
  channelId,
  conversationId,
  itemId,
  writable,
  wide = false,
}: {
  channelId: string;
  conversationId: string;
  itemId: string;
  writable: boolean;
  wide?: boolean;
}) {
  const query = useBoardItem(itemId);
  const { name } = useNames();
  const [dialog, setDialog] = useState<"edit" | "start" | "close" | "wait" | "link">();
  useMarkRead(query.data, query.data?.channelId === channelId);
  const more = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const back = !wide && (
    <LinkIconButton
      label="목록으로"
      size="sm"
      icon={<ArrowLeftIcon />}
      to="/c/$channelId/s/$conversationId/board"
      params={{ channelId, conversationId }}
    />
  );
  if (query.isPending)
    return (
      <div className="p-3">
        {back}
        <p role="status" className="px-1 py-3 text-sm text-ui-muted">
          불러오는 중…
        </p>
      </div>
    );
  if (query.isLoadingError)
    return (
      <div className="flex flex-col gap-2 p-3">
        {back}
        <Alert
          color="danger"
          action={
            <Button size="sm" color="neutral" onClick={() => void query.refetch()}>
              다시 시도
            </Button>
          }
        >
          항목을 불러오지 못했습니다. 서버와 연결을 확인하세요.
        </Alert>
      </div>
    );
  const item = query.data;
  // 다른 채널의 항목을 이 채널 옆에 열지 않는다 — 누가 보는 항목인지 헷갈린다
  if (!item || item.channelId !== channelId)
    return (
      <div className="flex flex-col gap-2 p-3">
        {back}
        <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-sm text-ui-muted">
          <p className="font-medium text-ui-fg">항목을 찾을 수 없습니다</p>
          <p>주소가 잘못됐거나 이 채널을 볼 권한이 없습니다.</p>
        </div>
      </div>
    );
  const editable = writable && !isClosed(item);
  const dialogProps = {
    item,
    open: true,
    onOpenChange: (o: boolean) => {
      if (!o) setDialog(undefined);
    },
    returnFocus: more,
  };
  const url = `${window.location.origin}${boardItemPath(channelId, item.id)}`;
  const copy = () =>
    void copyWithToast(url, {
      id: "board-link",
      copied: "링크를 복사했습니다",
      failed: "링크를 복사하지 못했습니다. 아래 주소를 복사하세요.",
      fallback: <SelectedField label="항목 링크" value={url} />,
    });
  return (
    <article className={cn("flex flex-col gap-5 px-4 pt-3 pb-6", wide && "mx-auto w-full max-w-3xl pt-5")}>
      <header className="flex flex-col gap-2">
        <div className="flex items-center gap-1">
          {back && <span className="-ml-1.5">{back}</span>}
          <span className="flex-1 text-sm text-ui-muted">
            {item.number === null ? "" : `${item.number}번`}
          </span>
          <AppMenu trigger={<IconButton ref={more} label="더 보기" size="sm" icon={<EllipsisIcon />} />}>
            {editable && <AppMenuItem onSelect={() => setDialog("edit")}>수정</AppMenuItem>}
            {editable && item.status !== "waiting" && item.status !== "suggested" && (
              <AppMenuItem onSelect={() => setDialog("wait")}>대기 중으로 변경</AppMenuItem>
            )}
            <AppMenuItem onAction={copy}>링크 복사</AppMenuItem>
            {editable && <AppMenuItem onSelect={() => setDialog("close")}>닫기</AppMenuItem>}
          </AppMenu>
        </div>
        <h2
          ref={heading}
          tabIndex={-1}
          className="outline-none text-lg leading-snug font-semibold text-balance wrap-anywhere"
        >
          {item.title}
        </h2>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ui-muted">
          {item.status === "needs_you" ? (
            <Badge color="warn">{stateText(item)}</Badge>
          ) : (
            <span>{stateText(item)}</span>
          )}
          {item.forced && <span>강제로 닫음</span>}
          {item.assignee && (
            <span className="flex items-center gap-1.5">
              <Face who={item.assignee} />
              {name(item.assignee)}
            </span>
          )}
          {item.sponsorId && item.assignee?.type === "agent" && (
            <span>맡긴 사람 {name({ type: "user", id: item.sponsorId })}</span>
          )}
        </div>
      </header>
      <NextStep
        channelId={channelId}
        item={item}
        writable={writable}
        onStart={() => setDialog("start")}
        onClose={() => setDialog("close")}
        onWait={() => setDialog("wait")}
        onMoved={() => heading.current?.focus()}
      />
      <Queued key={item.queuedSince} since={item.queuedSince} />
      <TreeSection key={item.id} item={item} writable={writable} />
      {item.description !== "" && (
        <Section title="설명">
          <MessageBody bodyMd={item.description} />
        </Section>
      )}
      {item.doneMeans !== "" && (
        <Section title="완료 조건">
          <MessageBody bodyMd={item.doneMeans} />
        </Section>
      )}
      {(item.links.length > 0 || editable) && (
        <Links
          item={item}
          conversationId={conversationId}
          editable={editable}
          onAdd={() => setDialog("link")}
        />
      )}
      <Section title="기록">
        <History item={item} />
      </Section>
      {writable && <CommentForm itemId={item.id} />}
      {dialog === "edit" && <ItemDialog boardId={item.boardId} {...dialogProps} />}
      {dialog === "start" && <StartDialog {...dialogProps} />}
      {dialog === "close" && <CloseDialog {...dialogProps} />}
      {dialog === "wait" && <WaitDialog {...dialogProps} />}
      {dialog === "link" && <LinkDialog {...dialogProps} />}
    </article>
  );
}
