/** 런별 타이머 종류. coalesce 는 델타 코얼레싱 flush, approval 은 승인 만료 감시(설계 4.3). */
export type RunTimerKind = "queued" | "run" | "finalizing" | "coalesce" | "approval";

export type RunTimers = {
  /**
   * 같은 (runId, kind) 의 이전 타이머는 지우고 새로 건다. 울린 뒤 줄을 서는 일은 차례가 왔을 때 `due()` 를 본다 — 기다리는 사이
   * 지웠거나(clear) 새로 걸었으면(set) false 다
   */
  set(runId: string, kind: RunTimerKind, ms: number, fn: (due: () => boolean) => void): void;
  /** kind 가 없으면 그 런의 타이머 전부 */
  clear(runId: string, kind?: RunTimerKind): void;
  /** 아직 울리지 않은 타이머가 있는가 */
  has(runId: string, kind: RunTimerKind): boolean;
  clearAll(): void;
};

/** 전역 setTimeout 래퍼 — vitest fake timers 로 잰다. 메모리에는 타이머 핸들만 둔다. */
export function createRunTimers(): RunTimers {
  /** 울린 것도 지우거나 새로 걸 때까지 남긴다 — due() 가 본다. 런이 끝나면 clear(runId) 가 치운다 */
  type Entry = { handle: ReturnType<typeof setTimeout>; fired: boolean };
  const byRun = new Map<string, Map<RunTimerKind, Entry>>();

  function clear(runId: string, kind?: RunTimerKind): void {
    const timers = byRun.get(runId);
    if (!timers) return;
    if (kind === undefined) {
      for (const { handle } of timers.values()) clearTimeout(handle);
      byRun.delete(runId);
      return;
    }
    clearTimeout(timers.get(kind)?.handle);
    timers.delete(kind);
    if (timers.size === 0) byRun.delete(runId);
  }

  return {
    set(runId, kind, ms, fn) {
      clear(runId, kind);
      const handle = setTimeout(() => {
        entry.fired = true;
        fn(() => byRun.get(runId)?.get(kind) === entry);
      }, ms);
      const entry: Entry = { handle, fired: false };
      const timers = byRun.get(runId) ?? new Map<RunTimerKind, Entry>();
      timers.set(kind, entry);
      byRun.set(runId, timers);
    },
    clear,
    has(runId, kind) {
      return byRun.get(runId)?.get(kind)?.fired === false;
    },
    clearAll() {
      for (const runId of byRun.keys()) clear(runId);
    },
  };
}
