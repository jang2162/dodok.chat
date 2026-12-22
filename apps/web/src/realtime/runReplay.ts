import type { RunEvent, RunState } from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import { fetchMainRunEvents, fetchRunEvents, qk } from "@/api/queries";
import { mergeRunEvents } from "@/features/activity/timeline";
import { useRunStore } from "@/features/runs/runStore";
import { emitAck, type WireSocket } from "./wire";

/** REST 재생 한 번의 시간 제한 — 매달리면 그동안의 실시간 이벤트가 버퍼에 갇힌다. ack 의 기본 제한과 같다 */
const REPLAY_TIMEOUT_MS = 10_000;

/**
 * 열린 화면(활동 카드의 타임라인·서브에이전트 패널)이 보고 있는 런의 놓친 이벤트를 메운다. 그 화면은 런 스토어가 아니라 이벤트 쿼리와
 * 소켓을 보므로, 스토어의 이어 받기만으로는 빈 자리가 남는다. 받아 둔 마지막 seq 뒤를 받아 캐시에 잇는다 — 그 뒤에 실시간으로 온 것과
 * 겹쳐도 화면이 seq 로 한 번만 센다. 보는 화면이 없으면 부르지 않는다(다시 열 때 처음부터 받는다)
 */
export async function catchUpWatched(qc: QueryClient, runId: string): Promise<void> {
  const key = qk.runEvents(runId);
  const query = qc.getQueryCache().find<RunEvent[]>({ queryKey: key, exact: true });
  if (!query?.isActive()) return;
  const refetch = () => qc.invalidateQueries({ queryKey: key, exact: true });
  const cached = query.state.data;
  // 받는 중인 응답은 놓친 것보다 먼저 읽은 것일 수 있다 — 새로 받는다
  if (cached === undefined || query.state.fetchStatus !== "idle") return refetch();
  try {
    const events = await fetchRunEvents(runId, cached.at(-1)?.seq ?? 0);
    qc.setQueryData<RunEvent[]>(key, (prev) => prev && [...mergeRunEvents(prev, events)]);
  } catch {
    await refetch();
  }
}

/** 다시 붙은 뒤 — 보고 있는 런 모두. 끝난 런의 백그라운드 서브에이전트 활동은 구독 응답의 재생에 들지 않는다 */
export async function catchUpAllWatched(qc: QueryClient): Promise<void> {
  const watched = qc
    .getQueryCache()
    .findAll({ predicate: ({ queryKey: k }) => k[0] === "runs" && k[2] === "events", type: "active" });
  await Promise.all(watched.map((q) => catchUpWatched(qc, String(q.queryKey[1]))));
}

export type RunReplay = ReturnType<typeof createRunReplay>;

/**
 * 런 이벤트 재생과 실시간 `run.event` 의 경합을 맡는다(web-t3 리뷰 Ruling).
 * 재생을 기다리는 동안 그 런의 실시간 이벤트는 버퍼에 모았다가, 재생을 반영한 뒤 seq 순으로 `applyEvent` 에 흘린다 —
 * 런 스토어는 지난 seq 를 버리므로 먼저 온 큰 seq 가 뒤늦은 재생의 본 답을 밀어내지 않게. 겹친 이벤트는 한 번만 남는다.
 *
 * 재생은 서브에이전트 안의 활동을 뺀 REST 로 받는다 — 서브에이전트 셋이 상한(2,000개)까지 간 런은 소켓 재생이 2~8MB 다.
 * 버블은 그 활동을 쓰지 않고, 여는 화면은 따로 처음부터 받는다(`useRunEvents`). REST 가 실패하면 소켓 재생으로 물러난다
 */
export function createRunReplay(socket: WireSocket) {
  const held = new Map<string, { holders: number; events: RunEvent[] }>();
  /** 런마다 마지막으로 시작한 처음 재생 — 채널을 나갔다 들어온 사이 늦게 온 옛 응답이 새 것을 덮지 않게 */
  const started = new Map<string, symbol>();

  function hold(runId: string): void {
    const h = held.get(runId) ?? { holders: 0, events: [] };
    h.holders += 1;
    held.set(runId, h);
  }
  function release(runId: string): void {
    const h = held.get(runId);
    if (!h || --h.holders > 0) return;
    held.delete(runId);
    const { applyEvent } = useRunStore.getState();
    for (const e of h.events.sort((a, b) => a.seq - b.seq)) applyEvent(e);
  }
  async function fetchAfter(runId: string, afterSeq: number): Promise<RunEvent[]> {
    try {
      return await fetchMainRunEvents(runId, afterSeq, AbortSignal.timeout(REPLAY_TIMEOUT_MS));
    } catch (e) {
      // 끊긴 소켓의 ack 은 시간 초과까지 매달린다 — 다시 붙으면 구독이 처음부터 다시 재생한다
      if (!socket.connected) throw e;
      return (await emitAck(socket, "run.events.replay", { runId, afterSeq })).events;
    }
  }

  return {
    /** 입장 때 activeRuns: 처음부터 받아 `applyReplay` 로 새로 쌓는다. 실패하면 모아 둔 것만 흘린다 */
    async fromStart(run: RunState): Promise<void> {
      const mine = Symbol(run.id);
      started.set(run.id, mine);
      hold(run.id);
      try {
        const events = await fetchAfter(run.id, 0);
        const store = useRunStore.getState();
        // 받는 사이의 `run.state` 가 더 새것이다. 그사이 끝나 내린 런이면 되살리지 않는다
        const now = store.runs[run.id]?.state;
        if (now && started.get(run.id) === mine) store.applyReplay({ ...run, ...now }, events);
      } catch {
        // 재생 실패는 버블 텍스트가 비는 것뿐 — 모아 둔 것과 다음 델타부터 쌓인다
      } finally {
        if (started.get(run.id) === mine) started.delete(run.id);
        release(run.id);
      }
    },

    /**
     * `run.state { resync: true }`: 가진 것 뒤(afterSeq = lastEventSeq)를 받아 이벤트마다 `applyEvent` 로 잇는다 —
     * `applyReplay` 는 처음부터 새로 쌓아 앞 텍스트를 잃는다(web-t3 보고). 부르기 전에 `applyState(run)` 이 되어 있어야 한다
     */
    async resync(run: RunState): Promise<void> {
      const afterSeq = useRunStore.getState().runs[run.id]?.lastEventSeq ?? 0;
      hold(run.id);
      try {
        const events = await fetchAfter(run.id, afterSeq);
        const { applyEvent } = useRunStore.getState();
        for (const e of events) applyEvent(e);
      } catch {
        // 이어 받기 실패 — 다음 델타부터 쌓인다
      } finally {
        release(run.id);
      }
    },

    /** 실시간 `run.event`. 재생 중인 런이면 모으고, 아니면 곧바로 반영한다 */
    live(event: RunEvent): void {
      const h = held.get(event.runId);
      if (h) h.events.push(event);
      else useRunStore.getState().applyEvent(event);
    },
  };
}
