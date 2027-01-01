import { Button } from "@develma/ui";
import type { Channel } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import { useRef } from "react";
import { qk, useArchivedChannels, useCanManage } from "@/api/queries";
import { useUnarchiveChannel } from "@/features/channels/mutations";
import { HideAllButton, HideButton, useHideFocus } from "@/features/hide/HideButton";
import { useHide } from "@/features/hide/useHide";
import { ChannelIcon, isPrivateChannel } from "@/features/channels/private";
import { AbandonedChannels, MarkedChannels } from "@/features/channels/PrivateLists";
import { SETTINGS_PAGE } from "./page";

const DAY = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium" });

/** 최근 보관한 것부터 — 서버는 만든 순서로 준다 */
const byArchivedDesc = (a: Channel, b: Channel) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? "");

/**
 * 「설정 → 보관한 채널」(`/settings/channels`, 채널 보관 스펙 「웹」 절) — 누구나 보는 보관한 채널 목록(이름·보관한 날·채널 열기).
 * admin 이상은 줄마다 「보관 해제」. 해제하면 응답이 캐시를 옮겨(`applyChannel`) 그 줄은 빠지고 사이드바에 돌아온다.
 * 맨 위에는 어느 쪽인지 고를 채널과(만든 사람·관리자), 참여자가 없는 비공개 채널(관리자)이 있을 때만 나온다.
 * admin 이상은 줄마다 「삭제」·머리에 「모두 삭제」(비활성 항목 숨김 스펙 4.4) — 지운 채널은 링크·검색으로도 열 수 없어 한 건도 확인한다
 */
export function ChannelsPage() {
  const archived = useArchivedChannels();
  const canManage = useCanManage();
  const rows = archived.data ? [...archived.data].sort(byArchivedDesc) : undefined;
  const heading = useRef<HTMLHeadingElement>(null);
  const allButton = useRef<HTMLButtonElement>(null);
  const focus = useHideFocus(
    () => allButton.current,
    () => heading.current,
  );
  const hiding = useHide({
    one: (id) => `/channels/${id}/hide`,
    all: "/channels/hide-inactive",
    apply: (qc, ids) =>
      qc.setQueryData<Channel[]>(qk.archivedChannels, (list) => list?.filter((c) => !ids.includes(c.id))),
    invalidate: [qk.archivedChannels],
  });
  const ids = rows?.map((c) => c.id) ?? [];
  return (
    <section data-testid="page-channels" className={SETTINGS_PAGE}>
      <header className="flex flex-col gap-1">
        <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold outline-none">
          보관한 채널
        </h1>
      </header>
      <MarkedChannels />
      {canManage && <AbandonedChannels />}
      {!rows ? (
        archived.isError ? (
          <div className="flex items-center gap-2 text-sm text-ui-muted">
            <span>목록을 불러오지 못했습니다</span>
            <Button
              size="sm"
              color="neutral"
              disabled={archived.isFetching}
              onClick={() => void archived.refetch()}
            >
              다시 시도
            </Button>
          </div>
        ) : (
          <p role="status" className="text-sm text-ui-muted">
            불러오는 중…
          </p>
        )
      ) : rows.length === 0 ? (
        <p className="text-sm text-ui-muted">보관된 채널이 없습니다</p>
      ) : (
        <div className="flex flex-col gap-2">
          {canManage && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm text-ui-muted">보관된 채널 {rows.length}</span>
              <HideAllButton
                count={rows.length}
                buttonRef={allButton}
                pending={hiding.pending}
                confirm={{
                  title: "보관된 채널을 모두 삭제할까요?",
                  description: `채널 ${rows.length}개를 링크나 검색으로도 열 수 없게 되며 되돌릴 수 없습니다.`,
                  verb: "삭제",
                }}
                onHideAll={() => hiding.hideAll(ids, () => focus.moveToHead(ids))}
              />
            </div>
          )}
          <ul
            aria-label="보관된 채널"
            className="flex flex-col [&>*:nth-last-child(n+2)]:border-b rounded-ui border"
          >
            {rows.map((channel) => (
              <ArchivedRow
                key={channel.id}
                channel={channel}
                canManage={canManage}
                hidePending={hiding.pending}
                hideRef={focus.register(channel.id)}
                onHide={() => hiding.hide(channel.id, () => focus.moveAfter(channel.id, ids))}
              />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function ArchivedRow({
  channel,
  canManage,
  hidePending,
  hideRef,
  onHide,
}: {
  channel: Channel;
  canManage: boolean;
  hidePending: boolean;
  hideRef: (el: HTMLButtonElement | null) => void;
  onHide: () => void;
}) {
  const unarchive = useUnarchiveChannel(channel.id);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
      <div className="flex min-w-0 flex-1 flex-col">
        <Link
          to="/c/$channelId"
          params={{ channelId: channel.id }}
          className="truncate text-sm font-medium hover:underline"
        >
          {isPrivateChannel(channel) ? (
            <span className="flex items-center gap-1">
              <ChannelIcon channel={channel} className="size-3.5 shrink-0 opacity-60" />
              {channel.name}
            </span>
          ) : (
            `#${channel.name}`
          )}
        </Link>
        {channel.archivedAt && (
          <span className="text-xs text-ui-muted">
            <time dateTime={channel.archivedAt}>{DAY.format(new Date(channel.archivedAt))}</time> 보관
          </span>
        )}
      </div>
      {canManage && (
        <Button
          size="sm"
          color="neutral"
          aria-label={`#${channel.name} 보관 해제`}
          disabled={unarchive.isPending}
          onClick={() => void unarchive.run()}
        >
          보관 해제
        </Button>
      )}
      {canManage && (
        <HideButton
          name={`#${channel.name}`}
          pending={hidePending}
          buttonRef={hideRef}
          confirm={{
            title: `#${channel.name} 채널을 삭제할까요?`,
            description: `링크나 검색으로도 열 수 없게 되며 되돌릴 수 없습니다.`,
            verb: "삭제",
          }}
          onHide={onHide}
        />
      )}
    </li>
  );
}
