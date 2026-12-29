import {
  Button,
  Checkbox,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchInput,
} from "@develma/ui";
import { AtSignIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";

import { FocusFirst } from "@/ui/app-dialog-focus";
import { pickerKeys } from "@/ui/pickerKeys";
import { useAfterClose } from "@/ui/useAfterClose";
import { CANDIDATE_ROW_CLASS, candidateName, MentionCandidateRow } from "./MentionCandidateRow";
import type { MentionCandidate } from "./mentions";

export const PICKER_LABEL = "에이전트 멘션";

const matches = (c: MentionCandidate, q: string) =>
  q === "" || [c.label, c.name, ...c.aliases].some((s) => s.toLowerCase().includes(q));

/**
 * 작성기 도구 줄의 @ 단추(UI 시안 02) — 누르면 검색 칸 + 후보 목록(체크박스, 여러 명) + 「N명 넣기」. 후보는 @ 자동완성과 같은 목록
 * (`candidates` — 작성기가 `mentionCandidates` 와 DM 거르기로 만든 것)이라 서버 규칙과 어긋나지 않는다. 초안에 이미 든 후보
 * (`inDraft`, 멘션 노드 id)는 체크된 채 잠근다. 넣기는 팝오버가 닫히고 초점 되돌리기를 막은 **뒤에** 부른다 — 작성기가 커서 자리에 넣고
 * 초점을 가져간다(바로 부르면 닫히는 팝오버가 초점을 단추로 되돌린다)
 */
export function MentionPicker({
  candidates,
  inDraft,
  onInsert,
}: {
  candidates: readonly MentionCandidate[];
  inDraft: () => ReadonlySet<string>;
  onInsert: (picked: readonly MentionCandidate[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [already, setAlready] = useState<ReadonlySet<string>>(new Set());
  const later = useAfterClose(open);

  const q = query.trim().toLowerCase();
  const shown = candidates.filter((c) => matches(c, q));
  const agents = shown.filter((c) => c.kind === "agent");
  const people = shown.filter((c) => c.kind === "user");
  const chosen = candidates.filter((c) => picked.has(c.id));

  const onOpenChange = (next: boolean) => {
    if (next) {
      setQuery("");
      setPicked(new Set());
      setAlready(inDraft());
    }
    setOpen(next);
  };
  const toggle = (id: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const insert = (picks = chosen) => {
    if (picks.length === 0) return;
    later(() => onInsert(picks));
    setOpen(false);
  };

  // Enter 는 체크한 것을, 없으면 초점이 있는 줄 하나를 — `@` 목록과 같다
  const keys = pickerKeys((row) => {
    const now = row === undefined ? undefined : [...agents, ...people].filter((c) => !already.has(c.id))[row];
    insert(chosen.length === 0 && now ? [now] : chosen);
  });

  const group = (title: string, list: readonly MentionCandidate[]) =>
    list.length > 0 && (
      <div role="group" aria-label={title} className="flex flex-col">
        <p className="px-2 pt-1 pb-0.5 text-xs text-ui-muted" aria-hidden>
          {title}
        </p>
        {list.map((c) => {
          const has = already.has(c.id);
          return (
            <Checkbox
              key={c.id}
              className={cn(CANDIDATE_ROW_CLASS, !has && "hover:bg-ui-hover", !c.enabled && "opacity-50")}
              isSelected={has || picked.has(c.id)}
              isDisabled={has}
              aria-label={candidateName(c, has)}
              onChange={(on) => toggle(c.id, on)}
            >
              <span className="flex min-w-0 items-center gap-2">
                <MentionCandidateRow candidate={c} locked={has} check={null} />
              </span>
            </Checkbox>
          );
        })}
      </div>
    );

  return (
    <Popover isOpen={open} onOpenChange={onOpenChange}>
      <PopoverTrigger>
        <IconButton label={PICKER_LABEL} icon={<AtSignIcon />} className="shrink-0" />
      </PopoverTrigger>
      <PopoverContent
        placement="top start"
        aria-label={PICKER_LABEL}
        className="w-80 max-w-[calc(100vw-2rem)]"
      >
        <div className="flex flex-col gap-2" {...keys}>
          <SearchInput
            className="w-full"
            aria-label="에이전트 검색"
            onClear={() => setQuery("")}
            placeholder="에이전트 검색…"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
            {shown.length === 0 ? (
              <p className="px-2 py-1.5 text-sm text-ui-muted">검색 결과가 없습니다</p>
            ) : (
              <>
                {group("에이전트", agents)}
                {group("사람", people)}
              </>
            )}
          </div>
          <Button size="sm" disabled={chosen.length === 0} onClick={() => insert()}>
            {chosen.length === 0 ? "멘션할 대상을 선택하세요" : `${chosen.length}명 멘션`}
          </Button>
        </div>
        <FocusFirst />
      </PopoverContent>
    </Popover>
  );
}
