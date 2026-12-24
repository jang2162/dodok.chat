import { useQueryClient } from "@tanstack/react-query";
import type { Virtualizer } from "@tanstack/react-virtual";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "@/ui/toast";
import { getThread, getTimeline } from "@/realtime/timelineCache";
import { useBundleExpansion } from "./bundleExpansion";
import { type Bundle, bundlePath, laneKey, laneOfMessage } from "./bundles";
import type { Row } from "./groupRows";
import { jumpToSeq } from "./jump";
import { clearJump, HIGHLIGHT_MS, type JumpTarget, listKey, useJumpStore } from "./jumpTarget";
import type { Timeline } from "./timeline";
import { reportPageError } from "./useOlderPages";

/**
 * 그 메시지를 그리는 행인가 — 메시지 행이거나, 그 메시지가 든 답 묶음 행(묶음 안 메시지는 루트 글 자리에 있다). `bundled`
 * (`bundleIndex(…).byMessage` — 메시지 → 가장 바깥 묶음)를 주면 하위 묶음 안 메시지도 바깥 묶음 행이 든다
 */
export function rowHolds(row: Row, messageId: string, bundled?: ReadonlyMap<string, string>): boolean {
  if (row.kind === "message") return row.message.id === messageId;
  if (row.kind === "bundle")
    return (
      bundled?.get(messageId) === row.rootId ||
      laneOfMessage(row.bundle, messageId) !== undefined ||
      row.bundle.tailSystemIds.includes(messageId)
    );
  return false;
}

/**
 * 이 목록의 결과로 가기(`jumpTarget`) — 그 메시지 행이 있으면 `arrive(행 번호, 메시지)` 로 보내고 2초 강조, 없으면 around 로 받아
 * 갈아 끼운 뒤 다시 본다. 받은 것이 지금 것일 때만(`ready` — `useTimelineState`) 받는다: 그 전에 갈아 끼우면 뒤이은 다시 받기
 * (처음 구독·오프라인 사본 복원 뒤)가 최신 페이지로 덮는다.
 * `pending` 이면 목표가 남아 있다 — 목록은 첫 붙임(맨 아래로)을 하지 않는다. 목표가 초점을 바라면(`JumpTarget.focus`) 도착한 뒤
 * `focus` 에 그 메시지 id 를 내놓는다 — 목록이 그 행으로 초점을 옮기고 `focused()` 로 거둔다.
 * 목표가 답 묶음 안이면 그 묶음 행으로 가고 그 줄을 펼친다(`useBundleExpansion`, 이 목록의 화면 키 `laneKey`) — 하위 묶음 안이면
 * 바깥 줄부터 그 줄까지 차례로(`bundlePath`). 강조는 묶음 안의 그 메시지가 맡는다
 */
const NO_BUNDLES: ReadonlyMap<string, Bundle> = new Map();

export function useJump(
  channelId: string,
  conversationId: string,
  threadRootId: string | undefined,
  timeline: Timeline | undefined,
  ready: boolean,
  rows: readonly Row[],
  arrive: (index: number, messageId: string) => void,
  bundles: ReadonlyMap<string, Bundle> = NO_BUNDLES,
  bundled?: ReadonlyMap<string, string>,
): { highlighted: string | undefined; pending: boolean; focus: string | undefined; focused: () => void } {
  const qc = useQueryClient();
  const key = listKey(conversationId, threadRootId);
  const target = useJumpStore((s) => s.targets[key]);
  const [highlighted, setHighlighted] = useState<string>();
  const [focus, setFocus] = useState<string>();
  const focused = useCallback(() => setFocus(undefined), []);
  /** 이미 around 로 받은 목표 — 받은 뒤에도 행이 없으면 되풀이하지 않는다 */
  const requested = useRef<JumpTarget | undefined>(undefined);

  useEffect(() => {
    if (!target || !ready) return;
    const index = rows.findIndex((r) => rowHolds(r, target.messageId, bundled));
    if (index >= 0) {
      const row = rows[index];
      if (row?.kind === "bundle") {
        const path = bundlePath(bundles, target.messageId);
        const runIds =
          path.length > 0 ? path.map((p) => p.runId) : [laneOfMessage(row.bundle, target.messageId)];
        // 메인에서 온 이동이면 메인 묶음을, 스레드 패널이면 패널 묶음을 펼친다 — 펼침 상태가 화면마다 따로다
        for (const runId of runIds)
          if (runId !== undefined)
            useBundleExpansion.getState().set(laneKey(runId, threadRootId !== undefined), true);
      }
      arrive(index, target.messageId);
      setHighlighted(target.messageId);
      if (target.focus) setFocus(target.messageId);
      clearJump(key, target);
      return;
    }
    if (requested.current === target) return;
    requested.current = target;
    const wanted = () => useJumpStore.getState().targets[key] === target;
    jumpToSeq(qc, channelId, conversationId, target.seq, threadRootId, wanted).then(
      () => {
        if (!wanted()) return;
        const t =
          threadRootId === undefined
            ? getTimeline(qc, channelId, conversationId)
            : getThread(qc, channelId, conversationId, threadRootId);
        if (t?.items.some((m) => m.id === target.messageId)) return;
        toast.info("메시지를 찾을 수 없습니다");
        clearJump(key, target);
      },
      (e: unknown) => {
        reportPageError(e);
        clearJump(key, target);
      },
    );
  }, [
    target,
    ready,
    timeline,
    rows,
    arrive,
    bundles,
    bundled,
    qc,
    channelId,
    conversationId,
    threadRootId,
    key,
  ]);

  useEffect(() => {
    if (highlighted === undefined) return;
    const id = setTimeout(() => setHighlighted(undefined), HIGHLIGHT_MS);
    return () => clearTimeout(id);
  }, [highlighted]);

  return { highlighted, pending: target !== undefined, focus, focused };
}

/** 붙드는 글 — 행(`key`), 또는 글(`messageId` — 답 묶음 안이면 묶음 행 안의 그 글) */
export type Aim = { key: string; messageId?: string };

/** 간 글을 붙드는 시간 — 위아래의 그림·코드·도표가 이 안에 커지면 자리를 다시 맞춘다. 손을 대면 그 전에 놓는다 */
const AIM_MS = 5_000;
/** 시간이 지나도 이만큼 연속 프레임 그대로일 때 놓는다 — 가려진 탭은 프레임이 멈춘 채 시간만 흐른다 */
const AIM_STILL_FRAMES = 3;
/** 이 중 하나라도 오면 사람이 스크롤을 잡은 것이다. 이 이벤트가 없는 스크롤(브라우저에 따라 스크롤 막대 끌기)은 자리로 안다 */
const HANDS_ON = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/**
 * 간 글을 화면 가운데(화면보다 길면 윗부분)에 붙든다. 돌려주는 `place` 는 지금 아는 높이로 한 번 놓고, `aim` 이 있는 동안 프레임마다
 * 다시 맞춘다. 처음에는 행이 추정 높이라 한 번으로는 맞지 않는다.
 *
 * virtual-core 의 `scrollToIndex` 에 맡기지 않는다 — 갈아 끼운 목록에서 두 길로 빗나간다.
 * - 옮긴 자리는 scroll 이벤트가 와야 `scrollOffset` 에 들어온다. 그 전에 재어진 행은 옛 자리 기준으로 scrollTop 을 보정해 방금 간
 *   자리를 덮고, 다시 겨누기(`reconcileScroll`)는 목표 값이 바뀔 때만 써서 덮인 채로 남는다 → 놓자마자 `scrollOffset` 을 적는다
 * - iOS(터치가 있는 Mac 포함)는 스크롤이 멎은 뒤로 미룬 보정을 이미 맞춘 자리에 또 더한다 → `scrollToOffset` 은 미룬 것을 버린다.
 *   맨 앞 글은 놓은 자리(0)에서 더 옮길 일이 없어 버릴 기회도 없다 — 적어 둔 `scrollOffset` 이 보정이 쌓이는 것부터 막는다
 */
export function useHoldAim(
  scrollRef: RefObject<HTMLDivElement | null>,
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  rowsRef: RefObject<readonly Row[]>,
  bundledRef: RefObject<{ byMessage: ReadonlyMap<string, string> }>,
  aim: Aim | undefined,
  setAim: (next: Aim | undefined) => void,
): (aim: Aim) => void {
  /** 그 글을 가운데 두는 scrollTop — 스크롤 범위로 자르기 전 값. 행이 없으면 undefined */
  const wantOf = useCallback(
    (to: Aim): number | undefined => {
      const el = scrollRef.current;
      const id = to.messageId;
      const index = rowsRef.current.findIndex((r) =>
        id === undefined ? r.key === to.key : rowHolds(r, id, bundledRef.current.byMessage),
      );
      const item = virtualizer.measurementsCache[index];
      if (!el || !item) return undefined;
      let { start, size } = item;
      if (id !== undefined && rowsRef.current[index]?.kind === "bundle") {
        const row = el.querySelector(`[data-index="${index}"]`);
        const inner = row?.querySelector(`[data-message-id="${id}"]`);
        if (row && inner) {
          const box = inner.getBoundingClientRect();
          // 펼친 답은 높이 상한에서 잘린다 — 잘린 아래는 화면에 없으므로 보이는 만큼만, 다 잘렸으면 잘린 끝(「전체 보기」 자리)을 본다
          const cut = inner.closest('[data-slot="lane-body"]')?.getBoundingClientRect().bottom ?? box.bottom;
          const top = Math.min(box.top, cut);
          start += top - row.getBoundingClientRect().top;
          size = Math.min(box.bottom, cut) - top;
        }
      }
      return start - Math.max(0, (el.clientHeight - size) / 2);
    },
    [scrollRef, virtualizer, rowsRef, bundledRef],
  );
  const put = useCallback(
    (want: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const top = Math.min(Math.max(0, want), el.scrollHeight - el.clientHeight);
      if (Math.abs(el.scrollTop - top) < 1) return;
      virtualizer.scrollToOffset(top);
      virtualizer.scrollOffset = el.scrollTop;
    },
    [scrollRef, virtualizer],
  );

  useEffect(() => {
    const el = scrollRef.current;
    const win = el?.ownerDocument.defaultView;
    if (!aim || !el || !win) return;
    const until = win.performance.now() + AIM_MS;
    let raf = 0;
    let still = 0;
    let last: { want: number; top: number; height: number; view: number } | undefined;
    const release = () => {
      win.cancelAnimationFrame(raf);
      // `scrollToOffset` 은 목표를 쥐고 있다가 자리가 1px 안이면 정확한 값을 한 번 더 쓴다. 사람이 막 움직이기 시작한 때면 그 쓰기가
      // 부드러운 스크롤(키보드)을 끊으므로 닿지 않는 목표로 바꾼다. 통째로 지우지는 않는다 — 목표가 없으면 스크롤 중에 그려진 행을
      // 늦게 재고, 그 보정이 또 스크롤을 끊는다. 거둘 공개 방법이 없다
      const held = (virtualizer as unknown as { scrollState: { lastTargetOffset: number } | null })
        .scrollState;
      if (held) held.lastTargetOffset = Number.NEGATIVE_INFINITY;
      setAim(undefined);
    };
    /** 마지막으로 놓은 뒤 내용이 그대로인가 — 목표 자리·총 높이·화면 높이 */
    const same = (want: number) =>
      last !== undefined &&
      Math.abs(want - last.want) <= 1 &&
      el.scrollHeight === last.height &&
      el.clientHeight === last.view;
    /** 내용은 그대로인데 자리만 옮겨졌다 — 사람이 옮긴 것이다 */
    const moved = (want: number) => last !== undefined && same(want) && Math.abs(el.scrollTop - last.top) > 1;
    const tick = () => {
      const want = wantOf(aim);
      if (want === undefined || moved(want)) return release();
      still = same(want) ? still + 1 : 0;
      put(want);
      last = { want, top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight };
      if (win.performance.now() > until && still >= AIM_STILL_FRAMES) return release();
      raf = win.requestAnimationFrame(tick);
    };
    // 프레임만 보면 늦을 수 있다 — 옮겨 간 곳의 행이 그려지고 재어지면 내용도 바뀌므로 그 전에(캡처) 본다
    const onScroll = () => {
      const want = wantOf(aim);
      if (want !== undefined && moved(want)) release();
    };
    raf = win.requestAnimationFrame(tick);
    for (const type of HANDS_ON) el.addEventListener(type, release, { passive: true });
    el.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      win.cancelAnimationFrame(raf);
      for (const type of HANDS_ON) el.removeEventListener(type, release);
      el.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [aim, scrollRef, virtualizer, wantOf, put, setAim]);

  return useCallback(
    (to: Aim) => {
      const want = wantOf(to);
      if (want !== undefined) put(want);
    },
    [wantOf, put],
  );
}
