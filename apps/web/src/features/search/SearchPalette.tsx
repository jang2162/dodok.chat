import { CommandItem, CommandPalette, CommandSection } from "@develma/ui";
import type { DocumentSummary, FoundConversation, SearchHit } from "@dodok/shared";
import { useNavigate, useParams } from "@tanstack/react-router";
import { ClockIcon, FileTextIcon, MessageSquareTextIcon, TextSearchIcon, UsersIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { ApiRequestError, NetworkError } from "@/api/http";
import { useAgents, useCachedMe, useChannels, usePeople, useRole } from "@/api/queries";
import { useLoadAutomationAuthors } from "@/features/automations/queries";
import { shortTime } from "@/features/board/parts";
import { ChannelIcon, isPrivateChannel } from "@/features/channels/private";
import { useDirects } from "@/features/directs/queries";
import { usePersonDm } from "@/features/directs/usePersonDm";
import { useRecentConversations } from "@/features/home/queries";
import { requestJump } from "@/features/messages/jumpTarget";
import { useAuthors } from "@/features/messages/useAuthors";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { Closed } from "@/ui/closed";
import { IdentityAvatar } from "@/ui/identity-avatar";
import { parkFocus } from "@/ui/parkFocus";
import { toast } from "@/ui/toast";
import { useConversationPlace } from "./conversationNames";
import { MarkedName, Snippet } from "./highlight";
import { type Folk, findChannels, findFolk, type Found, includes } from "./names";
import { SEARCH_DIALOG_ATTR } from "./openSearch";
import { countFilters, filtersOf, NO_FILTERS, SearchFilterButton } from "./SearchFilters";
import {
  SEARCH_DEBOUNCE_MS,
  SEARCH_MIN_CHARS,
  searchLength,
  useDebounced,
  useSearch,
  useTitleSearch,
} from "./useSearch";

/** 검색 실패 한 줄 — 429 는 기다리라고, 그 밖은 원인. 친 글은 그대로 둔다 */
function searchErrorText(what: string, e: unknown): string {
  if (e instanceof ApiRequestError && e.code === "RATE_LIMITED")
    return "검색 요청이 너무 많습니다. 잠시 뒤 다시 시도하세요.";
  const cause = e instanceof NetworkError || e instanceof ApiRequestError ? ` ${e.message}` : "";
  return `${what} 검색하지 못했습니다.${cause}`;
}

const MORE = "더 많은 결과가 있습니다. 자세히 입력하세요.";
const THIS_YEAR = new Intl.DateTimeFormat("ko-KR", {
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const BEFORE = new Intl.DateTimeFormat("ko-KR", { dateStyle: "long" });
/** 전체 기간에서 찾는다 — 올해가 아니면 연도를 적는다 */
const whenOf = (iso: string) => {
  const d = new Date(iso);
  return (d.getFullYear() === new Date().getFullYear() ? THIS_YEAR : BEFORE).format(d);
};
const RECENT_MAX = 8;
const nothing: Found<never> = { data: [], more: false };

/**
 * 찾기 하나로 — 채널, 세션, 사람과 에이전트, 문서, 메시지. `⌘K`/`Ctrl+K` 와 사이드바의 검색 칸이 연다. 채널과 사람은 받아 둔 목록에서 곧바로
 * 찾고, 세션과 문서와 메시지는 서버가 이 사람이 읽을 수 있는 것에서 찾는다. 아무것도 치지 않았으면 최근 대화다. 필터는 메시지의 것이라 하나라도
 * 걸면 메시지만 보인다
 */
export function SearchPalette({
  open,
  onOpenChange,
  onClosed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 창이 사라진 뒤. 연 자리가 없어졌으면 초점은 문서에 있다 */
  onClosed: () => void;
}) {
  const [input, setInput] = useState("");
  const [choice, setChoice] = useState(NO_FILTERS);
  const reset = () => {
    setInput("");
    setChoice(NO_FILTERS);
  };
  // 사라지는 동안 다시 열면 창이 그대로 이어져 「사라진 뒤」 가 오지 않는다
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) reset();
  }
  const text = input.trim();
  const q = useDebounced(text, SEARCH_DEBOUNCE_MS);
  const settling = q !== text;
  const onlyMessages = countFilters(choice) > 0;
  const names = !onlyMessages && text !== "";

  const narrow = useIsNarrow();
  const navigate = useNavigate();
  const here = useParams({ strict: false }) as { conversationId?: string };
  const personDm = usePersonDm();
  const { author } = useAuthors();

  const channels = useChannels().data;
  const people = usePeople().data;
  const agents = useAgents().data;
  const directs = useDirects().data;
  const me = { id: useCachedMe()?.user.id, role: useRole() };
  const recent = useRecentConversations({ enabled: open && text === "" }).data;
  const titles = useTitleSearch(onlyMessages ? "" : q);
  const messages = useSearch(q, filtersOf(choice));
  useLoadAutomationAuthors(messages.hits);

  const foundChannels = names ? findChannels(channels ?? [], text) : nothing;
  const folk = names
    ? findFolk({ people: people ?? [], agents: agents ?? [], directs: directs ?? [], me }, text)
    : nothing;
  // 새 답을 기다리는 동안은 앞의 답에서 지금 글에도 맞는 것만
  const stale = settling || titles.isPlaceholderData;
  const still = <T extends { title: string }>(found: Found<T> | undefined): Found<T> =>
    !names || !found
      ? nothing
      : stale
        ? { data: found.data.filter((x) => includes(x.title, text)), more: false }
        : found;
  const sessions = still(titles.data?.conversations);
  const documents = still(titles.data?.documents);
  const recents =
    !onlyMessages && text === "" ? (recent ?? []).filter((c) => c.id !== here.conversationId) : [];

  const placeOf = useConversationPlace({
    includeArchived: [...sessions.data, ...documents.data, ...messages.hits].some((x) => x.channelArchived),
  });
  const searchesMessages = searchLength(text) >= SEARCH_MIN_CHARS;
  const hits = searchesMessages && messages.enabled ? messages.hits : [];
  const loading =
    text !== "" &&
    ((names && (settling || titles.isFetching)) || (searchesMessages && (settling || messages.isFetching)));

  /** 메시지를 골라 닫았다 — 초점은 도착한 메시지 행이 가져간다(`requestJump` 의 `focus`) */
  const jumped = useRef(false);
  /** 「더 보기」 는 창을 닫지 않는다. ui 의 줄은 고르면 늘 닫는다 */
  const stay = useRef(false);

  const goTo = (c: { channelId: string; id: string }) =>
    void navigate({
      to: "/c/$channelId/s/$conversationId",
      params: { channelId: c.channelId, conversationId: c.id },
    });
  const goToFolk = (f: Folk) => {
    if (f.kind === "agent") void navigate({ to: "/dm/$agentId", params: { agentId: f.id } });
    else if (f.kind === "group") void navigate({ to: "/c/$channelId", params: { channelId: f.id } });
    else personDm.open(f.id, { onError: (message) => toast.error(message) });
  };
  const jump = (hit: SearchHit) => {
    jumped.current = true;
    requestJump(hit, { focus: true });
    const params = { channelId: hit.channelId, conversationId: hit.conversationId };
    if (hit.threadRootId === undefined) void navigate({ to: "/c/$channelId/s/$conversationId", params });
    else
      void navigate({
        to: "/c/$channelId/s/$conversationId/t/$rootId",
        params: { ...params, rootId: hit.threadRootId },
      });
  };

  const shown =
    foundChannels.data.length +
    folk.data.length +
    sessions.data.length +
    documents.data.length +
    recents.length +
    hits.length;
  const errors = [
    names && !settling && titles.isError && searchErrorText("세션과 문서를", titles.error),
    searchesMessages &&
      !settling &&
      messages.isError &&
      !messages.isFetchNextPageError &&
      searchErrorText("메시지를", messages.error),
  ].filter((e) => e !== false);
  const nextFailed = messages.isFetchNextPageError && searchErrorText("메시지를", messages.error);

  return (
    <CommandPalette
      isOpen={open}
      onOpenChange={(next) => {
        if (!next && stay.current) {
          stay.current = false;
          return;
        }
        onOpenChange(next);
      }}
      // 여는 키는 앱 셸이 듣는다 — 다른 창이 떠 있으면 열지 않는다
      shortcut={null}
      filter="none"
      inputValue={input}
      onInputChange={setInput}
      placeholder={narrow ? "검색" : "채널, 세션, 사람, 문서, 메시지 검색"}
      isLoading={loading}
      emptyState={
        errors.length > 0
          ? null
          : text === ""
            ? onlyMessages
              ? "필터에 맞는 메시지를 검색합니다. 검색어를 입력하세요."
              : "채널, 세션, 사람, 문서, 메시지를 검색합니다."
            : searchesMessages
              ? "검색 결과가 없습니다"
              : onlyMessages
                ? "2글자 이상 입력하세요"
                : "검색 결과가 없습니다. 메시지는 2글자부터 검색합니다."
      }
      inputEnd={
        <span className="contents" {...{ [SEARCH_DIALOG_ATTR]: "" }}>
          <SearchFilterButton choice={choice} onChange={setChoice} />
          <span role="status" className="sr-only">
            {text !== "" && !loading && errors.length === 0 && `검색 결과 ${shown}개`}
          </span>
          {/* 줄에도 적지만 고를 수 없는 줄이라 읽히지 않는다 */}
          <span role="alert" className="sr-only">
            {[...errors, ...(nextFailed ? [nextFailed] : [])].join(" ")}
          </span>
          <Closed
            run={() => {
              reset();
              // 창이 사라지는 사이 행이 이미 초점을 받았으면 두고 간다
              if (jumped.current && !document.activeElement?.closest("[data-index]")) parkFocus();
              jumped.current = false;
              onClosed();
            }}
          />
        </span>
      }
    >
      {recents.length > 0 && (
        <CommandSection label="최근 대화">
          {recents.slice(0, RECENT_MAX).map((c) => {
            const { title, place } = placeOf(c);
            return (
              <CommandItem
                key={c.id}
                id={`recent:${c.id}`}
                icon={<ClockIcon />}
                end={`${place} · ${shortTime(c.lastMessageAt)}`}
                onAction={() => goTo(c)}
              >
                {title}
              </CommandItem>
            );
          })}
        </CommandSection>
      )}
      {foundChannels.data.length > 0 && (
        <CommandSection label={<Heading note={foundChannels.more && MORE}>채널</Heading>}>
          {foundChannels.data.map((c) => (
            <CommandItem
              key={c.id}
              id={`channel:${c.id}`}
              icon={<ChannelIcon channel={c} className="size-4" />}
              end={c.topic}
              onAction={() => void navigate({ to: "/c/$channelId", params: { channelId: c.id } })}
            >
              <MarkedName name={c.name} text={text.replace(/^#/, "")} />
              {isPrivateChannel(c) && <span className="sr-only"> (비공개 채널)</span>}
            </CommandItem>
          ))}
        </CommandSection>
      )}
      {sessions.data.length > 0 && (
        <CommandSection label={<Heading note={sessions.more && MORE}>세션</Heading>}>
          {sessions.data.map((c) => (
            <CommandItem
              key={c.id}
              id={`session:${c.id}`}
              icon={<MessageSquareTextIcon />}
              end={[placeOf(c).place, ...stateOf(c), shortTime(c.activeAt)].join(" · ")}
              onAction={() => goTo(c)}
            >
              <MarkedName name={placeOf(c).title} text={text} />
            </CommandItem>
          ))}
        </CommandSection>
      )}
      {folk.data.length > 0 && (
        <CommandSection label={<Heading note={folk.more && MORE}>사람과 에이전트</Heading>}>
          {folk.data.map((f) => (
            <CommandItem
              key={f.id}
              id={`folk:${f.id}`}
              icon={f.kind === "group" ? <UsersIcon /> : <IdentityAvatar {...f} size={24} />}
              end={f.kind === "group" ? "그룹 DM" : `@${f.handle}`}
              onAction={() => goToFolk(f)}
            >
              <MarkedName name={f.name} text={text.replace(/^@/, "")} />
            </CommandItem>
          ))}
        </CommandSection>
      )}
      {documents.data.length > 0 && (
        <CommandSection label={<Heading note={documents.more && MORE}>문서</Heading>}>
          {documents.data.map((d) => (
            <CommandItem
              key={d.id}
              id={`document:${d.id}`}
              icon={<FileTextIcon />}
              end={documentEnd(d, placeOf({ channelId: d.channelId, title: d.conversationTitle }).place)}
              onAction={() => void navigate({ to: "/d/$documentId", params: { documentId: d.id } })}
            >
              <MarkedName name={d.title} text={text} />
            </CommandItem>
          ))}
        </CommandSection>
      )}
      {hits.length > 0 && (
        <CommandSection
          label={
            <Heading note={messages.limited && "두 글자 검색은 최근 90일에서 50개까지 표시합니다"}>
              메시지
            </Heading>
          }
        >
          {hits.map((hit) => {
            const { title, place } = placeOf({ channelId: hit.channelId, title: hit.conversationTitle });
            return (
              <CommandItem
                key={hit.messageId}
                id={`message:${hit.messageId}`}
                icon={<TextSearchIcon />}
                // 앞의 글로 찾은 것이다 — 새 답이 오기 전에 Enter 로 엉뚱한 글에 가지 않게
                isDisabled={settling}
                description={[
                  place,
                  title,
                  author(hit).name,
                  whenOf(hit.createdAt),
                  hit.channelArchived && "보관됨",
                  hit.threadRootId !== undefined && "스레드 답글",
                ]
                  .filter(Boolean)
                  .join(" · ")}
                onAction={() => jump(hit)}
              >
                <Snippet text={hit.snippet} />
              </CommandItem>
            );
          })}
          {!messages.limited && messages.hasNextPage && (
            <CommandItem
              id="more"
              isDisabled={settling || messages.isFetchingNextPage}
              onAction={() => {
                stay.current = true;
                void messages.fetchNextPage();
              }}
            >
              메시지 더 보기
            </CommandItem>
          )}
          {nextFailed && (
            <CommandItem id="more-error" isDisabled color="danger" onAction={() => {}}>
              {nextFailed}
            </CommandItem>
          )}
        </CommandSection>
      )}
      {errors.map((e) => (
        <CommandItem key={e} id={`error:${e}`} isDisabled color="danger" onAction={() => {}}>
          {e}
        </CommandItem>
      ))}
    </CommandPalette>
  );
}

const stateOf = (c: FoundConversation): string[] => [
  ...(c.subsession ? ["서브세션"] : []),
  ...(c.channelArchived ? ["보관됨"] : c.closed ? ["닫힘"] : []),
];

const documentEnd = (d: DocumentSummary, place: string): string =>
  [place, d.channelArchived && "보관됨", shortTime(d.updatedAt)].filter(Boolean).join(" · ");

/** 묶음의 이름과 그 옆의 안내 */
function Heading({ children, note }: { children: string; note: ReactNode }) {
  return (
    <>
      {children}
      {note && <span className="ml-2 font-normal">{note}</span>}
    </>
  );
}
