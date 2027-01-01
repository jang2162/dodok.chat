import { SearchInput } from "@develma/ui";
import { LinkButton } from "@/ui/link-button";
import { Outlet, useRouterState } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { roleAtLeast } from "@dodok/shared";
import { useRole } from "@/api/queries";
import { useIsNarrow } from "@/hooks/useIsNarrow";

import { AttentionNote } from "./ConnectionOverview";
import { ConnectionTreeList } from "./ConnectionTreeList";
import { CONNECTION_DETAIL_SCROLL_ID, ConnectionsContext, type ConnectionsCtx } from "./context";
import { DetailPending } from "./NotFoundDetail";
import { useConnectionTree } from "./useConnectionTree";
import { SETTINGS_PAGE } from "@/features/settings-shell/page";
import { CONNECTION_TAB as BASE, UPDATES_TAB } from "@/features/settings-shell/tabs";

/**
 * 「에이전트와 연결」(연결 탭 통합 스펙 3장) — 목록(트리) + 상세. 넓은 화면은 트리 칸 | 상세(`Outlet`), 좁은 화면은 한 칸씩: 탭 주소 자체는
 * 트리, 상세 주소는 상세만(「← 에이전트와 연결」은 설정 셸 머리가 단다). 트리 머리의 라이브 영역은 늘 두고(Gateway 삭제 같은 알림),
 * 상세가 사라질 때의 초점을 트리의 자리로 돌려준다(`ConnectionsContext`)
 */
export function ConnectionsLayout() {
  const narrow = useIsNarrow();
  const rendered = useRouterState({ select: (s) => s.matches.at(-1)?.pathname });
  const atIndex = rendered === BASE || rendered === `${BASE}/`;
  const atUpdates = rendered === UPDATES_TAB || rendered === `${UPDATES_TAB}/`;
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const focusDetail = useRef(false);
  const [focusTarget, setFocusTarget] = useState<"archived" | "add" | undefined>();
  const ctx = useMemo<ConnectionsCtx>(
    () => ({ announce: setNotice, focusDetail, focusTree: setFocusTarget }),
    [],
  );
  const onNavigate = useCallback(() => {
    focusDetail.current = true;
  }, []);

  const tree = useConnectionTree();
  const archivedToggle = useRef<HTMLButtonElement>(null);
  const addLink = useRef<HTMLAnchorElement>(null);
  // 보관·삭제로 상세가 비면 트리의 자리로 — 그 자리는 트리를 다시 그린 뒤에야 생긴다
  useEffect(() => {
    if (focusTarget === undefined) return;
    const el = focusTarget === "archived" ? archivedToggle.current : addLink.current;
    if (!el) return;
    el.focus();
    setFocusTarget(undefined);
  }, [focusTarget, tree.tree]);

  const list = (
    <div className="flex flex-col gap-4">
      <ListHeader addRef={addLink} query={query} onQuery={setQuery} />
      <p aria-live="polite" className="px-2 text-sm text-ui-muted empty:hidden">
        {notice}
      </p>
      {narrow && atIndex && <AttentionNote />}
      {tree.tree ? (
        <ConnectionTreeList
          tree={tree.tree}
          query={query}
          onNavigate={onNavigate}
          archivedToggleRef={archivedToggle}
        />
      ) : (
        <div className="px-2">
          <DetailPending failed={tree.error} retry={tree.refetch} />
        </div>
      )}
    </div>
  );

  return (
    <ConnectionsContext.Provider value={ctx}>
      {narrow ? (
        <section data-testid="page-connection" className="flex w-full flex-col gap-4 p-4">
          {atIndex ? list : <Outlet />}
        </section>
      ) : (
        <section data-testid="page-connection" className="flex min-h-0 min-w-0 flex-1">
          {/* 「업데이트」 는 메뉴의 다른 탭이다 — 트리를 숨기기만 해 찾던 말과 접은 것을 지킨다 */}
          <div
            data-testid="connection-tree"
            hidden={atUpdates}
            className="w-[300px] shrink-0 overflow-y-auto border-r p-3"
          >
            {list}
          </div>
          <div
            id={CONNECTION_DETAIL_SCROLL_ID}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
          >
            <div className={SETTINGS_PAGE}>
              <Outlet />
            </div>
          </div>
        </section>
      )}
    </ConnectionsContext.Provider>
  );
}

function ListHeader({
  addRef,
  query,
  onQuery,
}: {
  addRef: React.Ref<HTMLAnchorElement>;
  query: string;
  onQuery: (query: string) => void;
}) {
  // 연결 추가는 멤버 누구나 — member 가 만든 Gateway 는 admin 이 승인할 때까지 접속하지 않는다(연결 탭 통합 스펙 5.2·5.4)
  const canAdd = roleAtLeast(useRole(), "member");
  return (
    <header className="flex flex-col gap-2 px-2">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">에이전트와 연결</h1>
        {canAdd && (
          <LinkButton size="sm" ref={addRef} to="/settings/connection/new">
            <PlusIcon />
            연결 추가
          </LinkButton>
        )}
      </div>
      {/* 이름·핸들로 트리를 거른다(연결 재설계 스펙 목표 1) — 찾는 동안은 접힌 연결도 펼친다 */}
      <SearchInput
        aria-label="연결, 에이전트 검색"
        placeholder="연결, 에이전트 검색"
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        className="w-full"
        onClear={() => onQuery("")}
      />
    </header>
  );
}
