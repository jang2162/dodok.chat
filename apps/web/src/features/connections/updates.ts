import {
  type ConnectionUpdate,
  type UpdateRef,
  type UpdatesBody,
  UpdatesResponse,
  UpdatesStarted,
  roleAtLeast,
} from "@dodok/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { api } from "@/api/http";
import { qk } from "@/api/queries";
import { canManageConnection, useViewer } from "./permissions";
import { useConnectionList } from "./queries";

// 업데이트 한꺼번에(작은 개선 셋 스펙 2장) — 무엇을 할 수 있는지와 왜 기다리는지는 서버가 정한다(connections/updates.routes.ts)

export const updateKey = ({ kind, id }: UpdateRef) => `${kind}:${id}`;
/** 진행 중에 다시 받는 간격 — 상한이 지난 것은 wire 로 오지 않는다 */
const POLL_MS = 3_000;

export const isMoving = (item: ConnectionUpdate) => item.queued !== null || item.update?.state === "updating";

/** 업데이트할 수 있는 연결이 있는가 — admin 이상이거나 내 연결이 있다 */
export function useCanUpdate(): boolean {
  const { role, meId } = useViewer();
  const list = useConnectionList().data;
  const mine = [...(list?.gateways ?? []), ...(list?.runners ?? [])].some(
    (c) => meId !== null && c.owner?.id === meId,
  );
  return roleAtLeast(role, "admin") || mine;
}

/** 업데이트할 연결 — 관리하는 연결이 없는 멤버는 부르지 않는다. 옛 서버면 없다 */
export function useUpdates() {
  const enabled = useCanUpdate();
  return useQuery({
    queryKey: qk.updates,
    queryFn: async () => UpdatesResponse.parse(await api<unknown>("GET", "/updates")),
    enabled,
    retry: false,
    meta: { silent: true },
    refetchInterval: (query) => (query.state.data?.items.some(isMoving) ? POLL_MS : false),
  });
}

/** 하나의 지금 상태 — 상세 화면의 대기 줄 */
export const useConnectionUpdate = (ref: UpdateRef): ConnectionUpdate | undefined =>
  useUpdates().data?.items.find((item) => updateKey(item) === updateKey(ref));

/**
 * 이 화면에서 시작한 묶음 — 끝난 연결은 서버의 목록에서 빠지므로 「완료」 를 보이려고 이름과 버전을 쥔다. 새로 고치면 잊는다(줄과 진행은
 * 서버에 남는다)
 */
export const useUpdateBatch = create<{
  items: readonly ConnectionUpdate[];
  add(items: readonly ConnectionUpdate[]): void;
  clear(): void;
}>()((set) => ({
  items: [],
  add: (added) =>
    set((s) => {
      const keys = new Set(added.map(updateKey));
      return { items: [...s.items.filter((i) => !keys.has(updateKey(i))), ...added] };
    }),
  clear: () => set({ items: [] }),
}));

export type UpdateGroups = {
  /** 줄에 있거나, 진행 중이거나, 실패했거나, 응답이 없다 */
  progress: ConnectionUpdate[];
  /** 이 화면에서 시작해 끝난 것 */
  done: ConnectionUpdate[];
  ready: ConnectionUpdate[];
  manual: ConnectionUpdate[];
  offline: ConnectionUpdate[];
};

/** 화면의 묶음 — 진행이 있는 것은 끊겨 있어도 진행 쪽이다(업데이트하는 동안에는 늘 끊긴다) */
export function groupUpdates(
  items: readonly ConnectionUpdate[],
  batch: readonly ConnectionUpdate[],
  /** 지금도 쓰는 연결인가 — 그사이 폐기했거나 꺼 두었으면 목록에서 빠져도 끝난 것이 아니다 */
  inUse: (ref: UpdateRef) => boolean = () => true,
): UpdateGroups {
  const progress = items.filter((i) => i.queued !== null || i.update !== null);
  const rest = items.filter((i) => i.queued === null && i.update === null);
  const listed = new Set(items.map(updateKey));
  return {
    progress,
    done: batch.filter((i) => !listed.has(updateKey(i)) && inUse(i)),
    ready: rest.filter((i) => i.state === "ready"),
    manual: rest.filter((i) => i.state === "manual"),
    offline: rest.filter((i) => i.state === "offline"),
  };
}

/** 줄에서 기다리는 까닭 */
export function queuedNote(item: ConnectionUpdate): string | undefined {
  switch (item.queued?.waiting) {
    case "halted":
      return "응답이 없는 연결이 있어 멈췄습니다";
    case "offline":
      return "다시 연결되면 시작합니다";
    case "runs":
      return `${item.activeRuns > 0 ? `실행 ${item.activeRuns}개가` : "실행이"} 끝나면 시작합니다${item.queued.pausing ? ". 그동안 새 실행은 기다립니다" : ""}`;
    case "turn":
      return "다른 업데이트가 끝나면 시작합니다";
    default:
      return undefined;
  }
}

function useRefresh() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: qk.updates });
    void qc.invalidateQueries({ queryKey: qk.runners() });
  };
}
const refs = (items: readonly UpdateRef[]): UpdatesBody => ({
  items: items.map(({ kind, id }) => ({ kind, id })),
});

export function useStartUpdates() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: async (items: readonly ConnectionUpdate[]) =>
      UpdatesStarted.parse(await api<unknown>("POST", "/updates", refs(items))),
    onSuccess: ({ refused }, items) => {
      const no = new Set(refused.map(updateKey));
      useUpdateBatch.getState().add(items.filter((i) => !no.has(updateKey(i))));
    },
    onSettled: refresh,
  });
}

/** 「계속」 — 응답이 없어 멈춘 나머지 */
export function useResumeUpdates() {
  return useMutation({
    mutationFn: (items: readonly UpdateRef[]) => api<void>("POST", "/updates/resume", refs(items)),
    onSettled: useRefresh(),
  });
}

export function useCancelUpdates() {
  return useMutation({
    mutationFn: async (items: readonly UpdateRef[]) => {
      // 그사이 나간 것은 404 다 — 나머지는 취소한다
      const results = await Promise.allSettled(
        items.map(({ kind, id }) => api<void>("DELETE", `/updates/${kind}/${id}`)),
      );
      if (items.length === 1 && results[0]?.status === "rejected") throw results[0].reason;
    },
    onSettled: useRefresh(),
  });
}

const NO_ITEMS: ConnectionUpdate[] = [];

/** 업데이트 화면과 설정 메뉴가 함께 보는 묶음 */
export function useUpdateGroups() {
  const updates = useUpdates();
  const batch = useUpdateBatch((s) => s.items);
  const list = useConnectionList().data;
  const { role, meId } = useViewer();
  const items = updates.data?.items ?? NO_ITEMS;
  const inUse = ({ kind, id }: UpdateRef) => {
    if (!list) return true;
    const found =
      kind === "runner"
        ? list.runners.find((r) => r.id === id && !r.revoked)
        : list.gateways.find((g) => g.id === id && g.enabled && g.approved);
    return found !== undefined && canManageConnection(role, meId, found.owner?.id ?? null);
  };
  return { updates, groups: groupUpdates(items, batch, inUse) };
}
