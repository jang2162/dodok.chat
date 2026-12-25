import { DatePicker, IconButton, NativeSelect, SearchInput } from "@develma/ui";
import type { SearchHit } from "@dodok/shared";
import { useNavigate } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { useChannels } from "@/api/queries";
import { useDms } from "@/features/dms/queries";
import { requestJump } from "@/features/messages/jumpTarget";

import { SEARCH_DIALOG_ATTR } from "./openSearch";
import { SearchResults } from "./SearchResults";
import { SEARCH_MIN_CHARS, type SearchFilters, searchLength, useSearch } from "./useSearch";
import { parkFocus } from "@/ui/parkFocus";
import { AppDialog } from "@/ui/app-dialog";

/**
 * 검색 대화상자(스레드·검색 스펙 5.4) — `⌘K`/`Ctrl+K`·사이드바 검색 칸이 연다. 넓은 화면은 가운데 대화상자, 좁은 화면(390px 등)은
 * 전체 시트. 안은 매번 새로 그린다(닫으면 검색어·필터를 버린다)
 */
export function SearchDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  /** 결과를 골라 닫았다 — 초점은 도착한 메시지 행이 가져간다(`requestJump` 의 `focus`) */
  const picked = useRef(false);
  const body = (
    <SearchPanel
      onDone={() => {
        picked.current = true;
        onOpenChange(false);
      }}
    />
  );
  useEffect(() => {
    if (open) picked.current = false;
  }, [open]);
  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      title="검색"
      size="xl"
      // 결과를 골라 닫았으면 연 자리(작성기 등)로 돌아가지 않는다 — 도착한 메시지 행이 초점을 가져간다
      onClosed={() => {
        // 창이 사라지는 사이 행이 이미 초점을 받았으면 두고 간다
        if (picked.current && !document.activeElement?.closest("[data-index]")) parkFocus();
      }}
    >
      {body}
    </AppDialog>
  );
}

type DateValue = NonNullable<ComponentProps<typeof DatePicker>["value"]>;

/** 검색어·필터·결과. 결과를 누르면 그 자리로 가며(`requestJump` → 목록이 around 로 받는다) 대화상자를 닫는다 */
function SearchPanel({ onDone }: { onDone: () => void }) {
  const [input, setInput] = useState("");
  const [choice, setChoice] = useState<Omit<SearchFilters, "from" | "to">>({});
  // 날짜 칸은 네이티브(`type="date"`)가 아니다 — Safari 는 빈 칸에 오늘을 흐리게 그려 기간을 고른 것처럼 보인다
  const [from, setFrom] = useState<DateValue | null>(null);
  const [to, setTo] = useState<DateValue | null>(null);
  const range = useRef<HTMLDivElement>(null);
  const filters: SearchFilters = { ...choice, from: from?.toString(), to: to?.toString() };
  const search = useSearch(input, filters);
  const channels = useChannels().data ?? [];
  // 내 DM 도 거를 수 있게 — 이름은 결과 줄(SearchResults)과 같은 「DM · <에이전트 이름>」
  const dms = useDms().data ?? [];
  const navigate = useNavigate();
  const set = (patch: typeof choice) => setChoice((f) => ({ ...f, ...patch }));
  // 짧으면 옛 결과를 곧바로 숨긴다 — 결과는 디바운스된 검색어로 그리므로 기다리면 안내와 옛 결과가 겹친다
  const tooShort = searchLength(input) < SEARCH_MIN_CHARS;
  const short = input.trim() !== "" && tooShort;

  const pick = (hit: SearchHit) => {
    requestJump(hit, { focus: true });
    onDone();
    const params = { channelId: hit.channelId, conversationId: hit.conversationId };
    if (hit.threadRootId === undefined) void navigate({ to: "/c/$channelId/s/$conversationId", params });
    else
      void navigate({
        to: "/c/$channelId/s/$conversationId/t/$rootId",
        params: { ...params, rootId: hit.threadRootId },
      });
  };

  return (
    <div className="flex flex-col gap-3" {...{ [SEARCH_DIALOG_ATTR]: "" }}>
      <SearchInput
        className="w-full"
        aria-label="검색어"
        placeholder="메시지 검색"
        maxLength={200}
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onClear={() => setInput("")}
      />
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          aria-label="채널"
          value={filters.channelId ?? ""}
          onChange={(e) => set({ channelId: e.target.value || undefined })}
        >
          <option value="">모든 채널</option>
          {channels.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
          {dms.map((d) => (
            <option key={d.channel.id} value={d.channel.id}>
              {`DM · ${d.agent.name}`}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="작성자"
          value={filters.authorType ?? ""}
          onChange={(e) => set({ authorType: (e.target.value || undefined) as SearchFilters["authorType"] })}
        >
          <option value="">모두</option>
          <option value="user">사람</option>
          <option value="agent">에이전트</option>
          <option value="automation">자동화</option>
        </NativeSelect>
        <div ref={range} className="flex flex-wrap items-center gap-2">
          <DatePicker aria-label="시작 날짜" value={from} onChange={setFrom} />
          <span aria-hidden>~</span>
          <DatePicker aria-label="끝 날짜" value={to} onChange={setTo} />
          {/* 날짜 칸은 일부만 지우면 앞의 날짜가 남고 달력에도 지우는 단추가 없다 */}
          {(from ?? to) !== null && (
            <IconButton
              label="기간 지우기"
              icon={<XIcon />}
              buttonStyle="plain"
              onClick={() => {
                setFrom(null);
                setTo(null);
                // 누른 단추가 사라진다
                range.current?.querySelector<HTMLElement>('[role="spinbutton"]')?.focus();
              }}
            />
          )}
        </div>
      </div>
      <div className="-mx-2">
        {short && <p className="px-2 py-1 text-sm text-ui-muted">2글자 이상 입력하세요</p>}
        {!tooShort && <SearchResults search={search} onPick={pick} />}
      </div>
    </div>
  );
}
