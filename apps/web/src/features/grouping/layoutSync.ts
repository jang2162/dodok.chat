import { type QueryClient, type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "@/ui/toast";
import { api } from "@/api/http";
import { registerSessionReset } from "@/app/session";

// 사람마다 한 벌인 배치(사이드바 개인 섹션·세션 그룹)의 저장 — 바꾸면 낙관적으로 그리고 PUT, 실패면 되돌리고 토스트. 다른 탭·기기의
// 저장은 wire 로 온다(`receive`)

export type LayoutSync<L> = {
  /** 다른 탭의 배치를 잠시 미룬다 — 돌려준 함수로 푼다(두 번 불러도 한 번). 모두 풀리면 미뤄 둔 마지막 배치를 그린다 */
  hold(qc: QueryClient): () => void;
  /** 다른 탭의 배치 — 저장·끌기 중이면 미루고, 아니면 바로 그린다 */
  receive(qc: QueryClient, layout: L): void;
  /**
   * GET 을 감싼다(배치와 함께 다른 것도 받는 화면 — 세션 그룹). 저장·끌기 중이면 요청하지 않고 `current` 를 돌려준다: 아직 나가지 않은
   * 저장의 화면을 서버의 옛 배치로 덮지 않게. 이렇게 미룬 GET 과 저장이 취소한 GET 은 저장·끌기가 모두 끝난 뒤 한 번 다시 한다
   */
  load<T>(qc: QueryClient, current: T | undefined, get: () => Promise<T>): Promise<T>;
  /** 받아 둔 것을 낡은 것으로 둔다 — 다음에 받을 때까지 남는다(배치를 쓰면 지워지는 Query 의 낡음 표시와 다르다) */
  expire(qc: QueryClient): void;
  isStale(qc: QueryClient): boolean;
  /**
   * 배치 바꾸기 — `change` 를 지금 그리고 있는 배치에 적용해 저장한다. 배치를 아직 못 받았거나 바뀐 것이 없으면 아무것도 하지 않는다
   * (빈 배치로 서버의 배치를 덮지 않게). 돌려준 함수는 같은 배치(sync)인 동안 바뀌지 않는다
   */
  useUpdate(): (change: (layout: L) => L) => void;
};

/**
 * 한 QueryClient 의 저장 상태. `holds` 가 0 보다 크면(저장 중·끌기 중) 다른 탭의 배치를 바로 그리지 않고 `buffered` 에 두었다가 놓은
 * 뒤 그린다 — 끌던 항목이 손에서 사라지거나 저장 중인 낙관 배치가 밀려나지 않게. `confirmed` 는 서버가 아는 마지막 배치(실패 때
 * 돌아갈 자리), `seq` 는 마지막으로 보낸 저장 — 늦게 끝난 앞 저장이 뒤 저장의 화면을 덮지 않게. `stale` 은 다시 받아야 하는가,
 * `turn` 은 GET 의 차례 — 보낸 뒤 올라갔으면(저장·다른 GET·`expire`) 그 GET 은 `stale` 을 풀지 못한다
 */
type SaveState<L> = {
  holds: number;
  buffered?: L;
  confirmed?: L;
  seq: number;
  stale: boolean;
  turn: number;
};

/** 배치 하나의 저장 — 상태는 sync 마다 따로다. 같은 배치를 만지는 자리는 한 sync 를 함께 써야 한다 */
export function createLayoutSync<L>(opts: {
  queryKey: QueryKey;
  /** PUT 하는 자리 */
  path: string;
  parse(body: unknown): L;
  read(qc: QueryClient): L | undefined;
  write(qc: QueryClient, layout: L): void;
  failedText: string;
  toastId: string;
}): LayoutSync<L> {
  let states = new WeakMap<QueryClient, SaveState<L>>();
  // 세션이 끝나면 줄 서 있던 저장은 나가지도 끝나지도 않고 버려진다 — 그 저장이 건 `holds` 가 다음 로그인의 배치를 막지 않게
  registerSessionReset(() => (states = new WeakMap()));
  function stateOf(qc: QueryClient): SaveState<L> {
    let s = states.get(qc);
    if (!s) {
      s = { holds: 0, seq: 0, stale: false, turn: 0 };
      states.set(qc, s);
    }
    return s;
  }

  function hold(qc: QueryClient): () => void {
    const s = stateOf(qc);
    s.holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      s.holds -= 1;
      // 끝난 세션의 것이면 그리지 않는다 — 다음 세션의 배치를 덮지 않게
      if (s.holds > 0 || s !== stateOf(qc)) return;
      if (s.buffered) {
        opts.write(qc, s.buffered);
        s.buffered = undefined;
      }
      if (s.stale) void qc.invalidateQueries({ queryKey: opts.queryKey, exact: true });
    };
  }

  function expire(qc: QueryClient): void {
    const s = stateOf(qc);
    s.stale = true;
    s.turn += 1;
  }

  async function load<T>(qc: QueryClient, current: T | undefined, get: () => Promise<T>): Promise<T> {
    const s = stateOf(qc);
    expire(qc);
    if (s.holds > 0 && current !== undefined) return current;
    const turn = s.turn;
    const got = await get();
    if (turn === s.turn) s.stale = false;
    return got;
  }

  function receive(qc: QueryClient, layout: L): void {
    const s = stateOf(qc);
    s.confirmed = layout;
    if (s.holds > 0) s.buffered = layout;
    else opts.write(qc, layout);
  }

  function useUpdate(): (change: (layout: L) => L) => void {
    const qc = useQueryClient();
    const { mutate } = useMutation({
      // 한 화면이 다른 배치로 바뀔 때(채널을 옮길 때) 필요하다 — 키가 없으면 나가 있는 저장의 콜백이 새 배치의 것으로 바뀐다
      mutationKey: opts.queryKey,
      // 한 배치의 저장은 하나씩 나간다 — 본문이 배치 전체라, 나란히 나가 순서가 뒤집히면 마지막 변경이 조용히 사라진다
      scope: { id: JSON.stringify(opts.queryKey) },
      mutationFn: (layout: L) => {
        // 여기까지 받아 둔 배치(앞 저장의 메아리도)는 이 저장이 덮는다 — 남겨 두면 끝난 뒤 그려져 한 단계 되돌아간다
        stateOf(qc).buffered = undefined;
        return api<unknown>("PUT", opts.path, layout);
      },
      onMutate: (layout) => {
        const s = stateOf(qc);
        // 저장 중인 것이 없으면 지금 그리는 배치가 곧 서버의 배치다
        if (s.holds === 0) s.confirmed = opts.read(qc);
        const release = hold(qc);
        s.turn += 1;
        void qc.cancelQueries({ queryKey: opts.queryKey });
        opts.write(qc, layout);
        s.seq += 1;
        return { release, seq: s.seq, state: s };
      },
      onSuccess: (body, _layout, ctx) => {
        const s = ctx.state;
        const saved = opts.parse(body);
        s.confirmed = saved;
        if (ctx.seq === s.seq && s === stateOf(qc)) opts.write(qc, saved);
      },
      onError: (_e, _layout, ctx) => {
        const s = stateOf(qc);
        // 뒤에 보낸 저장이 있으면 그것이 이 바꿈까지 싣고 간다 — 그 결과를 기다린다
        if (ctx?.state === s && ctx.seq === s.seq && s.confirmed) opts.write(qc, s.confirmed);
        toast.error(opts.failedText, { id: opts.toastId });
      },
      onSettled: (_d, _e, _layout, ctx) => ctx?.release(),
      meta: { silent: true },
    });
    return useCallback(
      (change) => {
        const current = opts.read(qc);
        if (!current) return;
        const next = change(current);
        if (next !== current) mutate(next);
      },
      // `mutate` 는 배치가 바뀌어도 같은 함수다 — opts 를 빼면 앞 배치에서 읽은 것을 새 배치의 자리에 저장한다
      [qc, mutate, opts],
    );
  }

  return { hold, receive, load, expire, isStale: (qc) => stateOf(qc).stale, useUpdate };
}
