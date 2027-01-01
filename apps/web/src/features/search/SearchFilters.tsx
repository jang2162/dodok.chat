import {
  Button,
  DatePicker,
  Field,
  IconButton,
  NativeSelect,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@develma/ui";
import { SlidersHorizontalIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { useChannels } from "@/api/queries";
import { useDms } from "@/features/dms/queries";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import type { SearchFilters } from "./useSearch";

type DateValue = NonNullable<ComponentProps<typeof DatePicker>["value"]>;
/** 고른 필터. 날짜 칸은 글자가 아니라 날짜의 값을 쥔다 */
export type FilterChoice = Pick<SearchFilters, "channelId" | "authorType"> & {
  from: DateValue | null;
  to: DateValue | null;
};
export const NO_FILTERS: FilterChoice = { from: null, to: null };

export const filtersOf = ({ from, to, ...rest }: FilterChoice): SearchFilters => ({
  ...rest,
  from: from?.toString(),
  to: to?.toString(),
});
export const countFilters = (choice: FilterChoice): number =>
  Object.values(filtersOf(choice)).filter((v) => v !== undefined).length;

/** 걸려 있으면 눈에 띄게 */
const ON = { color: "primary", buttonStyle: "solid" } as const;

/** 메시지를 좁히는 조건 — 입력칸 끝의 버튼이 연다 */
export function SearchFilterButton({
  choice,
  onChange,
}: {
  choice: FilterChoice;
  onChange: (next: FilterChoice) => void;
}) {
  const channels = useChannels().data ?? [];
  // 내 DM 도 고를 수 있다 — 이름은 결과 줄과 같은 「DM · <에이전트 이름>」
  const dms = useDms().data ?? [];
  const narrow = useIsNarrow();
  const count = countFilters(choice);
  const set = (patch: Partial<FilterChoice>) => onChange({ ...choice, ...patch });
  const label = count > 0 ? `필터 ${count}개` : "필터";
  return (
    <Popover>
      <PopoverTrigger>
        {narrow ? (
          <IconButton
            size="sm"
            label={label}
            icon={<SlidersHorizontalIcon />}
            {...(count > 0 ? ON : { color: "neutral", buttonStyle: "plain" })}
          />
        ) : (
          <Button size="sm" {...(count > 0 ? ON : { color: "neutral", buttonStyle: "outline" })}>
            <SlidersHorizontalIcon />
            {label}
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent
        placement="bottom end"
        aria-label="메시지 필터"
        className="w-72 max-w-[calc(100vw-2rem)]"
      >
        <div className="flex flex-col gap-3">
          <p className="text-xs text-ui-muted">필터를 적용하면 메시지만 검색합니다.</p>
          <Field label="채널">
            <NativeSelect
              className="w-full"
              value={choice.channelId ?? ""}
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
          </Field>
          <Field label="작성자">
            <NativeSelect
              className="w-full"
              value={choice.authorType ?? ""}
              onChange={(e) =>
                set({ authorType: (e.target.value || undefined) as SearchFilters["authorType"] })
              }
            >
              <option value="">모두</option>
              <option value="user">사람</option>
              <option value="agent">에이전트</option>
              <option value="automation">자동화</option>
            </NativeSelect>
          </Field>
          {/* 날짜 칸은 네이티브가 아니다 — Safari 는 빈 칸에 오늘을 흐리게 그려 기간을 고른 것처럼 보인다 */}
          <Field label="시작 날짜">
            <DatePicker className="w-full" value={choice.from} onChange={(from) => set({ from })} />
          </Field>
          <Field label="끝 날짜">
            <DatePicker className="w-full" value={choice.to} onChange={(to) => set({ to })} />
          </Field>
          <Button
            size="sm"
            color="neutral"
            disabled={count === 0}
            disabledMode="aria"
            onClick={() => onChange(NO_FILTERS)}
          >
            필터 초기화
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
