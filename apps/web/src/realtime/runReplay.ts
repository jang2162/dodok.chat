import type { RunEvent, RunState } from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import { fetchMainRunEvents, fetchRunEvents, qk, refetchLatest } from "@/api/queries";
import { mergeRunEvents, withoutText } from "@/features/activity/timeline";
import { useRunStore } from "@/features/runs/runStore";
import { emitAck, type WireSocket } from "./wire";

/** REST 재생 한 번의 시간 제한 — 매달리면 그동안의 실시간 이벤트가 버퍼에 갇힌다. ack 의 기본 제한과 같다 */
const REPLAY_TIMEOUT_MS = 10_000;

/** 화면이 보는 쿼리마다 진행 중인 이어 받기 하나 — 새 이어 받기는 더 뒤까지 받으므로 앞 것을 끊는다 */
const catchingUp = new WeakMap<object, AbortController>();

const findRunEvents = (qc: QueryClient, runId: string) =>
  qc.getQueryCache().find<RunEvent[]>({ queryKey: qk.runEvents(runId), exact: true });

/**
 * 열린 화면(활동 카드의 타임라인·서브에이전트 패널)이 보고 있는 런의 놓친 이벤트를 메운다. 그 화면은 런 스토어가 아니라 이벤트 쿼리와
 * 소켓을 보므로, 스토어의 이어 받기만으로는 빈 자리가 남는다. 받아 둔 마지막 seq 뒤를 받아 캐시에 잇는다 — 그 뒤에 실시간으로 온 것과
 * 겹쳐도 화면이 seq 로 한 번만 센다. 보는 화면이 없으면 부르지 않는다(다시 열 때 처음부터 받는다)
 */
export async function catchUpWatched(qc: QueryClient, runId: string): Promise<void> {
  const query = findRunEvents(qc, runId);
  if (!query?.isActive()) return;
  const { queryKey } = query;
  const refetch = () => refetchLatest(qc, { queryKey, exact: true });
  const cached = query.state.data;
  // 받는 중인 응답은 놓친 것보다 먼저 읽은 것일 수 있다 — 새로 받는다
  if (cached === undefined || query.state.fetchStatus !== "idle") return refetch();
  const mine = new AbortController();
  catchingUp.get(query)?.abort();
  catchingUp.set(query, mine);
  try {
    const events = await fetchRunEvents(runId, cached.at(-1)?.seq ?? 0, mine.signal);
    // 늘 것이 없으면 캐시를 건드리지 않는다 — 화면이 다시 그려지지 않게
    if (mine.signal.aborted || events.length === 0) return;
    qc.setQueryData<RunEvent[]>(queryKey, (prev) => prev && [...mergeRunEvents(prev, events)]);
  } catch {
    if (!mine.signal.aborted) refetch();
  } finally {
    if (catchingUp.get(query) === mine) catchingUp.delete(query);
  }
}

/** 채널 룸에 들어간 뒤(구독 ack) — 보고 있는 런 모두. 끝난 런의 백그라운드 서브에이전트 활동은 구독 응답의 재생에 들지 않는다 */
export async function catchUpAllWatched(qc: QueryClient): Promise<void> {
  const watched = qc
    .getQueryCache()
    .findAll({ predicate: ({ queryKey: k }) => k[0] === "runs" && k[2] === "events", type: "active" });
  await Promise.all(watched.map((q) => catchUpWatched(qc, String(q.queryKey[1]))));
}

/**
 * 그 런의 답이 지워졌다 — 받아 둔 기록에 글이 있으면 버리고 처음부터 다시 받는다. 새로 안 지움(`fresh`)이면 받는 중인 것도 버린다:
 * 지우기 전에 읽은 것일 수 있다
 */
function reloadWatched(qc: QueryClient, runId: string, fresh: boolean): void {
  const query = findRunEvents(qc, runId);
  if (!query) return;
  const { data, fetchStatus } = query.state;
  const holdsText = data !== undefined && withoutText(data) !== data;
  const reading = fetchStatus !== "idle" || catchingUp.has(query);
  if (!holdsText && !(fresh && reading)) return;
  catchingUp.get(query)?.abort();
  void qc.resetQueries({ queryKey: qk.runEvents(runId), exact: true });
}

/** 런 id → 그 런의 실시간 이벤트를 모아 둔 화면들(`useLiveRunEvents`) */
const forgetListeners = new Map<string, Set<() => void>>();

/** 그 런의 답이 지워지면 부른다. 해제 함수를 돌려준다 */
export function onTextForgotten(runId: string, fn: () => void): () => void {
  const listeners = forgetListeners.get(runId) ?? new Set();
  forgetListeners.set(runId, listeners.add(fn));
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && forgetListeners.get(runId) === listeners) forgetListeners.delete(runId);
  };
}

/** 그 런의 답이 지워졌다 — 이 탭이 가진 그 런의 글을 모두 걷는다: 버블·활동 기록, 도는 재생, 화면이 모아 둔 실시간 이벤트, 받아 둔 기록 */
export function forgetRunText(qc: QueryClient, runReplay: RunReplay, runId: string, fresh: boolean): void {
  useRunStore.getState().forgetText(runId);
  runReplay.forgetText(runId);
  for (const fn of forgetListeners.get(runId) ?? []) fn();
  reloadWatched(qc, runId, fresh);
}

export type RunReplay = ReturnType<typeof createRunReplay>;

/** 도는 재생 하나. `events` 는 그동안 모아 둔 실시간 이벤트 */
type Replay = { cancel: AbortController; fromStart: boolean; events: RunEvent[] };

/** `signal` 이 끊기면 곧바로 실패한다 — 보낸 소켓 요청은 거둘 수 없어 답을 기다리지 않는 것으로 갈음한다 */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject);
  });
}

/**
 * 런 이벤트 재생과 실시간 `run.event` 의 경합을 맡는다(web-t3 리뷰 Ruling).
 * 재생을 기다리는 동안 그 런의 실시간 이벤트는 버퍼에 모았다가, 재생을 반영한 뒤 seq 순으로 `applyEvent` 에 흘린다 —
 * 런 스토어는 지난 seq 를 버리므로 먼저 온 큰 seq 가 뒤늦은 재생의 본 답을 밀어내지 않게. 겹친 이벤트는 한 번만 남는다.
 *
 * 재생은 서브에이전트 안의 활동을 뺀 REST 로 받는다 — 서브에이전트 셋이 상한(2,000개)까지 간 런은 소켓 재생이 2~8MB 다.
 * 버블은 그 활동을 쓰지 않고, 여는 화면은 따로 처음부터 받는다(`useRunEvents`). REST 가 실패하면 소켓 재생으로 물러난다.
 *
 * REST 응답은 보낸 순서로 오지 않는다. 그래서 런마다 재생은 하나뿐이다 — 새 재생은 앞 것을 끊고 모아 둔 것을 넘겨받는다
 */
export function createRunReplay(socket: WireSocket) {
  const replays = new Map<string, Replay>();

  async function fetchRest(runId: string, afterSeq: number, signal: AbortSignal): Promise<RunEvent[]> {
    const request = new AbortController();
    const stop = () => request.abort();
    const timer = setTimeout(stop, REPLAY_TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await orAborted(fetchMainRunEvents(runId, afterSeq, request.signal), request.signal);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
  async function fetchAfter(runId: string, afterSeq: number, signal: AbortSignal): Promise<RunEvent[]> {
    try {
      return await fetchRest(runId, afterSeq, signal);
    } catch (e) {
      // 밀려났거나 소켓이 끊겼으면 물러나지 않는다 — 새 재생이 있거나, 다시 붙으면 구독이 처음부터 다시 재생한다
      if (signal.aborted || !socket.connected) throw e;
      return (await orAborted(emitAck(socket, "run.events.replay", { runId, afterSeq }), signal)).events;
    }
  }

  /** 재생 하나를 돌린다. 끝까지 마지막 재생이면 `apply` 하고, 실패했어도 모아 둔 것은 흘린다 */
  async function replay(
    runId: string,
    { afterSeq, fromStart }: { afterSeq: number; fromStart: boolean },
    apply: (events: readonly RunEvent[]) => void,
  ): Promise<void> {
    const prev = replays.get(runId);
    const mine: Replay = { cancel: new AbortController(), fromStart, events: prev?.events ?? [] };
    replays.set(runId, mine);
    prev?.cancel.abort();
    try {
      const events = await fetchAfter(runId, afterSeq, mine.cancel.signal);
      if (replays.get(runId) === mine) apply(events);
    } catch {
      // 재생 실패는 버블 텍스트가 비는 것뿐 — 모아 둔 것과 다음 델타부터 쌓인다
    } finally {
      if (replays.get(runId) === mine) {
        replays.delete(runId);
        const { applyEvent } = useRunStore.getState();
        for (const e of mine.events.sort((a, b) => a.seq - b.seq)) applyEvent(e);
      }
    }
  }

  /** 입장 때 activeRuns: 처음부터 받아 `applyReplay` 로 새로 쌓는다 */
  const fromStart = (run: RunState): Promise<void> =>
    replay(run.id, { afterSeq: 0, fromStart: true }, (events) => {
      const store = useRunStore.getState();
      // 받는 사이의 `run.state` 가 더 새것이다. 그사이 끝나 내린 런이면 되살리지 않는다
      const now = store.runs[run.id]?.state;
      if (now) store.applyReplay({ ...run, ...now }, events);
    });

  /**
   * `run.state { resync: true }`: 가진 것 뒤(afterSeq = lastEventSeq)를 받아 이벤트마다 `applyEvent` 로 잇는다 —
   * `applyReplay` 는 처음부터 새로 쌓아 앞 텍스트를 잃는다(web-t3 보고). 부르기 전에 `applyState(run)` 이 되어 있어야 한다.
   * 처음 재생이 아직 도는 중이면 가진 것이 온전하지 않다 — 처음부터 새로 받는다
   */
  const resync = (run: RunState): Promise<void> => {
    if (replays.get(run.id)?.fromStart) return fromStart(run);
    const afterSeq = useRunStore.getState().runs[run.id]?.lastEventSeq ?? 0;
    return replay(run.id, { afterSeq, fromStart: false }, (events) => {
      const { applyEvent } = useRunStore.getState();
      for (const e of events) applyEvent(e);
    });
  };

  return {
    fromStart,
    resync,

    /** 실시간 `run.event`. 재생 중인 런이면 모으고, 아니면 곧바로 반영한다 */
    live(event: RunEvent): void {
      const r = replays.get(event.runId);
      if (r) r.events.push(event);
      else useRunStore.getState().applyEvent(event);
    },

    /** 그 런의 답이 지워졌다 — 도는 재생은 지우기 전에 읽은 것일 수 있다. 모아 둔 글을 걷고 새로 받는다 */
    forgetText(runId: string): void {
      const r = replays.get(runId);
      const run = useRunStore.getState().runs[runId]?.state;
      if (!r || !run) return;
      r.events = withoutText(r.events).filter((e) => e.type !== "TEXT_MESSAGE_REPLACE");
      void resync(run);
    },

    /** 소켓이 끊겼다 — 도는 재생을 모두 끊는다. 다시 붙으면 구독이 처음부터 다시 재생한다 */
    disconnected(): void {
      for (const r of replays.values()) r.cancel.abort();
    },
  };
}
