import { type Channel, type Message, RunEvent } from "@dodok/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "@/ui/toast";
import { useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { qk } from "@/api/queries";
import { registerUnauthorized } from "@/app/session";
import { getChannelSeq, setChannelSeq, updateTimeline } from "@/realtime/timelineCache";
import {
  AGENT,
  APPROVAL,
  APPROVAL2,
  approval,
  CH,
  CH2,
  msg,
  RUN,
  runState,
  textDelta,
  uid,
  USER,
} from "../../../test/fixtures";
import { useRunStore } from "@/features/runs/runStore";
import { StreamingBubble } from "@/features/runs/StreamingBubble";
import { useChannelBubbles } from "@/features/runs/useChannelBubbles";
import { authorsClient, DEV, ME_USER, renderWithClient } from "../../../test/messages";
import { remeasureRows, setViewportHeight, stubScrollLayout } from "../../../test/scrollLayout";
import { useApprovalGoal } from "@/features/approvals/approvalGoal";
import { useApprovalStore } from "@/features/approvals/approvalStore";
import { DmViewContext } from "@/features/dms/context";
import { ReadSenderContext } from "@/features/reads/readSender";
import { isViewingAtEnd, useUnread } from "@/features/reads/useUnread";
import { useWireStatus } from "@/realtime/wire";
import { useBundleExpansion } from "./bundleExpansion";
import { requestJump, useJumpStore } from "./jumpTarget";
import { MessageList } from "./MessageList";
import { useTimeline } from "./useTimeline";
import { addPending, appendNewer, emptyTimeline, NEW_CONVERSATION, type Timeline, upsert } from "./timeline";

const RECT = { width: 800, height: 600 };
const ROW = 64;
/** 에이전트 메시지 seq from..to (같은 날, 1초 간격) */
const range = (from: number, to: number, over: Partial<Message> = {}): Message[] =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    msg(from + i, { authorType: "agent", authorId: AGENT, bodyMd: `본문 ${from + i}`, ...over }),
  );
const timelineOf = (items: Message[], hasOlder = false): Timeline => ({
  ...emptyTimeline(),
  items,
  hasOlder,
  lastSeq: items.at(-1)?.seq ?? 0,
});

let restore: () => void;
let fetchMock: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
beforeEach(() => {
  restore = stubScrollLayout({ ...RECT, rowHeight: ROW });
  fetchMock = vi.fn<typeof globalThis.fetch>(async () => new Response("{}", { status: 500 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 캐시를 채우고 그 채널을 구독한 것으로(채널 커서) — 받은 것이 지금 것이어야 결과로 가기·배너가 돈다(useTimelineState `ready`) */
function subscribedWith(
  qc: ReturnType<typeof authorsClient>,
  key: readonly unknown[],
  t: Timeline,
  channelId = CH,
) {
  qc.setQueryData(key, t);
  setChannelSeq(qc, channelId, Math.max(t.lastSeq, getChannelSeq(qc, channelId) ?? 0));
}

function setup(t: Timeline | undefined, channelId = CH) {
  const qc = authorsClient();
  if (t) subscribedWith(qc, qk.timeline(channelId, channelId), t, channelId);
  const view = renderWithClient(
    <MessageList channelId={channelId} conversationId={channelId} initialRect={RECT} />,
    qc,
  );
  const scroller = () => view.container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
  /** 사용자가 그 자리로 스크롤한 것처럼 — 손을 댔다는 신호(휠)와 scrollTop 을 함께, scroll 이벤트가 처리될 때까지 */
  const scrollTo = async (top: number) => {
    await act(async () => {
      scroller().dispatchEvent(new Event("wheel"));
      scroller().scrollTop = top;
      await new Promise((r) => setTimeout(r, 10));
    });
  };
  const atEnd = () => scroller().scrollTop === scroller().scrollHeight - scroller().clientHeight;
  return { ...view, qc, scroller, scrollTo, atEnd };
}

/**
 * virtual-core 는 `scrollToEnd` 뒤 5초 동안 프레임마다 목표를 다시 겨눈다(reconcile). 첫 붙임이 남긴 그 창 안에서는
 * 뷰포트가 줄 때 목표가 바뀌어 가상 목록이 스스로 끝으로 옮겨 가고, 위로 올려 둔 사람도 함께 끌려간다.
 * 시계를 앞당겨 그 창을 지나 보낸다 — 그래야 뒤이은 크기 변화가 우리 ResizeObserver 만 재게 된다.
 * (돌려주는 값은 afterEach 의 restoreAllMocks 가 거둔다)
 */
async function pastVirtualizerReconcile() {
  const real = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => real() + 6_000);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 60));
  });
}

describe("MessageList", () => {
  it("타임라인이 아직 없으면 불러오는 중 자리표시, 비었으면 안내", async () => {
    const { qc } = setup(undefined);
    expect(screen.getByRole("status", { name: "메시지를 불러오는 중" })).toBeInTheDocument();
    act(() => qc.setQueryData(qk.timeline(CH, CH), emptyTimeline()));
    expect(await screen.findByText(/메시지가 없습니다/)).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "메시지를 불러오는 중" })).toBeNull();
  });

  it("타임라인이 나중에 오면(구독 응답) 그때 맨 아래로 간다", async () => {
    const { qc, atEnd } = setup(undefined);
    act(() => qc.setQueryData(qk.timeline(CH, CH), timelineOf(range(1, 40))));
    await waitFor(() => expect(screen.getByText("본문 40")).toBeInTheDocument());
    await waitFor(() => expect(atEnd()).toBe(true));
  });

  it("행이 그려지고(가상 목록 — 보이는 것만) 처음에는 맨 아래에 붙는다", async () => {
    const { atEnd } = setup(timelineOf(range(1, 40)));
    await waitFor(() => expect(screen.getByText("본문 40")).toBeInTheDocument());
    await waitFor(() => expect(atEnd()).toBe(true));
    expect(screen.queryByText("본문 1")).toBeNull();
    expect(screen.getAllByRole("article").length).toBeLessThan(40);
  });

  it("첫 진입에서 겨눈 뒤에 행이 다시 재어져 총 높이가 줄어도 맨 아래에 남는다", async () => {
    // 행은 추정 높이(64)로 먼저 잡혔다 실제로 재어진다 — 실물에서는 그 순간 겨눈 자리가 맨 위로 떨어졌다
    restore();
    let measured = ROW;
    restore = stubScrollLayout({ ...RECT, rowHeight: () => measured });
    const { atEnd, scroller } = setup(timelineOf(range(1, 60)));
    await waitFor(() => expect(atEnd()).toBe(true));
    const tall = scroller().scrollHeight;

    measured = 28;
    await act(async () => {
      remeasureRows();
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(scroller().scrollHeight).toBeLessThan(tall);
    expect(atEnd()).toBe(true);
    expect(screen.getByText("본문 60")).toBeInTheDocument();
  });

  it("끝에 붙어 있을 때 뷰포트가 줄면(배너가 생기면) 다시 끝으로 맞춘다", async () => {
    const { scroller, atEnd } = setup(timelineOf(range(1, 40)));
    await waitFor(() => expect(atEnd()).toBe(true));
    await pastVirtualizerReconcile();
    const before = scroller().scrollTop;

    // 배너가 생긴 만큼 뷰포트가 줄어든다 — 브라우저는 scrollTop 을 그대로 둬 끝에서 그만큼 떨어진다
    await act(async () => {
      setViewportHeight(RECT.height - 44);
      await new Promise((r) => setTimeout(r, 100));
    });

    expect(scroller().clientHeight).toBe(RECT.height - 44);
    expect(scroller().scrollTop).toBe(before + 44);
    expect(atEnd()).toBe(true);
  });

  it("사용자가 위로 올려 둔 자리는 뷰포트가 줄어도 그대로 — 끌어내리지 않는다", async () => {
    const { scroller, scrollTo, atEnd } = setup(timelineOf(range(1, 40)));
    await waitFor(() => expect(atEnd()).toBe(true));
    await scrollTo(300);
    expect(atEnd()).toBe(false);
    await pastVirtualizerReconcile();

    await act(async () => {
      setViewportHeight(RECT.height - 44);
      await new Promise((r) => setTimeout(r, 100));
    });

    expect(scroller().scrollTop).toBe(300);
    expect(atEnd()).toBe(false);
  });

  it("첫 붙임 중에 사용자가 위로 올리면 다시 끌어내리지 않는다", async () => {
    const { scroller, atEnd } = setup(timelineOf(range(1, 60)));
    await waitFor(() => expect(atEnd()).toBe(true));
    // 휠 = 사용자가 스크롤을 잡았다는 신호. 그 뒤로는 첫 붙임이 그 자리를 건드리지 않는다
    await act(async () => {
      scroller().dispatchEvent(new Event("wheel"));
      scroller().scrollTop = 200;
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(scroller().scrollTop).toBe(200);
    expect(atEnd()).toBe(false);
  });

  it("맨 아래에 붙어 있으면 새 메시지가 오면 끝으로 따라가고, 칩은 잠깐도 뜨지 않는다", async () => {
    const { qc, atEnd, container } = setup(timelineOf(range(1, 40)));
    await waitFor(() => expect(atEnd()).toBe(true));
    // 라이브 영역에 한 번이라도 들어가면 스크린 리더가 읽는다 — 변화를 모두 센다
    const live = container.querySelector("[aria-live=polite]") as HTMLElement;
    let flashes = 0;
    const observer = new MutationObserver((records) => {
      flashes += records.reduce((n, r) => n + r.addedNodes.length, 0);
    });
    observer.observe(live, { childList: true, subtree: true });
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(41, 41)[0] as Message)));
    await waitFor(() => expect(screen.getByText("본문 41")).toBeInTheDocument());
    await waitFor(() => expect(atEnd()).toBe(true));
    observer.disconnect();
    expect(flashes).toBe(0);
    expect(screen.queryByRole("button", { name: /새 메시지/ })).toBeNull();
  });

  it("맨 아래가 아니면 따라가지 않고 「새 메시지 N개」 칩 — 누르면 끝으로 가고 칩이 사라진다", async () => {
    const { qc, scrollTo, atEnd, scroller } = setup(timelineOf(range(1, 40)));
    await waitFor(() => expect(atEnd()).toBe(true));
    await scrollTo(300);
    act(() => updateTimeline(qc, CH, CH, (t) => range(41, 42).reduce(upsert, t)));
    const chip = await screen.findByRole("button", { name: "새 메시지 2개" });
    expect(chip.closest("[aria-live=polite]")).not.toBeNull();
    expect(scroller().scrollTop).toBe(300);
    expect(screen.queryByText("본문 42")).toBeNull();

    await userEvent.click(chip);
    await waitFor(() => expect(atEnd()).toBe(true));
    expect(screen.getByText("본문 42")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /새 메시지/ })).toBeNull();
    expect(screen.getByRole("region", { name: "메시지" })).toHaveFocus();
  });

  describe("스레드를 크게 보는 동안 숨었다 다시 보인다", () => {
    const wait = (ms: number) =>
      act(async () => {
        await new Promise((r) => setTimeout(r, ms));
      });
    /** 브라우저처럼 — 숨은 동안 크기·자리가 0 으로 읽히고, 다시 보이면 scroll 이벤트 없이 그 자리다 */
    function hide(el: HTMLElement) {
      const zero = { configurable: true, get: () => 0, set: () => {} };
      for (const key of ["scrollTop", "scrollHeight", "clientHeight"]) Object.defineProperty(el, key, zero);
      Object.defineProperty(el, "scrollTo", { configurable: true, value: () => {} });
      return () => {
        for (const key of ["scrollTop", "scrollHeight", "clientHeight", "scrollTo"])
          delete (el as unknown as Record<string, unknown>)[key];
      };
    }
    const shown = (el: HTMLElement) =>
      [...el.querySelectorAll<HTMLElement>("[data-index]")].filter((row) => {
        const start = Number(/translateY\(([\d.]+)px\)/.exec(row.style.transform)?.[1]);
        return start + ROW > el.scrollTop && start < el.scrollTop + RECT.height;
      }).length;

    it("스크롤 직후에 숨어도 다시 보이면 보던 자리의 행이 그려져 있다", async () => {
      const { scroller, scrollTo, atEnd } = setup(timelineOf(range(1, 100)));
      await waitFor(() => expect(atEnd()).toBe(true));
      await wait(200);
      await scrollTo(3_000);
      const show = hide(scroller());
      // virtual-core 는 마지막 scroll 150ms 뒤에 자리를 한 번 더 읽는다
      await wait(200);
      show();
      await wait(50);
      expect(scroller().scrollTop).toBe(3_000);
      expect(shown(scroller())).toBeGreaterThanOrEqual(RECT.height / ROW);
    });

    it.each([
      ["올려 읽던 사람은 그 자리", 3_000],
      ["끝에 서 있던 사람은 끝", undefined],
    ])("숨은 동안 새 글이 와도 돌아오면 — %s", async (_, top) => {
      const { qc, scroller, scrollTo, atEnd } = setup(timelineOf(range(1, 100)));
      await waitFor(() => expect(atEnd()).toBe(true));
      if (top !== undefined) await scrollTo(top);
      await wait(200);
      const show = hide(scroller());
      for (const n of [101, 102, 103])
        act(() => updateTimeline(qc, CH, CH, (t) => upsert(t ?? emptyTimeline(), range(n, n)[0]!)));
      await wait(200);
      show();
      // 다시 보이면 크기가 생긴 것을 ResizeObserver 가 알린다
      act(() => setViewportHeight(RECT.height));
      await wait(200);
      if (top === undefined) {
        expect(atEnd()).toBe(true);
        expect(screen.getByText("본문 103")).toBeInTheDocument();
      } else expect(scroller().scrollTop).toBe(top);
      expect(shown(scroller())).toBeGreaterThanOrEqual(RECT.height / ROW);
    });

    it("숨은 동안 온 크기 0 으로 재어 둔 행 높이를 잃지 않는다", async () => {
      // 크기를 실어 알린다 — 숨은 행은 폭도 0 이다
      let width = RECT.width;
      const Base = globalThis.ResizeObserver;
      globalThis.ResizeObserver = class extends Base {
        constructor(cb: ResizeObserverCallback) {
          super((entries, observer) =>
            cb(
              entries.map(({ target }) => ({
                target,
                borderBoxSize: [
                  {
                    inlineSize: width,
                    blockSize: width === 0 ? 0 : (target as HTMLElement).offsetHeight,
                  },
                ],
              })) as unknown as ResizeObserverEntry[],
              observer,
            ),
          );
        }
      };
      const { scroller, atEnd } = setup(timelineOf(range(1, 40)));
      await waitFor(() => expect(atEnd()).toBe(true));
      const height = scroller().scrollHeight;
      width = 0;
      act(() => remeasureRows());
      await wait(50);
      expect(scroller().scrollHeight).toBe(height);
    });
  });

  it("사본에서 복원한 타임라인(lastSeq 0)은 위로 올려도 가진 메시지를 새 메시지로 세지 않는다 — 그 뒤 온 것만", async () => {
    const { qc, scrollTo, atEnd } = setup({ ...timelineOf(range(1, 40)), lastSeq: 0 });
    await waitFor(() => expect(atEnd()).toBe(true));
    await scrollTo(300);
    await act(() => new Promise((r) => setTimeout(r, 10)));
    expect(screen.queryByRole("button", { name: /새 메시지/ })).toBeNull();
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(41, 41)[0] as Message)));
    await screen.findByRole("button", { name: "새 메시지 1개" });
  });

  it("스크롤해서 맨 아래로 돌아오면 칩이 사라진다", async () => {
    const { qc, scrollTo, scroller } = setup(timelineOf(range(1, 40)));
    await scrollTo(300);
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(41, 41)[0] as Message)));
    await screen.findByRole("button", { name: "새 메시지 1개" });
    await scrollTo(scroller().scrollHeight);
    await waitFor(() => expect(screen.queryByRole("button", { name: /새 메시지/ })).toBeNull());
  });

  it("내가 보낸 항목(보내는 중)이 붙으면 위에 있어도 끝으로 간다", async () => {
    const { qc, scrollTo, atEnd } = setup(timelineOf(range(1, 40)));
    await scrollTo(300);
    act(() =>
      updateTimeline(qc, CH, CH, (t) =>
        addPending(t, {
          clientMsgId: "c-1",
          channelId: CH,
          bodyMd: "내 말",
          createdAt: new Date().toISOString(),
          state: "sending",
        }),
      ),
    );
    await waitFor(() => expect(atEnd()).toBe(true));
    expect(screen.getByText("내 말")).toBeInTheDocument();
  });

  it("맨 위 근처에 닿으면 과거 페이지(beforeSeq=가장 옛 seq, limit 50)를 앞에 붙이고 보던 자리를 유지한다", async () => {
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ messages: range(1, 50), hasMore: false }), { status: 200 }),
    );
    const { qc, scrollTo, scroller } = setup(timelineOf(range(51, 80), true));
    await waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
    await scrollTo(100);
    await waitFor(() => expect(qc.getQueryData<Timeline>(qk.timeline(CH, CH))?.items).toHaveLength(80));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `/api/v1/orgs/default/conversations/${CH}/messages?limit=50&beforeSeq=51`,
    );
    expect(qc.getQueryData<Timeline>(qk.timeline(CH, CH))?.hasOlder).toBe(false);
    // 붙은 행: 메시지 50 + 맨 위 날짜 구분선 1 — 그만큼 아래로 옮겨 같은 행이 같은 자리에 보인다
    await waitFor(() => expect(scroller().scrollTop).toBe(100 + 51 * ROW));
    expect(screen.getByText("본문 52")).toBeInTheDocument();
  });

  it("과거 페이지 실패는 토스트 한 번, 맨 위 구역을 벗어났다 돌아오기 전에는 다시 부르지 않는다", async () => {
    const error = vi.spyOn(toast, "error");
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ code: "INTERNAL", message: "터졌다" }), { status: 500 }),
    );
    const { scrollTo, scroller } = setup(timelineOf(range(51, 80), true));
    await waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
    await scrollTo(100);
    await waitFor(() => expect(error).toHaveBeenCalledWith("터졌다"));
    await scrollTo(50);
    await scrollTo(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);

    await scrollTo(800);
    await scrollTo(100);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("과거 페이지 401 은 토스트 없이 앱의 401 처리(로그인)를 한 번 부른다", async () => {
    const error = vi.spyOn(toast, "error");
    const onUnauthorized = vi.fn();
    const unregister = registerUnauthorized(onUnauthorized);
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ code: "UNAUTHORIZED", message: "로그인이 필요하다" }), { status: 401 }),
    );
    const { scrollTo, scroller } = setup(timelineOf(range(51, 80), true));
    await waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
    await scrollTo(100);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
    await scrollTo(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    unregister();
  });

  it("과거 페이지 네트워크 실패는 공용 id 「network」 토스트", async () => {
    const error = vi.spyOn(toast, "error");
    fetchMock.mockImplementation(async () => {
      throw new TypeError("Failed to fetch");
    });
    const { scrollTo, scroller } = setup(timelineOf(range(51, 80), true));
    await waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
    await scrollTo(100);
    await waitFor(() => expect(error).toHaveBeenCalledWith("서버에 연결할 수 없습니다", { id: "network" }));
  });

  it("더 옛 메시지가 없으면(hasOlder false) 맨 위에서도 부르지 않는다", async () => {
    const { scrollTo, scroller } = setup(timelineOf(range(1, 40)));
    await waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
    await scrollTo(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("버블은 확정 메시지 뒤, 보내는 중 앞에 그린다", async () => {
    const qc = authorsClient();
    qc.setQueryData(
      qk.timeline(CH, CH),
      addPending(timelineOf(range(1, 2)), {
        clientMsgId: "c-1",
        channelId: CH,
        bodyMd: "내 말",
        createdAt: new Date().toISOString(),
        state: "sending",
      }),
    );
    const { container } = renderWithClient(
      <MessageList
        channelId={CH}
        conversationId={CH}
        initialRect={RECT}
        bubbleRunIds={[RUN]}
        bubbles={(runId) => <div data-testid="bubble">버블 {runId}</div>}
      />,
      qc,
    );
    await screen.findByTestId("bubble");
    const text = container.textContent ?? "";
    expect(text.indexOf("본문 2")).toBeLessThan(text.indexOf(`버블 ${RUN}`));
    expect(text.indexOf(`버블 ${RUN}`)).toBeLessThan(text.indexOf("내 말"));
  });

  it("끝에 붙은 채 마지막 행이 다른 key 로 바뀌면(버블 → 확정 메시지, 보내는 중 → 확정) 끝에 그대로 붙는다", async () => {
    // 행 높이를 추정(64)과 다르게 — 새 key 행이 추정으로 먼저 잡혔다 재어지는 경로
    restore();
    restore = stubScrollLayout({ ...RECT, rowHeight: 55 });
    // 앱처럼 버블 목록을 타임라인에서 끌어낸다 — 확정 답이 들어오는 커밋에서 버블이 함께 빠진다
    function Harness() {
      const t = useTimeline(CH, CH);
      const answered = t?.items.some((m) => m.runId === RUN) ?? false;
      const ids = useMemo(() => (answered ? [] : [RUN]), [answered]);
      return (
        <MessageList
          channelId={CH}
          conversationId={CH}
          initialRect={RECT}
          bubbleRunIds={ids}
          bubbles={(runId) => <div data-testid="bubble">버블 {runId}</div>}
        />
      );
    }
    const qc = authorsClient();
    qc.setQueryData(qk.timeline(CH, CH), timelineOf(range(1, 40)));
    const { container } = renderWithClient(<Harness />, qc);
    const scroller = container.querySelector("[data-scroller]") as HTMLElement;
    const gap = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    // 앞선 스크롤이 멎은 뒤에 바꾼다 — virtual-core 는 스크롤 직후(150ms)에는 새 행을 재지 않고, 앞선 끝 맞추기가
    // 아직 돌고 있으면 어긋남을 대신 메워 결함이 가려진다(실물에서는 답이 오기 한참 전에 멎어 있다)
    const settle = () => act(() => new Promise((r) => setTimeout(r, 300)));

    await screen.findByTestId("bubble");
    await waitFor(() => expect(gap()).toBe(0));

    await settle();
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(41, 41, { runId: RUN })[0] as Message)));
    await waitFor(() => expect(screen.queryByTestId("bubble")).toBeNull());
    expect(screen.getByText("본문 41")).toBeInTheDocument();
    // 교체 뒤 끝에 그대로 — 고치기 전에는 9px 이 남는다(부하에서 늦어도 거짓 실패가 나지 않게 waitFor)
    await waitFor(() => expect(gap()).toBe(0));

    // 보내는 중 항목이 확정되는 교체도 같은 경로
    const clientMsgId = "c-last";
    act(() =>
      updateTimeline(qc, CH, CH, (t) =>
        addPending(t, {
          clientMsgId,
          channelId: CH,
          bodyMd: "내 말",
          createdAt: new Date().toISOString(),
          state: "sending",
        }),
      ),
    );
    await waitFor(() => expect(gap()).toBe(0));
    await settle();
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, msg(42, { clientMsgId, bodyMd: "내 말" }))));
    await waitFor(() => expect(screen.queryByRole("status", { name: "보내는 중" })).toBeNull());
    // 이 경로는 jsdom 에서 고치기 전에도 0 이다 — 회귀 방지용(실물 확인은 태스크 13)
    await waitFor(() => expect(gap()).toBe(0));
  });

  it("초점이 든 행은 새 글에 밀려 범위 밖으로 나가도 그대로 그린다 — 초점이 body 로 떨어지지 않는다", async () => {
    const { qc, atEnd, container } = setup(timelineOf(range(1, 40)));
    await waitFor(() => expect(atEnd()).toBe(true));
    const row = () =>
      [...container.querySelectorAll<HTMLElement>("[data-index]")].find((el) =>
        el.textContent?.includes("본문 40"),
      );
    const button = await within(row() as HTMLElement).findByRole("button", { name: "반응 추가" });
    act(() => button.focus());
    expect(document.activeElement).toBe(button);

    // 끝에 붙은 채 새 글 40개가 몰려 들어온다 — 따라 내려가면 「본문 40」 은 보이는 범위·overscan 밖이다
    act(() => updateTimeline(qc, CH, CH, (t) => range(41, 80).reduce((acc, m) => upsert(acc, m), t)));
    await waitFor(() => expect(screen.getByText("본문 80")).toBeInTheDocument());
    await waitFor(() => expect(atEnd()).toBe(true));
    // 범위 밖 다른 행(본문 39)은 그리지 않는다 — 초점 행 하나만 더 그린다
    expect(screen.queryByText("본문 39")).toBeNull();
    expect(row()).toBeDefined();
    expect(document.activeElement).toBe(button);
    expect(button.isConnected).toBe(true);
  });

  it("초점이 목록을 떠나면 그 행을 더 붙잡지 않는다", async () => {
    const { qc, atEnd, container } = setup(timelineOf(range(1, 40)));
    await waitFor(() => expect(atEnd()).toBe(true));
    const row = [...container.querySelectorAll<HTMLElement>("[data-index]")].find((el) =>
      el.textContent?.includes("본문 40"),
    ) as HTMLElement;
    const outside = document.createElement("button");
    document.body.append(outside);
    onTestFinished(() => outside.remove());
    const add = await within(row).findByRole("button", { name: "반응 추가" });
    act(() => add.focus());
    await act(async () => {
      outside.focus();
      await Promise.resolve();
    });

    act(() => updateTimeline(qc, CH, CH, (t) => range(41, 80).reduce((acc, m) => upsert(acc, m), t)));
    await waitFor(() => expect(screen.getByText("본문 80")).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText("본문 40")).toBeNull());
  });

  describe("줄에서 연 대화상자는 새 글에 줄이 밀려나도 남는다", () => {
    const ATTACHMENTS: Message["attachments"] = [
      {
        id: uid(900),
        kind: "image",
        name: "사진.png",
        mime: "image/png",
        size: 10,
        url: `artifact://${uid(900)}`,
        width: 10,
        height: 10,
      },
      {
        id: uid(901),
        kind: "file",
        name: "메모.txt",
        mime: "text/plain",
        size: 10,
        url: `artifact://${uid(901)}`,
      },
    ];
    /** 마지막 글(본문 40)이 내 글이고 첨부가 있다. `flood` 는 새 글을 몰아 넣어 그 줄을 범위 밖으로 민다 */
    async function open40() {
      const mine = msg(40, {
        authorType: "user",
        authorId: USER,
        bodyMd: "본문 40",
        attachments: ATTACHMENTS,
      });
      const view = setup(timelineOf([...range(1, 39), mine]));
      await waitFor(() => expect(view.atEnd()).toBe(true));
      let last = 40;
      const flood = async (n = 40) => {
        const items = range(last + 1, last + n);
        last += n;
        act(() => updateTimeline(view.qc, CH, CH, (t) => items.reduce((acc, m) => upsert(acc, m), t)));
        await waitFor(() => expect(screen.getByText(`본문 ${last}`)).toBeInTheDocument());
        await waitFor(() => expect(view.atEnd()).toBe(true));
        // 이웃 줄은 그리지 않는다 — 범위 밖으로 밀렸다
        expect(screen.queryByText("본문 39")).toBeNull();
      };
      const row = within(screen.getByText("본문 40").closest<HTMLElement>("[data-index]") as HTMLElement);
      return { ...view, flood, row };
    }
    /** 초점이 목록 밖의 요소로 간다 */
    async function leave() {
      const outside = document.createElement("button");
      document.body.append(outside);
      onTestFinished(() => outside.remove());
      await act(async () => {
        outside.focus();
        await Promise.resolve();
      });
    }

    // `fireEvent.click` 은 누른 단추에 초점을 주지 않는다 — WebKit 에서 마우스로 연 것과 같다
    it.each([
      ["사진", /사진\.png/, "사진.png"],
      ["파일", /메모\.txt 보기/, "메모.txt"],
    ])("%s 보기 — 닫으면 초점이 연 단추로, 그 뒤 초점이 떠나면 줄을 놓는다", async (_, button, title) => {
      const { row, flood } = await open40();
      const trigger = row.getByRole("button", { name: button });
      fireEvent.click(trigger);
      const viewer = await screen.findByRole("dialog", { name: title });

      await flood();
      expect(viewer.isConnected).toBe(true);
      expect(viewer.contains(document.activeElement)).toBe(true);

      fireEvent.click(within(viewer).getByRole("button", { name: "닫기" }));
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      await flood();
      expect(document.activeElement).toBe(trigger);

      await leave();
      await flood();
      await waitFor(() => expect(screen.queryByText("본문 40")).toBeNull());
    });

    it("닫으며 초점을 돌려줄 때 스크롤하지 않는다 — 끝에 있던 사람은 끝에 남아 새 글을 따라간다", async () => {
      const { row, flood, scroller, atEnd } = await open40();
      const trigger = row.getByRole("button", { name: /사진\.png/ });
      // jsdom 의 focus 는 스크롤하지 않는다 — 브라우저처럼 그 줄(40번째)로 간다
      const focus = trigger.focus.bind(trigger);
      vi.spyOn(trigger, "focus").mockImplementation((options) => {
        focus(options);
        if (!options?.preventScroll) scroller().scrollTop = 39 * ROW;
      });
      fireEvent.click(trigger);
      const viewer = await screen.findByRole("dialog", { name: "사진.png" });
      await flood();
      // 이 창 안에서는 virtual-core 가 스스로 끝으로 되돌려 결함을 가린다
      await pastVirtualizerReconcile();
      fireEvent.click(within(viewer).getByRole("button", { name: "닫기" }));
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      expect(atEnd()).toBe(true);
      await flood();
    });

    it("창 안에서 초점이 갈 곳을 잃어도 창이 떠 있는 동안은 남는다", async () => {
      const { row, flood } = await open40();
      fireEvent.click(row.getByRole("button", { name: /사진\.png/ }));
      const viewer = await screen.findByRole("dialog", { name: "사진.png" });
      // 누른 단추가 잠기면 브라우저가 초점을 body 로 뺀다. jsdom 의 blur 는 초점 가둠이 되돌려 흉내만 낸다
      const active = vi.spyOn(document, "activeElement", "get").mockReturnValue(document.body);
      await act(async () => {
        fireEvent.focusOut(viewer.querySelector("button") as HTMLElement);
        await Promise.resolve();
      });
      await flood();
      active.mockRestore();
      expect(viewer.isConnected).toBe(true);
    });

    it("글 지우기 확인도 남는다", async () => {
      const user = userEvent.setup();
      const { row, flood } = await open40();
      const more = await row.findByRole("button", { name: "더 보기" });
      // jsdom 에서는 메뉴를 키보드로 연다
      act(() => more.focus());
      await user.keyboard("{Enter}");
      await user.click(await screen.findByRole("menuitem", { name: "삭제" }));
      const confirm = await screen.findByRole("alertdialog", { name: "메시지를 삭제할까요?" });
      await flood();
      expect(confirm.isConnected).toBe(true);
      await user.click(within(confirm).getByRole("button", { name: "취소" }));
      await waitFor(() => expect(document.activeElement).toBe(more));
    });

    it("메뉴는 붙들지 않는다 — 연 단추를 따라 화면 밖으로 나가 보이지 않는 채 열려 있게 된다", async () => {
      const user = userEvent.setup();
      const { row, flood } = await open40();
      const more = await row.findByRole("button", { name: "더 보기" });
      act(() => more.focus());
      await user.keyboard("{Enter}");
      // 마우스로 열면 초점이 메뉴 자신에 머문다 — 키보드로 열 때처럼 항목으로 옮겨 가며 줄을 놓지 않는다
      fireEvent.focusIn(await screen.findByRole("menu"));
      await flood();
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    });

    it("목록을 품은 대화상자(폰의 스레드 시트)는 줄에서 연 창이 아니다 — 그 안의 다른 칸으로 가면 줄을 놓는다", async () => {
      const { flood, row, container } = await open40();
      container.setAttribute("role", "dialog");
      container.dataset.state = "open";
      const other = document.createElement("button");
      container.append(other);
      const more = await row.findByRole("button", { name: "더 보기" });
      act(() => more.focus());
      await act(async () => {
        other.focus();
        await Promise.resolve();
      });
      await flood();
      await waitFor(() => expect(screen.queryByText("본문 40")).toBeNull());
    });

    it("보던 글이 지워지면 창이 닫힌다", async () => {
      const { qc, row } = await open40();
      fireEvent.click(row.getByRole("button", { name: /사진\.png/ }));
      await screen.findByRole("dialog", { name: "사진.png" });
      act(() =>
        updateTimeline(qc, CH, CH, (t) =>
          upsert(
            t,
            msg(40, {
              authorType: "user",
              authorId: USER,
              bodyMd: "",
              attachments: [],
              deletedAt: new Date().toISOString(),
            }),
          ),
        ),
      );
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });
  });

  it("채널을 옮기면 칩·스크롤 상태를 새로 시작한다", async () => {
    const qc = authorsClient();
    qc.setQueryData(qk.timeline(CH, CH), timelineOf(range(1, 40)));
    qc.setQueryData(qk.timeline(CH2, CH2), timelineOf(range(1, 40, { channelId: CH2 })));
    const view = renderWithClient(<MessageList channelId={CH} conversationId={CH} initialRect={RECT} />, qc);
    const scroller = () => view.container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
    // 휠 = 사용자가 스크롤을 잡았다는 신호 — 이것 없이 scrollTop 만 옮기면 첫 붙임(settle)이 아직 살아 있을 때
    // 다음 프레임에 끝으로 되돌려 칩이 뜨지 않는다(부하에서 20회 중 1회). 이 파일의 다른 scroll 과 같은 방식
    await act(async () => {
      scroller().dispatchEvent(new Event("wheel"));
      scroller().scrollTop = 300;
      await new Promise((r) => setTimeout(r, 10));
    });
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(41, 41)[0] as Message)));
    await screen.findByRole("button", { name: "새 메시지 1개" });

    view.rerender(<MessageList channelId={CH2} conversationId={CH2} initialRect={RECT} />);
    expect(screen.queryByRole("button", { name: /새 메시지/ })).toBeNull();
    await waitFor(() => expect(scroller().scrollTop).toBe(scroller().scrollHeight - scroller().clientHeight));
  });
});

describe("MessageList 승인 카드", () => {
  beforeEach(() => useApprovalStore.getState().reset());
  afterEach(() => useApprovalStore.getState().reset());

  /** 메시지 seq 1·2 는 08:00:01·08:00:02(msg 픽스처) — 승인 시각은 그 사이·그 뒤로 준다 */
  const between = "2027-01-15T08:00:01.500Z";
  const after = "2027-01-15T08:00:30.000Z";

  it("버블이 없는 런의 미해결 승인은 메시지 흐름 맨 아래에 카드로 뜬다 — 같은 승인이 두 번 와도 하나", async () => {
    act(() => {
      useApprovalStore.getState().apply(approval({ createdAt: after, toolCallId: undefined }));
      // 같은 승인의 둘째 프레임(p2-t6 Ruling C)
      useApprovalStore.getState().apply(approval({ createdAt: after, toolCallId: "toolu_77" }));
    });
    const { container } = setup(timelineOf(range(1, 2)));

    const cards = await screen.findAllByRole("group", { name: /승인 요청/ });
    expect(cards).toHaveLength(1);
    expect(screen.getByRole("button", { name: "이번만 허용" })).toBeInTheDocument();
    const text = container.textContent ?? "";
    expect(text.indexOf("본문 2")).toBeLessThan(text.indexOf("claude-cli native tool: Write"));
  });

  it("확정된 승인 카드는 사라지지 않고 결정 자리(decidedAt)에 결과로 남는다", async () => {
    act(() =>
      useApprovalStore.getState().apply(
        approval({
          createdAt: after,
          status: "allowed",
          decision: "allow-once",
          reason: "user",
          decidedAt: between,
        }),
      ),
    );
    const { container } = setup(timelineOf(range(1, 2)));

    await screen.findByRole("group", { name: /승인 요청/ });
    expect(screen.getByText("허용됨")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "이번만 허용" })).not.toBeInTheDocument();
    // 두 메시지 사이 — 시간 순서 자리에 남는다
    const text = container.textContent ?? "";
    expect(text.indexOf("본문 1")).toBeLessThan(text.indexOf("claude-cli native tool: Write"));
    expect(text.indexOf("claude-cli native tool: Write")).toBeLessThan(text.indexOf("본문 2"));
  });

  describe("요청한 런 안(버블·글)", () => {
    const FIN = uid(12);
    const RB = uid(302);
    const question = msg(1, { bodyMd: "@dev 봐줘" });
    const second = msg(2, { bodyMd: "@fin 도 봐줘" });
    beforeEach(() => useRunStore.getState().reset());
    afterEach(() => useRunStore.getState().reset());

    function Live({ entryReadSeq }: { entryReadSeq?: number }) {
      const bubbleRunIds = useChannelBubbles(CH, CH);
      return (
        <MessageList
          channelId={CH}
          conversationId={CH}
          entryReadSeq={entryReadSeq}
          initialRect={RECT}
          bubbleRunIds={bubbleRunIds}
          bubbles={(runId, slots) => <StreamingBubble runId={runId} slots={slots} />}
        />
      );
    }
    /** 런 둘(dev·fin)이 저마다 다른 글로 불려 승인을 기다린다 */
    function drawTwo() {
      act(() => {
        const { applyState } = useRunStore.getState();
        for (const [id, agentId, trigger] of [
          [RUN, AGENT, question.id],
          [RB, FIN, second.id],
        ] as const)
          applyState(
            runState({
              id,
              agentId,
              status: "awaiting_approval",
              rootMessageId: trigger,
              triggerMessageId: trigger,
            }),
          );
        useApprovalStore.getState().apply(approval({ runId: RUN, title: "카드 A" }));
        useApprovalStore
          .getState()
          .apply(approval({ id: APPROVAL2, agentId: FIN, runId: RB, title: "카드 B" }));
      });
      const qc = authorsClient([
        DEV,
        { ...DEV, id: FIN, handle: "fin", name: "Fin", providerAgentId: "fin" },
      ]);
      subscribedWith(qc, qk.timeline(CH, CH), timelineOf([question, second]));
      return { ...renderWithClient(<Live />, qc), qc };
    }
    const card = (title: string) => screen.getByRole("group", { name: `승인 요청: ${title}` });
    const bubble = (root: HTMLElement, runId: string) =>
      root.querySelector<HTMLElement>(`[data-run-id="${runId}"]`);
    const allow = (over: Parameters<typeof approval>[0] = {}) =>
      act(() =>
        useApprovalStore.getState().apply(
          approval({
            runId: RUN,
            title: "카드 A",
            status: "allowed",
            decision: "allow-once",
            decidedAt: after,
            ...over,
          }),
        ),
      );

    it("버블 둘이 기다리면 카드는 각자의 버블 안에 하나씩 — 허용돼도 그 버블 안에 남는다", async () => {
      const { container } = drawTwo();
      await waitFor(() => expect(bubble(container, RUN)).toContainElement(card("카드 A")));
      expect(bubble(container, RB)).toContainElement(card("카드 B"));
      expect(screen.getAllByRole("group", { name: /승인 요청/ })).toHaveLength(2);

      allow();
      expect(within(bubble(container, RUN) as HTMLElement).getByText("허용됨")).toBeInTheDocument();
      expect(screen.getAllByRole("group", { name: /승인 요청/ })).toHaveLength(2);
    });

    it("답이 오고 버블이 내려가면 확정된 카드는 그 글의 행 안에 있고, 카드에 있던 초점도 따라간다", async () => {
      const { container, qc } = drawTwo();
      await waitFor(() => expect(bubble(container, RUN)).not.toBeNull());
      allow();
      act(() => card("카드 A").querySelector<HTMLElement>('[data-slot="approval-outcome"]')?.focus());
      const answer = msg(3, { authorType: "agent", authorId: AGENT, runId: RUN, bodyMd: "답 A" });
      act(() => {
        updateTimeline(qc, CH, CH, (t) => upsert(t, answer));
        useRunStore.getState().applyState(runState({ status: "done" }));
      });
      await waitFor(() => expect(bubble(container, RUN)).toBeNull());
      const row = screen.getByText("답 A").closest("[data-index]");
      expect(row).toContainElement(card("카드 A"));
      expect(screen.getAllByRole("group", { name: "승인 요청: 카드 A" })).toHaveLength(1);
      expect(document.activeElement).toBe(card("카드 A").querySelector('[data-slot="approval-outcome"]'));
    });

    it("이미 있던 글에 카드가 나중에 붙어도 그 글의 행에 그린다 — 답이 먼저 오고 버블이 뒤에 내려갈 때", async () => {
      const { container, qc } = drawTwo();
      await waitFor(() => expect(bubble(container, RUN)).not.toBeNull());
      allow();
      const answer = msg(3, { authorType: "agent", authorId: AGENT, runId: RUN, bodyMd: "답 A" });
      act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, answer)));
      const row = (await screen.findByText("답 A")).closest("[data-index]");
      expect(row).not.toContainElement(card("카드 A"));
      expect(bubble(container, RUN)).toContainElement(card("카드 A"));

      act(() => useRunStore.getState().applyState(runState({ status: "done" })));
      await waitFor(() => expect(bubble(container, RUN)).toBeNull());
      expect(screen.getByText("답 A").closest("[data-index]")).toContainElement(card("카드 A"));
    });

    describe("버블이 글로 바뀔 때 읽던 자리", () => {
      const CARD = 146;
      const BODY = 119;
      /** 마지막 글이 ROW 보다 더 큰 만큼 — 시험이 줄인다 */
      let extra = 0;
      /** 버블 = 부른 글 줄·머리·글(190) + 카드, 답 = 119(+ 카드), 나머지는 ROW */
      const heightOf = (row: HTMLElement) =>
        (row.querySelector("[data-run-id]") ? 190 : row.textContent?.includes("답 A") ? BODY : ROW) +
        (row.textContent?.includes("본문 40") ? extra : 0) +
        (row.querySelector("[data-approval-id]") ? CARD : 0);

      /** 행마다 다른 높이와, 내용이 짧아지면 scrollTop 을 끝으로 자르는 것(브라우저가 배치 때 한다)까지 흉내 낸다 */
      function stubTallRows() {
        const proto = HTMLElement.prototype;
        const [height, top] = (["offsetHeight", "scrollTop"] as const).map(
          (k) => Object.getOwnPropertyDescriptor(proto, k) as PropertyDescriptor,
        ) as [PropertyDescriptor, PropertyDescriptor];
        const clamp = (el: HTMLElement) => {
          const max = el.scrollHeight - el.clientHeight;
          if ((top.get?.call(el) as number) > max) top.set?.call(el, max);
        };
        Object.defineProperties(proto, {
          offsetHeight: {
            configurable: true,
            get(this: HTMLElement) {
              const scroller = this.closest<HTMLElement>("[data-scroller]");
              if (scroller) clamp(scroller);
              return this.hasAttribute("data-index") ? heightOf(this) : height.get?.call(this);
            },
          },
          scrollTop: {
            configurable: true,
            get(this: HTMLElement) {
              if (this.hasAttribute("data-scroller")) clamp(this);
              return top.get?.call(this);
            },
            set(this: HTMLElement, value: number) {
              top.set?.call(this, value);
            },
          },
        });
        // 알릴 때의 높이를 싣는다 — virtual-core 는 한 프레임 뒤에 쓰므로 그 사이 바뀐 높이는 낡은 값으로 들어온다
        const Base = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class extends Base {
          constructor(cb: ResizeObserverCallback) {
            super((entries, observer) =>
              cb(
                entries.map(({ target }) => ({
                  target,
                  borderBoxSize: [
                    { blockSize: (target as HTMLElement).offsetHeight, inlineSize: RECT.width },
                  ],
                })) as unknown as ResizeObserverEntry[],
                observer,
              ),
            );
          }
        };
      }

      /**
       * 브라우저는 scroll 을 프레임에 한 번, 마지막 자리로만 알린다. 흉내는 움직일 때마다 알려, 중간 자리(끝에 갔다가 안 읽은 자리로 되돌아옴)를
       * 사람이 올린 것으로 읽는지가 돌릴 때마다 갈린다 — 멎을 때까지 붙잡았다가 한 번만 알린다. 버블이 그려지기 전의 것은 보낸다
       * (virtual-core 가 그릴 범위를 그것으로 안다)
       */
      const swallow = (e: Event) => {
        if (bubble(document.body, RUN)) e.stopPropagation();
      };
      const holdScroll = () => {
        window.addEventListener("scroll", swallow, true);
        onTestFinished(() => window.removeEventListener("scroll", swallow, true));
      };
      const releaseScroll = (el: HTMLElement) =>
        act(async () => {
          window.removeEventListener("scroll", swallow, true);
          el.dispatchEvent(new Event("scroll"));
        });

      /**
       * 끝에서 그만큼 올린 채(또는 안 읽은 자리로 열거나 링크로 간 채) 답이 오고 버블이 내려간다 — 움직인 거리와,
       * 버블이 내려가기 앞뒤의 끝까지 남은 거리
       */
      async function settleAt(
        from: number | { unreadAfter: number } | { jumpTo: number },
        end: "later" | "nextCommit" | "sameCommit" | "pushed" | "shrunk" = "later",
      ) {
        const up = typeof from === "number" ? from : 0;
        const unreadAfter = typeof from === "object" && "unreadAfter" in from ? from.unreadAfter : undefined;
        stubTallRows();
        extra = end === "shrunk" ? 100 : 0;
        act(() => {
          useRunStore.getState().applyState(
            runState({
              status: "awaiting_approval",
              rootMessageId: question.id,
              triggerMessageId: question.id,
            }),
          );
          useApprovalStore.getState().apply(approval({ runId: RUN, title: "카드 A" }));
        });
        const qc = authorsClient();
        subscribedWith(qc, qk.timeline(CH, CH), timelineOf([question, ...range(2, 40)]));
        if (unreadAfter !== undefined) holdScroll();
        const { container } = renderWithClient(<Live entryReadSeq={unreadAfter} />, qc);
        const el = container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
        const gap = () => el.scrollHeight - el.scrollTop - el.clientHeight;
        /** 브라우저처럼 잰 크기를 프레임마다 알리고 배치를 다시 한다 */
        const frames = () =>
          act(async () => {
            for (let i = 0; i < 12; i++) {
              remeasureRows();
              void el.scrollTop;
              await new Promise((r) => setTimeout(r, 20));
            }
          });
        await waitFor(() => expect(bubble(container, RUN)).not.toBeNull());
        await frames();
        if (unreadAfter !== undefined) await releaseScroll(el);
        await pastVirtualizerReconcile();
        if (unreadAfter === undefined) expect(gap()).toBe(0);
        else expect(gap()).toBeGreaterThan(80);
        if (typeof from === "object" && "jumpTo" in from) {
          // 같은 프레임에 글도 길어진다 — 길이가 바뀌어, 위로 움직인 것만으로는 떠난 줄 모른다
          onTestFinished(() => useJumpStore.setState({ targets: {} }));
          holdScroll();
          extra = 20;
          await frames();
          act(() => requestJump({ conversationId: CH, messageId: msg(from.jumpTo).id, seq: from.jumpTo }));
          await frames();
          await releaseScroll(el);
          expect(gap()).toBeGreaterThan(80);
        }
        if (up > 0)
          await act(async () => {
            el.dispatchEvent(new Event("wheel"));
            el.scrollTop -= up;
            await new Promise((r) => setTimeout(r, 10));
          });
        await frames();
        allow();
        const answer = msg(41, { authorType: "agent", authorId: AGENT, runId: RUN, bodyMd: "답 A" });
        act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, answer)));
        if (end === "later" || end === "pushed" || end === "shrunk") await frames();
        if (end === "nextCommit") {
          // 답의 높이를 알리고 virtual-core 가 그것을 쓰기 전 — 카드 없는 낡은 높이가 카드가 붙은 뒤에 들어온다
          await screen.findByText("답 A");
          remeasureRows();
        }
        const before = el.scrollTop;
        if (end === "pushed") {
          // 카드가 빠지며 줄어드는 길이(버블 − 카드)보다 더 밀려나야 되돌아왔는지 갈린다
          act(() => updateTimeline(qc, CH, CH, (t) => range(42, 44).reduce((acc, m) => upsert(acc, m), t)));
          await frames();
          await act(async () => void el.dispatchEvent(new Event("scroll")));
        }
        if (end === "shrunk") {
          // 글이 짧아져 끝이 당겨지고, 그 scroll 이 오기 전에 글이 늘어난다 — 손대지 않았는데 scrollTop 은 줄었다
          holdScroll();
          extra = 0;
          await frames();
          act(() => updateTimeline(qc, CH, CH, (t) => range(42, 45).reduce((acc, m) => upsert(acc, m), t)));
          await frames();
          await releaseScroll(el);
        }
        const pushed = gap();
        act(() => useRunStore.getState().applyState(runState({ status: "done" })));
        await waitFor(() => expect(bubble(container, RUN)).toBeNull());
        await frames();
        expect(screen.getByText("답 A").closest("[data-index]")).toContainElement(card("카드 A"));
        return { moved: el.scrollTop - before, pushed, gap: gap() };
      }

      it.each([150, 180, 220, 280, 400])("끝에서 %dpx 올린 사람은 그 자리", async (up) => {
        expect((await settleAt(up)).moved).toBe(0);
      });

      it.each([
        ["답을 그린 바로 뒤에", "nextCommit", 180],
        ["답을 그린 바로 뒤에", "nextCommit", 220],
        ["답과 함께 한 번에", "sameCommit", 220],
        ["답과 함께 한 번에", "sameCommit", 280],
      ] as const)("%s 버블이 내려가도(%s) 끝에서 %dpx 올린 사람은 그 자리", async (_, end, up) => {
        expect((await settleAt(up, end)).moved).toBe(0);
      });

      it.each([35, 36])("손대지 않고 안 읽은 자리(%d번 뒤)에 선 사람은 그 자리", async (unreadAfter) => {
        expect((await settleAt({ unreadAfter })).moved).toBe(0);
      });

      it.each([37, 38])(
        "링크·검색 결과로 %d번 글에 간 사람은 그 사이 길이가 바뀌어도 그 자리",
        async (jumpTo) => {
          expect((await settleAt({ jumpTo })).moved).toBe(0);
        },
      );

      /**
       * 끝에서 `up` 만큼 떨어진 채 버블에 카드가 붙는다. 20px 은 virtual-core 가 새 행을 어림한 높이로 붙였다가 재며 남기는 틈이다 — `hands` 면
       * 사람이 올린 것이고, `grownFirst` 면 누른 뒤 끝에서 scroll 이 한 번 온다
       */
      async function cardInBubble(hands: boolean, { up = 20, grownFirst = false, finger = false } = {}) {
        stubTallRows();
        act(() =>
          useRunStore
            .getState()
            .applyState(
              runState({ status: "tool", rootMessageId: question.id, triggerMessageId: question.id }),
            ),
        );
        const qc = authorsClient();
        subscribedWith(qc, qk.timeline(CH, CH), timelineOf([question, ...range(2, 40)]));
        const { container } = renderWithClient(<Live />, qc);
        const el = container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
        const frames = () =>
          act(async () => {
            for (let i = 0; i < 12; i++) {
              remeasureRows();
              void el.scrollTop;
              await new Promise((r) => setTimeout(r, 20));
            }
          });
        await waitFor(() => expect(bubble(container, RUN)).not.toBeNull());
        await frames();
        await pastVirtualizerReconcile();
        await act(async () => {
          if (hands) el.dispatchEvent(new Event("pointerdown"));
          if (grownFirst) el.dispatchEvent(new Event("scroll"));
          el.scrollTop -= up;
          await new Promise((r) => setTimeout(r, 10));
          if (finger) el.dispatchEvent(new Event("touchstart"));
        });
        const before = el.scrollTop;
        act(() => useApprovalStore.getState().apply(approval({ runId: RUN, title: "카드 A" })));
        await frames();
        expect(bubble(container, RUN)).toContainElement(card("카드 A"));
        const gap = () => el.scrollHeight - el.scrollTop - el.clientHeight;
        return { el, gap, frames, before };
      }

      it("손대지 않았는데 20px 떨어져 있던 사람은 버블에 카드가 붙으면 끝까지 내려간다 — 단추가 가려지지 않게", async () => {
        const { gap, frames } = await cardInBubble(false);
        expect(gap()).toBe(0);
        // 알림 줄이나 화면 자판이 영역을 줄여도
        await act(async () => setViewportHeight(RECT.height - 41));
        await frames();
        expect(gap()).toBe(0);
      });

      it("손가락이 닿아 있는 동안에는 자리를 고치지 않고, 떼고 멎은 뒤에 끝까지 내려간다 — iOS 의 관성이 끊기지 않게", async () => {
        const { el, gap } = await cardInBubble(false, { finger: true });
        expect(gap()).toBe(20);
        await act(async () => {
          el.dispatchEvent(new Event("touchend"));
          await new Promise((r) => setTimeout(r, 500));
        });
        expect(gap()).toBe(0);
      });

      it("스스로 20px 올린 사람은 카드가 붙거나 영역이 줄어도 그 자리", async () => {
        const { el, before, frames } = await cardInBubble(true);
        const at = el.scrollTop;
        expect(at).toBe(before);
        await act(async () => setViewportHeight(RECT.height - 41));
        await frames();
        expect(el.scrollTop).toBe(at);
      });

      it("누른 채 있는 동안 글이 늘어 끝에 다시 맞춰졌어도, 이어서 올리면 그 자리", async () => {
        const { el, before } = await cardInBubble(true, { up: 300, grownFirst: true });
        expect(el.scrollTop).toBe(before);
      });

      it("손을 댄 이벤트 없이 멀리 올라간 사람도 카드가 붙거나 영역이 줄어도 그 자리 — 찾기, 초점이 밖일 때의 Page Up, 오래 잡은 스크롤 막대", async () => {
        const { el, before, frames } = await cardInBubble(false, { up: 300 });
        expect(el.scrollTop).toBe(before);
        await act(async () => setViewportHeight(RECT.height - 41));
        await frames();
        expect(el.scrollTop).toBe(before);
      });

      it("끝에 붙은 사람은 끝에 남는다", async () => {
        expect((await settleAt(0)).gap).toBe(0);
      });

      it("끝에 붙은 사람은 버블 앞에 글이 끼어도 밀려나지 않고 끝에 남는다", async () => {
        const { pushed, gap } = await settleAt(0, "pushed");
        expect(pushed).toBe(0);
        expect(gap).toBe(0);
      });

      it("끝에 붙은 사람은 내용이 줄었다 늘며 scrollTop 이 잘려도 끝에 남는다 — 위로 올린 것이 아니다", async () => {
        const { pushed, gap } = await settleAt(0, "shrunk");
        expect(pushed).toBe(0);
        expect(gap).toBe(0);
      });
    });

    it("부른 글 줄을 누르면 그 글로 간다", async () => {
      const { container } = drawTwo();
      await waitFor(() => expect(bubble(container, RUN)).not.toBeNull());
      const origin = within(bubble(container, RUN) as HTMLElement).getByRole("button", {
        name: "호출한 메시지로 이동",
      });
      expect(origin).toHaveTextContent("↳ @owner: @dev 봐줘");
      await userEvent.click(origin);
      await waitFor(() =>
        expect(screen.getByText("@dev 봐줘", { selector: "p" }).closest("[data-index]")).toHaveAttribute(
          "data-highlighted",
          "true",
        ),
      );
    });
  });

  it("승인이 확정돼도 카드는 제자리 — 대기 중 뒤에 낀 메시지 위로 튀지 않는다(D4)", async () => {
    act(() => useApprovalStore.getState().apply(approval({ createdAt: between })));
    const { container } = setup(timelineOf(range(1, 2)));
    await screen.findByRole("group", { name: /승인 요청/ });
    const before = container.textContent ?? "";
    expect(before.indexOf("본문 2")).toBeLessThan(before.indexOf("claude-cli native tool: Write"));

    act(() =>
      useApprovalStore.getState().apply(
        approval({
          createdAt: between,
          status: "denied",
          decision: "deny",
          reason: "user",
          decidedAt: after,
        }),
      ),
    );
    await waitFor(() => expect(screen.getByText("거절됨")).toBeInTheDocument());
    const text = container.textContent ?? "";
    expect(text.indexOf("본문 2")).toBeLessThan(text.indexOf("claude-cli native tool: Write"));
  });

  it("다른 채널·같은 채널의 다른 세션의 승인은 행도 만들지 않는다 — 빈 행이 끼지 않게", async () => {
    const { container } = setup(timelineOf(range(1, 2)));
    await screen.findByText("본문 2");
    // 구분선 + 메시지 둘
    const rows = () => container.querySelectorAll("[data-index]").length;
    expect(rows()).toBe(3);

    act(() => useApprovalStore.getState().apply(approval({ id: APPROVAL2, channelId: CH2 })));
    await waitFor(() => expect(rows()).toBe(3));
    expect(screen.queryByRole("group", { name: /승인 요청/ })).not.toBeInTheDocument();

    // 같은 채널의 다른 세션의 승인도 — 카드는 그 승인의 세션에만(채널 세션 계획 판정 PS7)
    act(() =>
      useApprovalStore
        .getState()
        .apply(approval({ id: uid(203), conversationId: uid(3_001), runId: undefined })),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(rows()).toBe(3);
    expect(screen.queryByRole("group", { name: /승인 요청/ })).not.toBeInTheDocument();

    // 이 채널의 승인이면 행이 는다
    act(() => useApprovalStore.getState().apply(approval({ id: APPROVAL })));
    await waitFor(() => expect(rows()).toBe(4));
  });
});

describe("MessageList 승인 알림 줄", () => {
  const FIN = uid(12);
  const FIN_AGENT = { ...DEV, id: FIN, handle: "fin", name: "Fin", providerAgentId: "fin" };
  const [RA, RB] = [uid(301), uid(302)];
  const bar = () => screen.queryByRole("button", { name: "보기" });
  const card = () => screen.getByRole("group", { name: /^승인 요청/ });
  const waiting = (over: Parameters<typeof approval>[0] = {}) =>
    approval({ expiresAt: new Date(Date.now() + 600_000).toISOString(), ...over });

  beforeEach(() => {
    useApprovalStore.getState().reset();
    useRunStore.getState().reset();
    useBundleExpansion.getState().reset();
    // jsdom 은 배치가 없다 — 행의 translateY 와 스크롤 위치로 카드의 자리를 낸다(카드는 행을 꽉 채운 것으로)
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const rect = (top: number, height: number) => DOMRect.fromRect({ y: top, width: 800, height });
      if (this.hasAttribute("data-scroller")) return rect(0, (this as HTMLElement).clientHeight);
      const row = this.closest<HTMLElement>("[data-index]");
      if (!row) return rect(0, 0);
      const start = Number(/translateY\(([\d.]+)px\)/.exec(row.style.transform)?.[1] ?? 0);
      return rect(start - (row.closest<HTMLElement>("[data-scroller]")?.scrollTop ?? 0), ROW);
    });
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    useApprovalStore.getState().reset();
    useRunStore.getState().reset();
    // 「보기」 로 연 스레드를 그리지 않는 시험은 찾아갈 카드를 남긴다 — 같은 승인을 쓰는 뒤 시험이 그 카드로 간다
    useApprovalGoal.setState({ id: undefined });
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("카드가 화면 안이면 없고, 위로 올려 그려지지 않는 행이 되면 뜬다 — 「보기」는 카드로 가서 초점", async () => {
    act(() => useApprovalStore.getState().apply(waiting()));
    const { scrollTo, atEnd, scroller } = setup(timelineOf(range(1, 60)));
    await waitFor(() => expect(card()).toBeInTheDocument());
    await waitFor(() => expect(atEnd()).toBe(true));
    expect(bar()).toBeNull();

    await scrollTo(0);
    await waitFor(() => expect(bar()).toBeInTheDocument());
    expect(screen.queryByRole("group", { name: /^승인 요청/ })).toBeNull();
    expect(await screen.findByText("@dev 승인 대기")).toBeInTheDocument();
    // 스크롤 영역 밖(아래) — 「최신 메시지로 이동」 같은 칩과 겹치지 않게 흐름 안에 선다
    expect(scroller()).not.toContainElement(bar());

    await userEvent.click(bar() as HTMLElement);
    await waitFor(() => expect(document.activeElement).toBe(card()));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("목록 맨 위 쪽 카드가 화면 밖이어도 뜨고, 확정되면 사라진다", async () => {
    act(() => useApprovalStore.getState().apply(waiting()));
    const { scrollTo } = setup(timelineOf(range(1, 60)));
    await scrollTo(0);
    await waitFor(() => expect(bar()).toBeInTheDocument());
    act(() =>
      useApprovalStore
        .getState()
        .apply(waiting({ status: "denied", decision: "deny", decidedAt: new Date().toISOString() })),
    );
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("결정할 수 없는 member 에게는 없다", async () => {
    act(() => useApprovalStore.getState().apply(waiting()));
    const qc = authorsClient();
    qc.setQueryData(qk.me, { ...ME_USER, role: "member" });
    subscribedWith(qc, qk.timeline(CH, CH), timelineOf(range(1, 60)));
    const { container } = renderWithClient(
      <MessageList channelId={CH} conversationId={CH} initialRect={RECT} />,
      qc,
    );
    await waitFor(() => expect(card()).toBeInTheDocument());
    const el = container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
    await act(async () => {
      el.dispatchEvent(new Event("wheel"));
      el.scrollTop = 0;
      // 줄은 화면 밖이 된 지 200ms 뒤에 뜬다(`SHOW_DELAY_MS`) — 그보다 길게 기다려야 없다는 것이 뜻을 가진다
      await new Promise((r) => setTimeout(r, 500));
    });
    expect(screen.queryByRole("group", { name: /^승인 요청/ })).toBeNull();
    expect(bar()).toBeNull();
  });

  it("에이전트 DM 의 주인이면 member 에게도 뜬다", async () => {
    act(() => useApprovalStore.getState().apply(waiting()));
    const qc = authorsClient();
    qc.setQueryData(qk.me, { ...ME_USER, role: "member" });
    subscribedWith(qc, qk.timeline(CH, CH), timelineOf(range(1, 60)));
    const channel = { id: CH, kind: "dm", dmOwnerId: ME_USER.user.id } as Channel;
    const { container } = renderWithClient(
      <DmViewContext value={{ kind: "dm", channel, readOnly: null }}>
        <MessageList channelId={CH} conversationId={CH} initialRect={RECT} />
      </DmViewContext>,
      qc,
    );
    await waitFor(() => expect(card()).toBeInTheDocument());
    const el = container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
    await act(async () => {
      el.dispatchEvent(new Event("wheel"));
      el.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 10));
    });
    await waitFor(() => expect(bar()).toBeInTheDocument());
  });

  it("끝에서 50px 올린 사람은 줄이 떠 영역이 줄어도 그 자리 — 끝으로 되붙이면 카드가 보여 줄이 켜졌다 꺼지기를 되풀이한다", async () => {
    act(() => useApprovalStore.getState().apply(waiting()));
    const { scroller, scrollTo, atEnd } = setup(timelineOf(range(1, 60)));
    await waitFor(() => expect(atEnd()).toBe(true));
    await pastVirtualizerReconcile();
    await scrollTo(scroller().scrollTop - 50);
    await waitFor(() => expect(bar()).toBeInTheDocument());
    const before = scroller().scrollTop;
    await act(async () => {
      setViewportHeight(RECT.height - 41);
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(scroller().scrollTop).toBe(before);
  });

  it("묶음 줄 안의 카드로도 간다", async () => {
    const root = msg(1, { bodyMd: "@dev @fin 봐줘" });
    const answer = (seq: number, agentId: string, runId: string) =>
      msg(seq, {
        authorType: "agent",
        authorId: agentId,
        runId,
        runRoot: { runId, agentId, rootMessageId: root.id, triggerMessageId: root.id },
      });
    act(() => useApprovalStore.getState().apply(waiting({ runId: RB, agentId: FIN })));
    const qc = authorsClient([DEV, FIN_AGENT]);
    subscribedWith(
      qc,
      qk.timeline(CH, CH),
      timelineOf([root, answer(2, AGENT, RA), answer(3, FIN, RB), ...range(4, 60)]),
    );
    const { container } = renderWithClient(
      <MessageList channelId={CH} conversationId={CH} initialRect={RECT} />,
      qc,
    );
    // 묶음은 맨 위, 목록은 끝에서 열린다
    await waitFor(() => expect(bar()).toBeInTheDocument());
    expect(await screen.findByText("@fin 승인 대기")).toBeInTheDocument();
    await userEvent.click(bar() as HTMLElement);
    await waitFor(() => expect(document.activeElement).toBe(card()));
    expect(container.querySelector(`[data-run-id="${RB}"]`)).toContainElement(card());
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("스레드 화면은 그 스레드의 승인만 센다 — 세션 화면은 스레드의 것을 세지 않는다", async () => {
    const root = msg(1, { bodyMd: "루트" });
    act(() => {
      useRunStore
        .getState()
        .applyState(runState({ id: RB, status: "awaiting_approval", threadRootId: root.id }));
      const { apply } = useApprovalStore.getState();
      apply(waiting());
      apply(waiting({ id: APPROVAL2, runId: RB, agentId: FIN }));
    });
    const qc = authorsClient([DEV, FIN_AGENT]);
    const replies = range(2, 60, { threadRootId: root.id });
    subscribedWith(qc, qk.thread(CH, CH, root.id), timelineOf([root, ...replies]));
    subscribedWith(qc, qk.timeline(CH, CH), timelineOf([root, ...range(61, 120)]));
    const toTop = async (container: HTMLElement) => {
      await waitFor(() => expect(card()).toBeInTheDocument());
      const el = container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
      await act(async () => {
        el.dispatchEvent(new Event("wheel"));
        el.scrollTop = 0;
        await new Promise((r) => setTimeout(r, 10));
      });
    };
    const thread = renderWithClient(
      <MessageList channelId={CH} conversationId={CH} threadRootId={root.id} initialRect={RECT} />,
      qc,
    );
    await toTop(thread.container);
    expect(await screen.findByText("@fin 승인 대기")).toBeInTheDocument();
    thread.unmount();
    const main = renderWithClient(<MessageList channelId={CH} conversationId={CH} initialRect={RECT} />, qc);
    await toTop(main.container);
    expect(await screen.findByText("@dev 승인 대기")).toBeInTheDocument();
  });

  describe("닫아 둔 스레드의 카드", () => {
    const ROOT = msg(1, { bodyMd: "루트" });
    const OTHER = uid(77);
    const control = (over: Parameters<typeof approval>[0] = {}) =>
      waiting({ runId: RB, kind: "dodok_control", requestedBy: ME_USER.user.id, ...over });
    const draw = ({
      channel,
      openId,
      over,
    }: { channel?: Partial<Channel>; openId?: string; over?: Parameters<typeof approval>[0] } = {}) => {
      act(() => {
        useRunStore
          .getState()
          .applyState(runState({ id: RB, status: "awaiting_approval", threadRootId: ROOT.id }));
        useApprovalStore.getState().apply(control(over));
      });
      const qc = authorsClient();
      qc.setQueryData(qk.me, { ...ME_USER, role: "member" });
      subscribedWith(qc, qk.timeline(CH, CH), timelineOf([ROOT, ...range(2, 5)]));
      const open = vi.fn();
      const list = (
        <MessageList channelId={CH} conversationId={CH} initialRect={RECT} threads={{ openId, open }} />
      );
      renderWithClient(
        channel ? (
          <DmViewContext
            value={{ kind: "direct", channel: { id: CH, ...channel } as Channel, readOnly: null }}
          >
            {list}
          </DmViewContext>
        ) : (
          list
        ),
        qc,
      );
      return open;
    };
    /** 줄은 화면 밖이 된 지 200ms 뒤에 뜬다(`SHOW_DELAY_MS`) */
    const settled = () => act(async () => void (await new Promise((r) => setTimeout(r, 400))));

    it("세션 화면에 줄이 뜨고, 「보기」 는 그 스레드를 연다", async () => {
      const open = draw();
      expect(await screen.findByText("스레드에서 @dev 승인 대기")).toBeInTheDocument();
      await userEvent.click(bar() as HTMLElement);
      expect(open).toHaveBeenCalledWith(ROOT.id);
    });

    it.each(["allowed", "denied", "expired", "cancelled"] as const)(
      "%s 가 되면 곧바로 사라진다",
      async (status) => {
        draw();
        await waitFor(() => expect(bar()).toBeInTheDocument());
        act(() => useApprovalStore.getState().apply(control({ status })));
        expect(bar()).toBeNull();
      },
    );

    it("그 스레드를 열어 두었으면 없다", async () => {
      draw({ openId: ROOT.id });
      await settled();
      expect(bar()).toBeNull();
    });

    it.each([
      ["공개 채널", undefined],
      ["비공개 채널", { kind: "channel", visibility: "private" }],
      ["그룹 DM", { kind: "direct" }],
      ["남이 주인인 에이전트 DM", { kind: "dm", dmOwnerId: uid(77) }],
    ] as const)("%s — 남이 시킨 확인 카드로는 뜨지 않는다", async (_, channel) => {
      draw({ channel, over: { requestedBy: OTHER } });
      await settled();
      expect(bar()).toBeNull();
    });

    it("도구 승인도 결정할 수 없는 사람에게는 뜨지 않는다", async () => {
      draw({ over: { kind: "exec", requestedBy: undefined } });
      await settled();
      expect(bar()).toBeNull();
    });
  });
});

describe("MessageList 시스템 카드", () => {
  it("시스템 메시지는 카드로 그린다", async () => {
    const system = msg(3, {
      kind: "system",
      authorType: "system",
      authorId: undefined,
      bodyMd: "릴레이 한도에 닿았습니다",
      systemMeta: { kind: "relay_limit" },
    });
    setup(timelineOf([...range(1, 2), system]));
    const card = await screen.findByRole("note");
    expect(card).toHaveTextContent("릴레이 한도에 닿았습니다");
  });
});

describe("MessageList 읽음 전송", () => {
  const ROOT = msg(5, { authorType: "agent", authorId: AGENT, bodyMd: "루트" });
  const latestUrl = `/api/v1/orgs/default/conversations/${CH}/messages?limit=50`;

  beforeEach(() => {
    useWireStatus.setState({ status: "connected" });
    useUnread.getState().reset();
  });
  afterEach(() => {
    useWireStatus.setState({ status: "idle" });
    useUnread.getState().reset();
    useJumpStore.setState({ targets: {} });
  });

  /** 읽음 전송기(가짜)를 컨텍스트로 준 목록 — `threadRootId` 면 스레드 패널 */
  function setupRead(t: Timeline, threadRootId?: string) {
    const sender = { request: vi.fn(), dispose: vi.fn() };
    const qc = authorsClient();
    subscribedWith(qc, threadRootId ? qk.thread(CH, CH, threadRootId) : qk.timeline(CH, CH), t);
    const view = renderWithClient(
      <ReadSenderContext.Provider value={sender}>
        <MessageList channelId={CH} conversationId={CH} threadRootId={threadRootId} initialRect={RECT} />
      </ReadSenderContext.Provider>,
      qc,
    );
    const scroller = () => view.container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
    const scrollTo = async (top: number) => {
      await act(async () => {
        scroller().dispatchEvent(new Event("wheel"));
        scroller().scrollTop = top;
        await new Promise((r) => setTimeout(r, 10));
      });
    };
    return { ...view, qc, sender, scroller, scrollTo };
  }
  const requested = (sender: { request: ReturnType<typeof vi.fn> }) =>
    sender.request.mock.calls.map(([channelId, seq]) => [channelId, seq]);

  it("읽음은 그 세션 id 로 요청한다 — 채널 id 가 아니라(같은 채널 다른 세션의 글을 읽음으로 만들지 않게)", async () => {
    const S2 = uid(40_000);
    const sender = { request: vi.fn(), dispose: vi.fn() };
    const qc = authorsClient();
    subscribedWith(qc, qk.timeline(CH, S2), {
      ...timelineOf(range(1, 5).map((m) => ({ ...m, conversationId: S2 }))),
      lastSeq: 9,
    });
    renderWithClient(
      <ReadSenderContext.Provider value={sender}>
        <MessageList channelId={CH} conversationId={S2} initialRect={RECT} />
      </ReadSenderContext.Provider>,
      qc,
    );
    await waitFor(() => expect(requested(sender)).toEqual([[S2, 9]]));
    expect(isViewingAtEnd(S2)).toBe(true);
    expect(isViewingAtEnd(CH)).toBe(false);
  });

  it("새 세션 창(new)은 읽음을 보내지 않는다 — 아직 세션이 없다", async () => {
    const sender = { request: vi.fn(), dispose: vi.fn() };
    const qc = authorsClient();
    subscribedWith(qc, qk.timeline(CH, NEW_CONVERSATION), { ...timelineOf([]), lastSeq: 3 });
    renderWithClient(
      <ReadSenderContext.Provider value={sender}>
        <MessageList channelId={CH} conversationId={NEW_CONVERSATION} initialRect={RECT} />
      </ReadSenderContext.Provider>,
      qc,
    );
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(sender.request).not.toHaveBeenCalled();
  });

  it("끝에 붙어 있고 탭이 보이면 타임라인의 lastSeq(답글 seq 포함)를 요청하고, 끝이 보이는 채널로 알린다", async () => {
    // 답글이 채널 seq 를 올렸다 — 가진 마지막 루트(40)가 아니라 lastSeq(42)
    const { sender } = setupRead({ ...timelineOf(range(1, 40)), lastSeq: 42 });
    await waitFor(() => expect(requested(sender)).toEqual([[CH, 42]]));
    expect(isViewingAtEnd(CH)).toBe(true);
  });

  it("끝에 붙은 채 새 메시지로 lastSeq 가 커지면 다시 요청한다", async () => {
    const { qc, sender } = setupRead(timelineOf(range(1, 40)));
    await waitFor(() => expect(requested(sender)).toEqual([[CH, 40]]));
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(41, 41)[0] as Message)));
    await waitFor(() =>
      expect(requested(sender)).toEqual([
        [CH, 40],
        [CH, 41],
      ]),
    );
  });

  it("스크롤이 위면 보내지 않고 끝이 안 보이는 것으로 알린다 — 끝으로 돌아오면 보낸다", async () => {
    const { qc, sender, scrollTo, scroller } = setupRead(timelineOf(range(1, 40)));
    await waitFor(() => expect(requested(sender)).toEqual([[CH, 40]]));
    await scrollTo(300);
    expect(isViewingAtEnd(CH)).toBe(false);
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(41, 41)[0] as Message)));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(requested(sender)).toEqual([[CH, 40]]);

    await scrollTo(scroller().scrollHeight);
    await waitFor(() =>
      expect(requested(sender)).toEqual([
        [CH, 40],
        [CH, 41],
      ]),
    );
    expect(isViewingAtEnd(CH)).toBe(true);
  });

  it("Review Focus 2 — 떨어진 창(결과로 가기)의 아래 끝은 진짜 끝이 아니다: 보내지 않다가 「최신 메시지로 이동」 뒤에 보낸다", async () => {
    fetchMock.mockImplementation(async (input) =>
      String(input) === latestUrl
        ? new Response(JSON.stringify({ messages: range(51, 100), hasMore: true }), { status: 200 })
        : new Response("{}", { status: 500 }),
    );
    const { sender, scrollTo, scroller } = setupRead({
      ...timelineOf(range(1, 20)),
      hasNewer: true,
      lastSeq: 100,
    });
    await screen.findByText("본문 20");
    await scrollTo(scroller().scrollHeight);
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(sender.request).not.toHaveBeenCalled();
    expect(isViewingAtEnd(CH)).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: /최신 메시지로/ }));
    await waitFor(() => expect(requested(sender)).toEqual([[CH, 100]]));
    expect(isViewingAtEnd(CH)).toBe(true);
  });

  it("결과로 가기 목표를 안고 열리면(가진 메시지여도) 끝을 본 것이 아니다 — 보내지 않는다", async () => {
    const target = range(10, 10)[0] as Message;
    act(() => requestJump({ conversationId: CH, messageId: target.id, seq: 10 }));
    const { sender } = setupRead(timelineOf(range(1, 40)));
    await waitFor(() =>
      expect(screen.getByText("본문 10").closest("[data-index]")).toHaveAttribute("data-highlighted", "true"),
    );
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(sender.request).not.toHaveBeenCalled();
    expect(isViewingAtEnd(CH)).toBe(false);
  });

  it("탭이 가려져 있으면 보내지 않고, 보이게 되면(visibilitychange) 보낸다", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { sender } = setupRead(timelineOf(range(1, 40)));
    await screen.findByText("본문 40");
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(sender.request).not.toHaveBeenCalled();
    expect(isViewingAtEnd(CH)).toBe(false);

    visibility.mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(requested(sender)).toEqual([[CH, 40]]));
    expect(isViewingAtEnd(CH)).toBe(true);
  });

  it("끊겨 있으면 보내지 않고, 다시 붙으면 보낸다 — 끊긴 사이 버려진 요청을 다시", async () => {
    useWireStatus.setState({ status: "reconnecting" });
    const { sender } = setupRead(timelineOf(range(1, 40)));
    await screen.findByText("본문 40");
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(sender.request).not.toHaveBeenCalled();
    act(() => useWireStatus.setState({ status: "connected" }));
    await waitFor(() => expect(requested(sender)).toEqual([[CH, 40]]));
  });

  it("사본에서 복원한 타임라인(lastSeq 0)은 보내지 않는다 — 구독 응답을 받은 뒤에", async () => {
    const { sender } = setupRead({ ...timelineOf(range(1, 40)), lastSeq: 0 });
    await screen.findByText("본문 40");
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(sender.request).not.toHaveBeenCalled();
  });

  it("스레드 패널은 채널 읽음을 올리지 않는다", async () => {
    const replies = [6, 7, 8].map((seq) => msg(seq, { threadRootId: ROOT.id, bodyMd: `답글 ${seq}` }));
    const { sender } = setupRead(timelineOf([ROOT, ...replies]), ROOT.id);
    await screen.findByText("답글 8");
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(sender.request).not.toHaveBeenCalled();
    expect(isViewingAtEnd(CH)).toBe(false);
  });

  it("목록이 내려가면(채널을 떠나면) 끝이 보이지 않는 것으로 돌린다", async () => {
    const { sender, unmount } = setupRead(timelineOf(range(1, 40)));
    await waitFor(() => expect(sender.request).toHaveBeenCalled());
    expect(isViewingAtEnd(CH)).toBe(true);
    unmount();
    expect(isViewingAtEnd(CH)).toBe(false);
  });
});

describe("MessageList 「새 메시지」 구분선·페이지 밖 배너", () => {
  const aroundUrl = (seq: number) =>
    `/api/v1/orgs/default/conversations/${CH}/messages?limit=50&around=${seq}`;
  const firstRootUrl = (seq: number) =>
    `/api/v1/orgs/default/conversations/${CH}/messages?limit=1&afterSeq=${seq}`;
  const latestUrl = `/api/v1/orgs/default/conversations/${CH}/messages?limit=50`;
  /** 내가 쓴 최상위 글 seq from..to */
  const mine = (from: number, to: number): Message[] =>
    Array.from({ length: to - from + 1 }, (_, i) => msg(from + i, { bodyMd: `내 글 ${from + i}` }));
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  /** url → 응답. 없는 url 은 500 */
  const serve = (routes: Record<string, unknown>) =>
    fetchMock.mockImplementation(async (input) => {
      const body = routes[String(input)];
      return body === undefined ? new Response("{}", { status: 500 }) : ok(body);
    });
  const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));

  beforeEach(() => {
    useWireStatus.setState({ status: "connected" });
    useUnread.getState().reset();
  });
  afterEach(() => {
    useWireStatus.setState({ status: "idle" });
    useUnread.getState().reset();
  });

  function setupEntry(t: Timeline, entryReadSeq: number | undefined, { subscribed = true } = {}) {
    const sender = { request: vi.fn(), dispose: vi.fn() };
    const qc = authorsClient();
    if (subscribed) subscribedWith(qc, qk.timeline(CH, CH), t);
    else qc.setQueryData(qk.timeline(CH, CH), t);
    const view = renderWithClient(
      <ReadSenderContext.Provider value={sender}>
        <MessageList channelId={CH} conversationId={CH} entryReadSeq={entryReadSeq} initialRect={RECT} />
      </ReadSenderContext.Provider>,
      qc,
    );
    const scroller = () => view.container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
    const scrollTo = async (top: number) => {
      await act(async () => {
        scroller().dispatchEvent(new Event("wheel"));
        scroller().scrollTop = top;
        await new Promise((r) => setTimeout(r, 10));
      });
    };
    const fromEnd = () => scroller().scrollHeight - scroller().scrollTop - scroller().clientHeight;
    return { ...view, qc, sender, scroller, scrollTo, fromEnd };
  }
  const separator = () => screen.queryByRole("separator", { name: "새 메시지" });
  const banner = () => screen.queryByRole("button", { name: /읽지 않은 메시지로 이동/ });
  const items = (qc: ReturnType<typeof authorsClient>) =>
    qc.getQueryData<Timeline>(qk.timeline(CH, CH))?.items;

  it("entryReadSeq 뒤 첫 남의 글 앞에 「새 메시지」 구분선이 선다", async () => {
    setupEntry(timelineOf(range(1, 40)), 38);
    await screen.findByText("본문 40");
    const line = await screen.findByRole("separator", { name: "새 메시지" });
    const next = line.closest("[data-index]")?.nextElementSibling;
    expect(next).toHaveTextContent("본문 39");
  });

  it("읽음이 올라가도(applyRead) 구분선은 그 자리에 남는다", async () => {
    useUnread.getState().beginSnapshot();
    useUnread.getState().applySnapshot({
      channels: [CH, CH2],
      conversations: [
        { conversationId: CH, channelId: CH, lastReadSeq: 38, latestSeq: 40, unread: true, mentions: 0 },
      ],
    });
    setupEntry(timelineOf(range(1, 40)), 38);
    await screen.findByRole("separator", { name: "새 메시지" });
    act(() =>
      useUnread
        .getState()
        .applyRead({ conversationId: CH, channelId: CH, lastReadSeq: 40 }, { listed: true }),
    );
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(separator()).toBeInTheDocument();
  });

  it("들어간 뒤 내가 쓴 최상위 글 앞에는 구분선이 서지 않는다", async () => {
    const { qc } = setupEntry(timelineOf(range(1, 40)), 40);
    await screen.findByText("본문 40");
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, mine(41, 41)[0] as Message)));
    await screen.findByText("내 글 41");
    expect(separator()).toBeNull();
  });

  it("entryReadSeq 가 없으면 구분선도 배너도 없다", async () => {
    setupEntry(timelineOf(range(51, 100), true), undefined);
    await screen.findByText("본문 100");
    expect(separator()).toBeNull();
    expect(banner()).toBeNull();
  });

  it("entryReadSeq + 1 이 불러온 가장 옛 seq 이후이면 배너가 없다(경계)", async () => {
    setupEntry(timelineOf(range(51, 100), true), 50);
    await screen.findByText("본문 51");
    expect(banner()).toBeNull();
  });

  it("불러온 목록이 일부이고 그 맨 앞이 entryReadSeq + 1 보다 뒤면 구분선 없이 배너만 — 둘이 함께 뜨지 않는다", async () => {
    setupEntry(timelineOf(range(51, 100), true), 11);
    await screen.findByText("본문 100");
    expect(banner()).toBeInTheDocument();
    expect(separator()).toBeNull();
  });

  it("세션을 처음부터 다 불러왔으면(옛 쪽 없음) 가장 옛 seq 앞의 빈틈(다른 세션 몫)에 배너가 없다 — 구분선이 그 목록 안에 선다", async () => {
    setupEntry(timelineOf(range(51, 55)), 11);
    await screen.findByText("본문 51");
    expect(banner()).toBeNull();
    const line = await screen.findByRole("separator", { name: "새 메시지" });
    expect(line.closest("[data-index]")?.nextElementSibling).toHaveTextContent("본문 51");
  });

  it("구독 전(채널 커서 없음 — 사본에서 복원한 타임라인)에는 배너가 없다 — 구독하면 뜬다", async () => {
    const { qc } = setupEntry(timelineOf(range(51, 100), true), 11, { subscribed: false });
    await screen.findByText("본문 100");
    expect(banner()).toBeNull();
    act(() => setChannelSeq(qc, CH, 100));
    expect(await screen.findByRole("button", { name: /읽지 않은 메시지로 이동/ })).toBeInTheDocument();
  });

  it("다시 받는 중(낡은 것으로 둔 세션)에는 배너가 없다 — 받고 나면 뜬다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        // 처음 열 때의 질의(받은 맨 앞이 첫 안 읽은 루트인가) — 답(14)이 맨 앞(51)보다 앞이라 배너 경로다
        if (String(input) === firstRootUrl(11)) return ok({ messages: range(14, 14), hasMore: true });
        await gate;
        return new Response(JSON.stringify({ messages: range(51, 100), hasMore: true }), { status: 200 });
      }),
    );
    const { qc } = setupEntry(timelineOf(range(51, 100), true), 11);
    await screen.findByText("본문 100");
    act(() => void qc.invalidateQueries({ queryKey: qk.timeline(CH, CH) }));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(banner()).toBeNull();
    release();
    expect(await screen.findByRole("button", { name: /읽지 않은 메시지로 이동/ })).toBeInTheDocument();
  });

  it("배너를 누르면 entryReadSeq 뒤 첫 루트를 물어 그 seq 를 가운데로 받고(답글 seq 가 아니라), 구분선으로 간다", async () => {
    // 12·13 은 옛 스레드의 답글 — 첫 루트는 14. 세션 페이지는 루트만 싣는다(답글은 응답에 없다)
    serve({
      [firstRootUrl(11)]: { messages: range(14, 14), hasMore: true },
      [aroundUrl(14)]: { messages: [...range(1, 11), ...range(14, 38)], hasMore: false, hasMoreAfter: true },
    });
    const { qc } = setupEntry(timelineOf(range(51, 100), true), 11);
    await screen.findByText("본문 100");
    await userEvent.click(banner() as HTMLElement);
    await waitFor(() => expect(items(qc)?.[0]?.seq).toBe(1));
    // 처음 열 때 한 번(받은 맨 앞 51 이 그 루트인가 — 아니다), 배너를 눌러 한 번
    expect(urls()).toEqual([firstRootUrl(11), firstRootUrl(11), aroundUrl(14)]);
    const line = await screen.findByRole("separator", { name: "새 메시지" });
    expect(line.closest("[data-index]")?.nextElementSibling).toHaveTextContent("본문 14");
    expect(banner()).toBeNull();
  });

  it("배너는 한 번 누르면 사라진다 — 「최신 메시지로 이동」로 돌아와 조건이 다시 참이어도 다시 뜨지 않는다", async () => {
    serve({
      [firstRootUrl(11)]: { messages: range(12, 12), hasMore: true },
      [aroundUrl(12)]: { messages: range(1, 36), hasMore: false, hasMoreAfter: true },
      [latestUrl]: { messages: range(51, 100), hasMore: true },
    });
    const { qc } = setupEntry(timelineOf(range(51, 100), true), 11);
    await screen.findByText("본문 100");
    await userEvent.click(banner() as HTMLElement);
    await waitFor(() => expect(items(qc)?.[0]?.seq).toBe(1));
    await userEvent.click(screen.getByRole("button", { name: /최신 메시지로/ }));
    await waitFor(() => expect(items(qc)?.[0]?.seq).toBe(51));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(banner()).toBeNull();
  });

  it("받은 창에 안 읽은 글이 없으면 이동을 거둔다 — 「최신 메시지로 이동」 뒤에는 끝에 붙고 읽음을 보낸다", async () => {
    // 첫 루트를 가운데 둔 창이 와도 그 안이 다 읽은 글이면(경합 등) 구분선 행이 없다
    serve({
      [firstRootUrl(30)]: { messages: range(31, 31), hasMore: true },
      [aroundUrl(31)]: { messages: range(1, 30), hasMore: false, hasMoreAfter: true },
      [latestUrl]: { messages: range(51, 100), hasMore: true },
    });
    const { qc, sender, fromEnd } = setupEntry(timelineOf(range(51, 100), true), 30);
    await screen.findByText("본문 100");
    await userEvent.click(banner() as HTMLElement);
    await waitFor(() => expect(items(qc)?.[0]?.seq).toBe(1));
    expect(separator()).toBeNull();
    expect(banner()).toBeNull();
    sender.request.mockClear();

    await userEvent.click(screen.getByRole("button", { name: /최신 메시지로/ }));
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    expect(fromEnd()).toBe(0);
  });

  /** 첫 루트(31) 뒤가 내 글뿐인 창 — 구분선이 없다. 다음 쪽(56~)에서 처음 남의 글(61)이 나온다 */
  const mineAfterFirstRoot = () =>
    serve({
      [firstRootUrl(30)]: { messages: mine(31, 31), hasMore: true },
      [aroundUrl(31)]: { messages: [...range(6, 30), ...mine(31, 55)], hasMore: true, hasMoreAfter: true },
      [`/api/v1/orgs/default/conversations/${CH}/messages?limit=50&afterSeq=55`]: {
        messages: [...mine(56, 60), ...range(61, 100)],
        hasMore: true,
      },
    });
  /** 받은 창(6~55)에서 첫 루트(31)의 행 — 가운데에 둔 scrollTop */
  const firstRootTop = 25 * ROW + ROW / 2 - RECT.height / 2;

  it("받은 창에 구분선이 없으면 배너가 물은 첫 루트 행으로 간다", async () => {
    mineAfterFirstRoot();
    const { qc, scroller } = setupEntry(timelineOf(range(61, 100), true), 30);
    await screen.findByText("본문 100");
    await pastVirtualizerReconcile();
    await userEvent.click(banner() as HTMLElement);
    await waitFor(() => expect(items(qc)?.[0]?.seq).toBe(6));
    await waitFor(() => expect(scroller().scrollTop).toBe(firstRootTop));
    expect(separator()).toBeNull();
  });

  /**
   * 들어간 지 5초 안 — 들어갈 때의 끝 맞추기(virtual-core 가 `scrollToEnd` 뒤 5초 동안 끝을 다시 겨눈다)가 살아 있다.
   * 구분선이 없다고 이동을 거두면 그 겨누기가 받은 목록의 끝까지 끌고 가 다음 쪽까지 이어 받는다(plan.md 이월)
   */
  it("들어간 지 5초 안에 배너를 눌러도 구분선 없는 창에서 끝으로 끌려가지 않는다 — 첫 루트 행에 선다", async () => {
    mineAfterFirstRoot();
    const { qc, scroller, fromEnd } = setupEntry(timelineOf(range(61, 100), true), 30);
    await screen.findByText("본문 100");
    await userEvent.click(banner() as HTMLElement);
    await waitFor(() => expect(items(qc)?.[0]?.seq).toBe(6));
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(scroller().scrollTop).toBe(firstRootTop);
    expect(fromEnd()).toBeGreaterThan(0);
    expect(urls()).not.toContain(`/api/v1/orgs/default/conversations/${CH}/messages?limit=50&afterSeq=55`);
  });

  it("받은 창에 구분선이 없었으면 뒤에 이어 받은 쪽에 구분선이 생겨도 보던 자리를 끌고 가지 않는다", async () => {
    mineAfterFirstRoot();
    const { qc, scroller, scrollTo } = setupEntry(timelineOf(range(61, 100), true), 30);
    await screen.findByText("본문 100");
    await pastVirtualizerReconcile();
    await userEvent.click(banner() as HTMLElement);
    await waitFor(() => expect(scroller().scrollTop).toBe(firstRootTop));
    // 받은 창의 아래 끝까지 내려 다음 쪽을 이어 받는다 — 거기서 처음 남의 글(61)이 나온다
    await scrollTo(50 * ROW - RECT.height);
    await waitFor(() => expect(items(qc)?.at(-1)?.seq).toBe(100));
    expect(items(qc)?.[0]?.seq).toBe(6);
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(separator()).toBeInTheDocument();
    // 받은 창(메시지 50행)의 아래 끝 그대로 — 끌려가면 61 앞 구분선이 가운데로 온다
    expect(scroller().scrollTop).toBe(50 * ROW - RECT.height);
  });

  it("첫 루트 뒤에 루트가 없으면(안 읽은 것이 답글뿐) 「최신 메시지로 이동」처럼 끝으로 간다", async () => {
    serve({
      [firstRootUrl(11)]: { messages: [], hasMore: false },
      [latestUrl]: { messages: range(51, 100), hasMore: true },
    });
    const { fromEnd, scrollTo } = setupEntry(timelineOf(range(51, 100), true), 11);
    await screen.findByText("본문 100");
    await pastVirtualizerReconcile();
    // 위로 올려 본 채 누른다 — 끝으로 가는 것은 받은 페이지가 아니라 「최신 메시지로 이동」와 같은 이동이다
    await scrollTo(1000);
    expect(fromEnd()).toBeGreaterThan(0);
    await userEvent.click(banner() as HTMLElement);
    await waitFor(() => expect(urls()).toContain(latestUrl));
    await waitFor(() => expect(banner()).toBeNull());
    expect(urls().some((u) => u.includes("around="))).toBe(false);
    await waitFor(() => expect(fromEnd()).toBe(0));
  });

  it("배너로 가기가 실패하면 기존 페이지 오류 보고(토스트)로 가고 배너는 남는다(다시 누를 수 있다)", async () => {
    const error = vi.spyOn(toast, "error");
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ code: "INTERNAL", message: "터졌다" }), { status: 500 }),
    );
    setupEntry(timelineOf(range(51, 100), true), 11);
    await screen.findByText("본문 100");
    await userEvent.click(banner() as HTMLElement);
    await waitFor(() => expect(error).toHaveBeenCalledWith("터졌다"));
    expect(banner()).toBeInTheDocument();
  });

  it.each([
    // 과거 페이지가 읽음 위치까지 닿았다 — 날짜 구분선 1 + 메시지 50 + 「새 메시지」 1 이 위에 붙는다
    { entryReadSeq: 11, hasMore: false, added: 52 },
    // 더 옛 것이 남은 채 맨 앞(1)이 읽음 위치 + 1 — 맨 위 날짜 구분선 없이 「새 메시지」 1 + 메시지 50
    { entryReadSeq: 0, hasMore: true, added: 51 },
  ])(
    "entryReadSeq $entryReadSeq: 맨 위 근처에서 과거 페이지를 붙여도 보던 행의 자리를 지킨다(맨 위 구분선이 기준 행이 되지 않는다)",
    async ({ entryReadSeq, hasMore, added }) => {
      serve({
        [`/api/v1/orgs/default/conversations/${CH}/messages?limit=50&beforeSeq=51`]: {
          messages: range(1, 50),
          hasMore,
        },
      });
      const { qc, scroller, scrollTo } = setupEntry(timelineOf(range(51, 100), true), entryReadSeq);
      await waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
      await scrollTo(30);
      await waitFor(() => expect(items(qc)).toHaveLength(100));
      await waitFor(() => expect(scroller().scrollTop).toBe(30 + added * ROW));
      expect(screen.getByText("본문 51")).toBeInTheDocument();
    },
  );
});

/** 안 읽은 채널은 첫 안 읽은 곳(「새 메시지」 구분선)이 화면 위쪽에 오게 열린다 */
describe("MessageList 첫 안 읽은 곳에서 열기", () => {
  /** 구분선이 뷰포트 위에서 이만큼 아래에 선다(앞 메시지 두 줄쯤) — MessageList 의 UNREAD_CONTEXT_PX */
  const CONTEXT = 128;
  const MAX_TOP = (rows: number) => rows * ROW - RECT.height;

  beforeEach(() => {
    useWireStatus.setState({ status: "connected" });
    useUnread.getState().reset();
  });
  afterEach(() => {
    useWireStatus.setState({ status: "idle" });
    useUnread.getState().reset();
  });

  /** `t` 가 없으면 캐시 없이 연다(구독 응답은 테스트가 나중에 넣는다) */
  function open(
    t: Timeline | undefined,
    entryReadSeq: number | undefined,
    over: { threadRootId?: string } = {},
  ) {
    const sender = { request: vi.fn(), dispose: vi.fn() };
    const qc = authorsClient();
    if (t)
      subscribedWith(qc, over.threadRootId ? qk.thread(CH, CH, over.threadRootId) : qk.timeline(CH, CH), t);
    const view = renderWithClient(
      <ReadSenderContext.Provider value={sender}>
        <MessageList
          channelId={CH}
          conversationId={CH}
          entryReadSeq={entryReadSeq}
          initialRect={RECT}
          {...over}
        />
      </ReadSenderContext.Provider>,
      qc,
    );
    const scroller = () => view.container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
    const scrollTo = async (top: number) => {
      await act(async () => {
        scroller().dispatchEvent(new Event("wheel"));
        scroller().scrollTop = top;
        await new Promise((r) => setTimeout(r, 10));
      });
    };
    const fromEnd = () => scroller().scrollHeight - scroller().scrollTop - scroller().clientHeight;
    return { ...view, qc, sender, scroller, scrollTo, fromEnd };
  }
  const separator = () => screen.queryByRole("separator", { name: "새 메시지" });
  const settle = () => act(() => new Promise((r) => setTimeout(r, 120)));
  /** 스냅숏 — 서버가 아는 이 채널의 읽음 위치와 최신 seq */
  const known = (lastReadSeq: number, latestSeq: number) => {
    useUnread.getState().beginSnapshot();
    useUnread.getState().applySnapshot({
      channels: [CH, CH2],
      conversations: [
        { conversationId: CH, channelId: CH, lastReadSeq, latestSeq, unread: true, mentions: 0 },
      ],
    });
  };
  /** 이어 받기 — 가진 목록 뒤에 from..to 를 붙이고 lastSeq 를 to 로 */
  const catchUp = (qc: ReturnType<typeof authorsClient>, from: number, to: number) =>
    act(() =>
      updateTimeline(qc, CH, CH, (t) => ({ ...t, items: [...t.items, ...range(from, to)], lastSeq: to })),
    );

  it("1. 구분선이 받은 행 안이면 끝이 아니라 구분선이 위쪽에 오게 열고, 읽음을 보내지 않는다", async () => {
    // 날짜 구분선 1 + 메시지 80 개가 위에 있고 「새 메시지」 행은 81번째(0 부터) 자리
    const { scroller, sender, fromEnd } = open(timelineOf(range(1, 100)), 80);
    await screen.findByRole("separator", { name: "새 메시지" });
    await waitFor(() => expect(scroller().scrollTop).toBe(81 * ROW - CONTEXT));
    await settle();
    expect(scroller().scrollTop).toBe(81 * ROW - CONTEXT);
    expect(fromEnd()).toBeGreaterThan(0);
    expect(screen.getByText("본문 80")).toBeInTheDocument();
    expect(sender.request).not.toHaveBeenCalled();
    expect(isViewingAtEnd(CH)).toBe(false);
    // 끝으로 가는 길 — 안 읽은 20개를 센 칩
    expect(screen.getByRole("button", { name: /새 메시지 20개/ })).toBeInTheDocument();
  });

  it("1. 끝까지 내리면 그때 읽음이 간다", async () => {
    const { scroller, scrollTo, sender } = open(timelineOf(range(1, 100)), 80);
    await waitFor(() => expect(scroller().scrollTop).toBe(81 * ROW - CONTEXT));
    await scrollTo(MAX_TOP(102));
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    expect(isViewingAtEnd(CH)).toBe(true);
  });

  it("1. 칩을 누르면 끝으로 가고 읽음이 간다", async () => {
    const { scroller, sender, fromEnd } = open(timelineOf(range(1, 100)), 80);
    await waitFor(() => expect(scroller().scrollTop).toBe(81 * ROW - CONTEXT));
    await userEvent.click(screen.getByRole("button", { name: /새 메시지 20개/ }));
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    expect(fromEnd()).toBe(0);
  });

  it("2. 구분선이 받은 행 밖이면(배너) 끝에서 열고 읽음이 간다", async () => {
    const { atEnd } = (() => {
      const o = open(timelineOf(range(51, 100), true), 11);
      return { ...o, atEnd: () => o.fromEnd() === 0 };
    })();
    await screen.findByRole("button", { name: /읽지 않은 메시지로 이동/ });
    await waitFor(() => expect(atEnd()).toBe(true));
  });

  describe("2′. 배너 경계에서 처음 열 때 — 받은 맨 앞이 첫 안 읽은 루트인지 묻는다", () => {
    const firstRootUrl = `/api/v1/orgs/default/conversations/${CH}/messages?limit=1&afterSeq=11`;
    /** 처음 안 읽은 루트를 묻는 질의에 답한다 — `first` 가 없으면 빈 답, "fail" 이면 500 */
    const answer = (first: number | undefined | "fail", gate?: Promise<void>) =>
      fetchMock.mockImplementation(async (input) => {
        if (String(input) !== firstRootUrl) return new Response("{}", { status: 500 });
        await gate;
        if (first === "fail") return new Response("{}", { status: 500 });
        const messages = first === undefined ? [] : range(first, first);
        return new Response(JSON.stringify({ messages, hasMore: false }), { status: 200 });
      });
    const banner = () => screen.queryByRole("button", { name: /읽지 않은 메시지로 이동/ });

    it("① 경계가 맞으면(답 = 받은 맨 앞 루트) 배너 없이 구분선에서 열고 읽음을 보내지 않는다", async () => {
      // 12~50 은 답글뿐(세션 페이지에 없다) — 받은 맨 앞 51 이 바로 첫 안 읽은 루트다
      answer(51);
      const { scroller, sender, fromEnd } = open(timelineOf(range(51, 100), true), 11);
      const line = await screen.findByRole("separator", { name: "새 메시지" });
      expect(line.closest("[data-index]")?.nextElementSibling).toHaveTextContent("본문 51");
      await settle();
      expect(banner()).toBeNull();
      // 구분선은 맨 앞 행이라 위쪽 여유 없이 맨 위에서 연다
      expect(scroller().scrollTop).toBe(0);
      expect(fromEnd()).toBeGreaterThan(0);
      expect(sender.request).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /새 메시지 50개/ })).toBeInTheDocument();
      expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([firstRootUrl]);
    });

    it("② 답이 받은 맨 앞보다 앞이면(그 사이 루트가 있다) 지금처럼 끝에서 열고 배너", async () => {
      answer(14);
      const { sender, fromEnd } = open(timelineOf(range(51, 100), true), 11);
      await screen.findByRole("button", { name: /읽지 않은 메시지로 이동/ });
      await waitFor(() => expect(fromEnd()).toBe(0));
      expect(separator()).toBeNull();
      await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    });

    it("② 답이 없으면(뒤에 루트가 없다) 끝에서 열고 배너", async () => {
      answer(undefined);
      const { fromEnd } = open(timelineOf(range(51, 100), true), 11);
      await screen.findByRole("button", { name: /읽지 않은 메시지로 이동/ });
      await waitFor(() => expect(fromEnd()).toBe(0));
      expect(separator()).toBeNull();
    });

    it("③ 질의가 실패하면 끝에서 열고 배너 — 오류 토스트는 내지 않는다", async () => {
      const error = vi.spyOn(toast, "error");
      answer("fail");
      const { fromEnd, sender } = open(timelineOf(range(51, 100), true), 11);
      await screen.findByRole("button", { name: /읽지 않은 메시지로 이동/ });
      await waitFor(() => expect(fromEnd()).toBe(0));
      await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
      expect(error).not.toHaveBeenCalled();
    });

    it("④ 묻는 동안은 자리표시를 그리고 읽음이 나가지 않는다 — 답이 오면 그때 연다", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      answer(51, gate);
      const { sender } = open(timelineOf(range(51, 100), true), 11);
      expect(screen.getByRole("status", { name: "메시지를 불러오는 중" })).toBeInTheDocument();
      await act(() => new Promise((r) => setTimeout(r, 100)));
      expect(screen.getByRole("status", { name: "메시지를 불러오는 중" })).toBeInTheDocument();
      expect(screen.queryByText("본문 100")).toBeNull();
      expect(sender.request).not.toHaveBeenCalled();
      expect(isViewingAtEnd(CH)).toBe(false);

      release();
      await screen.findByRole("separator", { name: "새 메시지" });
      expect(screen.queryByRole("status", { name: "메시지를 불러오는 중" })).toBeNull();
      await settle();
      expect(sender.request).not.toHaveBeenCalled();
    });

    it("결과로 가기 목표를 안고 열리면 묻지 않고 그 메시지로 간다 — 구분선·끝으로 가지 않는다", async () => {
      answer(51);
      onTestFinished(() => useJumpStore.setState({ targets: {} }));
      requestJump({ conversationId: CH, messageId: msg(70).id, seq: 70 });
      const { scroller, sender } = open(timelineOf(range(51, 100), true), 11);
      const row = () => screen.getByText("본문 70").closest("[data-index]");
      await waitFor(() => expect(row()).toHaveAttribute("data-highlighted", "true"));
      await settle();
      expect(fetchMock.mock.calls.map((c) => String(c[0]))).not.toContain(firstRootUrl);
      // 본문 70 행이 뷰포트 가운데에 온다
      expect(scroller().scrollTop).toBe(
        Number(row()?.getAttribute("data-index")) * ROW + ROW / 2 - RECT.height / 2,
      );
      expect(separator()).toBeNull();
      expect(sender.request).not.toHaveBeenCalled();
    });

    it("받은 목록에 구분선이 있으면 묻지 않는다", async () => {
      answer(51);
      open(timelineOf(range(1, 100), true), 11);
      await screen.findByRole("separator", { name: "새 메시지" });
      await settle();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("2. 배너를 누른 뒤의 구분선 이동은 그대로다(처음 위치 규칙이 끼어들지 않는다)", async () => {
    // 위 「배너를 누르면…」 사례와 같은 경로 — 받은 창에서 구분선으로 한 번 간다
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      const body =
        url === `/api/v1/orgs/default/conversations/${CH}/messages?limit=1&afterSeq=11`
          ? { messages: range(14, 14), hasMore: true }
          : url === `/api/v1/orgs/default/conversations/${CH}/messages?limit=50&around=14`
            ? // 12·13 은 답글이라 세션 페이지에 없다
              { messages: [...range(1, 11), ...range(14, 38)], hasMore: false, hasMoreAfter: true }
            : undefined;
      return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response("{}", { status: 500 });
    });
    const { sender } = open(timelineOf(range(51, 100), true), 11);
    const button = await screen.findByRole("button", { name: /읽지 않은 메시지로 이동/ });
    sender.request.mockClear();
    await userEvent.click(button);
    await screen.findByRole("separator", { name: "새 메시지" });
    await settle();
    expect(sender.request).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /최신 메시지로/ })).toBeInTheDocument();
  });

  it("3. 안 읽은 것이 한 화면에 다 들어가 구분선과 끝이 함께 보이면 끝 보임이다 — 읽음이 간다", async () => {
    const { sender, scroller } = open(timelineOf(range(1, 6)), 3);
    await screen.findByRole("separator", { name: "새 메시지" });
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 6));
    expect(scroller().scrollTop).toBe(0);
    expect(isViewingAtEnd(CH)).toBe(true);
  });

  it("3′. 구분선을 위쪽에 두면 끝도 보이는 경우(구분선 뒤가 한 화면 안쪽)는 끝에 붙는다 — 읽음이 간다", async () => {
    // 위 81 행 + 구분선, 뒤 안 읽은 4개: 구분선을 CONTEXT 에 두면 아래가 남지만 맨 끝이 STICK_PX 안이라 끝 보임
    const { sender, fromEnd } = open(timelineOf(range(1, 100)), 96);
    await screen.findByRole("separator", { name: "새 메시지" });
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    expect(fromEnd()).toBeLessThanOrEqual(80);
  });

  it("4. 구분선이 없으면(entryReadSeq 가 없음) 끝에서 열고 읽음이 간다", async () => {
    const { sender, fromEnd } = open(timelineOf(range(1, 100)), undefined);
    await screen.findByText("본문 100");
    await waitFor(() => expect(fromEnd()).toBe(0));
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    expect(separator()).toBeNull();
  });

  it("4. 안 읽음이 없으면(entryReadSeq 가 끝) 구분선 없이 끝에서 열고 읽음이 간다", async () => {
    const { sender, fromEnd } = open(timelineOf(range(1, 100)), 100);
    await screen.findByText("본문 100");
    await waitFor(() => expect(fromEnd()).toBe(0));
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    expect(separator()).toBeNull();
  });

  it("5. 처음 한 번만 — 머무는 동안 새 글이 와도 구분선으로 다시 끌고 가지 않는다", async () => {
    const { qc, scroller, scrollTo, sender } = open(timelineOf(range(1, 100)), 80);
    await waitFor(() => expect(scroller().scrollTop).toBe(81 * ROW - CONTEXT));
    await scrollTo(1000);
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(101, 101)[0] as Message)));
    await screen.findByText("본문 101", undefined, { timeout: 1000 }).catch(() => undefined);
    await settle();
    expect(scroller().scrollTop).toBe(1000);
    expect(sender.request).not.toHaveBeenCalled();
  });

  it("5. 손을 대지 않아도 — 위치를 잡은 뒤 새 글이 와서 행 수가 바뀌어도 다시 겨누지 않는다", async () => {
    const { qc, scroller } = open(timelineOf(range(1, 100)), 80);
    await waitFor(() => expect(scroller().scrollTop).toBe(81 * ROW - CONTEXT));
    await settle();
    await pastVirtualizerReconcile();
    const before = scroller().scrollTop;
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, range(101, 101)[0] as Message)));
    await settle();
    expect(scroller().scrollTop).toBe(before);
  });

  it("5. 사용자가 스크롤을 잡으면(휠) 위치 잡기가 그 자리에서 멈춘다", async () => {
    const { scroller } = open(timelineOf(range(1, 100)), 80);
    await act(async () => {
      scroller().dispatchEvent(new Event("wheel"));
      scroller().scrollTop = 500;
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(scroller().scrollTop).toBe(500);
  });

  it("5. 구독 응답 전에 캐시가 낡았으면(들어갈 때 읽음 위치 뒤가 아직 안 옴) 응답으로 구분선이 생길 때 한 번 내려앉는다 — 그동안 읽음은 가지 않는다", async () => {
    // 캐시는 40 까지, 서버가 아는 최신은 100(스냅숏 seenSeq) — 이어 받기가 41..100 을 채운다
    useUnread.getState().beginSnapshot();
    useUnread.getState().applySnapshot({
      channels: [CH, CH2],
      conversations: [
        { conversationId: CH, channelId: CH, lastReadSeq: 40, latestSeq: 100, unread: true, mentions: 0 },
      ],
    });
    const { qc, scroller, sender } = open(timelineOf(range(1, 40)), 40);
    await screen.findByText("본문 40");
    await settle();
    expect(sender.request).not.toHaveBeenCalled();
    act(() =>
      updateTimeline(qc, CH, CH, (t) => ({ ...t, items: [...t.items, ...range(41, 100)], lastSeq: 100 })),
    );
    await screen.findByRole("separator", { name: "새 메시지" });
    await waitFor(() => expect(scroller().scrollTop).toBe(41 * ROW - CONTEXT));
    await settle();
    expect(sender.request).not.toHaveBeenCalled();
  });

  it("5. 이어 받은 것에 안 읽은 최상위 글이 없으면(구분선이 안 생김) 붙잡아 둔 읽음을 푼다", async () => {
    useUnread.getState().beginSnapshot();
    useUnread.getState().applySnapshot({
      channels: [CH, CH2],
      conversations: [
        { conversationId: CH, channelId: CH, lastReadSeq: 40, latestSeq: 50, unread: false, mentions: 0 },
      ],
    });
    const { qc, sender } = open(timelineOf(range(1, 40)), 40);
    await screen.findByText("본문 40");
    // 41..50 은 내 글이라 구분선이 서지 않는다
    act(() =>
      updateTimeline(qc, CH, CH, (t) => ({
        ...t,
        items: [
          ...t.items,
          ...Array.from({ length: 10 }, (_, i) => msg(41 + i, { bodyMd: `내 글 ${41 + i}` })),
        ],
        lastSeq: 50,
      })),
    );
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 50));
    expect(separator()).toBeNull();
  });

  it("5. 첫 붙임이 끝난 뒤에 온 이어 받기에 구분선이 없어도 — 따라가지 않던 끝으로 돌아가 읽음이 간다", async () => {
    known(40, 50);
    const { qc, sender, fromEnd } = open(timelineOf(range(1, 40)), 40);
    await screen.findByText("본문 40");
    await settle();
    act(() =>
      updateTimeline(qc, CH, CH, (t) => ({
        ...t,
        items: [
          ...t.items,
          ...Array.from({ length: 10 }, (_, i) => msg(41 + i, { bodyMd: `내 글 ${41 + i}` })),
        ],
        lastSeq: 50,
      })),
    );
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 50));
    expect(fromEnd()).toBe(0);
  });

  it("5. 낡은 캐시의 읽음 위치 뒤가 구분선을 세우지 않는 글(시스템 카드)뿐이어도, 내려앉은 뒤의 칩은 읽음 위치부터 센다", async () => {
    known(40, 100);
    const card = msg(41, {
      kind: "system",
      authorType: "system",
      authorId: undefined,
      bodyMd: "릴레이 한도에 닿았습니다",
      systemMeta: { kind: "relay_limit" },
    });
    const { qc, scroller } = open(timelineOf([...range(1, 40), card]), 40);
    await screen.findByRole("note");
    expect(separator()).toBeNull();
    await settle();
    await catchUp(qc, 42, 100);
    // 날짜 구분선 1 + 메시지 40 + 시스템 카드 1 뒤가 「새 메시지」 행
    await waitFor(() => expect(scroller().scrollTop).toBe(42 * ROW - CONTEXT));
    expect(screen.getByRole("button", { name: /새 메시지 60개/ })).toBeInTheDocument();
  });

  describe("낡은 캐시 이어 받기를 기다리는 동안 끝으로 가면 다 받은 뒤 끝으로 간다", () => {
    const send = (qc: ReturnType<typeof authorsClient>) =>
      act(() =>
        updateTimeline(qc, CH, CH, (t) =>
          addPending(t, {
            clientMsgId: "c-1",
            channelId: CH,
            bodyMd: "내 말",
            createdAt: new Date().toISOString(),
            state: "sending",
          }),
        ),
      );

    it("칩을 누르면 — 다 받기 전엔 읽음이 없고, 다 받은 뒤 끝에서 읽음이 간다", async () => {
      known(40, 100);
      const { qc, scroller, sender, fromEnd } = open(timelineOf(range(1, 60)), 40);
      const chip = await screen.findByRole("button", { name: /새 메시지 \d+개/ });
      await settle();
      expect(scroller().scrollTop).toBe(41 * ROW - CONTEXT);
      await userEvent.click(chip);
      await settle();
      expect(sender.request).not.toHaveBeenCalled();
      await catchUp(qc, 61, 100);
      await waitFor(() => expect(fromEnd()).toBe(0));
      await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    });

    it("보내면 — 다 받은 뒤 끝에서 내 글이 보이고 읽음은 그때 간다", async () => {
      known(40, 100);
      const { qc, sender, fromEnd } = open(timelineOf(range(1, 42)), 40);
      await screen.findByRole("separator", { name: "새 메시지" });
      await settle();
      await send(qc);
      await settle();
      expect(sender.request).not.toHaveBeenCalled();
      await catchUp(qc, 43, 100);
      await waitFor(() => expect(fromEnd()).toBe(0));
      await screen.findByText("내 말");
      await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    });

    it("구분선이 아직 없을 때(끝에서 열림) 보내도 다 받은 뒤 끝에서 내 글이 보인다", async () => {
      known(40, 100);
      const { qc, sender, fromEnd } = open(timelineOf(range(1, 40)), 40);
      await screen.findByText("본문 40");
      await settle();
      await send(qc);
      await settle();
      await catchUp(qc, 41, 100);
      await waitFor(() => expect(fromEnd()).toBe(0));
      await screen.findByText("내 말");
      await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    });
  });

  it("6. 결과로 가기 목표를 안고 열리면 구분선이 아니라 그 메시지로 간다", async () => {
    const target = range(10, 10)[0] as Message;
    act(() => requestJump({ conversationId: CH, messageId: target.id, seq: 10 }));
    const { sender } = open(timelineOf(range(1, 100)), 80);
    await waitFor(() =>
      expect(screen.getByText("본문 10").closest("[data-index]")).toHaveAttribute("data-highlighted", "true"),
    );
    await settle();
    expect(screen.getByText("본문 10")).toBeInTheDocument();
    expect(sender.request).not.toHaveBeenCalled();
  });

  it("6. 결과로 간 뒤 끝까지 내리면 읽음이 간다 — 목표를 안고 열린 목록은 읽음을 붙잡아 두지 않는다", async () => {
    const target = range(10, 10)[0] as Message;
    act(() => requestJump({ conversationId: CH, messageId: target.id, seq: 10 }));
    const { sender, scrollTo } = open(timelineOf(range(1, 100)), 80);
    await waitFor(() =>
      expect(screen.getByText("본문 10").closest("[data-index]")).toHaveAttribute("data-highlighted", "true"),
    );
    await settle();
    await pastVirtualizerReconcile();
    await scrollTo(MAX_TOP(102));
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
  });

  it("스레드 패널은 이 규칙을 타지 않는다 — entryReadSeq 를 받아도 끝에서 열고 채널 읽음을 보내지 않는다", async () => {
    const { fromEnd, sender } = open(timelineOf(range(1, 100)), 80, { threadRootId: "root-1" });
    await screen.findByText("본문 100");
    await waitFor(() => expect(fromEnd()).toBe(0));
    await settle();
    expect(fromEnd()).toBe(0);
    expect(sender.request).not.toHaveBeenCalled();
  });

  it("캐시 없이 들어가 구독 응답이 나중에 오면 그때 구분선이 위쪽에 오게 열고, 읽음을 보내지 않는다", async () => {
    const { qc, scroller, sender } = open(undefined, 80);
    expect(screen.getByRole("status", { name: "메시지를 불러오는 중" })).toBeInTheDocument();
    act(() => qc.setQueryData(qk.timeline(CH, CH), timelineOf(range(1, 100))));
    await waitFor(() => expect(scroller().scrollTop).toBe(81 * ROW - CONTEXT));
    // 읽음 전송기는 취소가 없다 — 한 번이라도 끝 보임으로 잡히면 그대로 나간다
    await act(() => new Promise((r) => setTimeout(r, 1_100)));
    expect(scroller().scrollTop).toBe(81 * ROW - CONTEXT);
    expect(sender.request).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /새 메시지 20개/ })).toBeInTheDocument();
  });

  it("캐시 없이 들어가면 이어 받기를 기다리지 않는다 — 채널의 끝이 답글이라 첫 응답의 lastSeq 가 최신에 못 미쳐도 곧 읽음이 간다", async () => {
    // 스냅숏의 최신은 105(답글) — 첫 구독은 루트만 싣는다(lastSeq 100)
    known(100, 105);
    const { qc, sender, fromEnd } = open(undefined, 100);
    act(() => qc.setQueryData(qk.timeline(CH, CH), timelineOf(range(1, 100))));
    await waitFor(() => expect(fromEnd()).toBe(0));
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
  });

  it("캐시로 연 세션 A — 같은 채널 B 의 seenSeq 가 A 의 lastSeq 보다 커도 이어 받기를 기다리지 않고 끝에서 A 의 읽음을 보낸다", async () => {
    // seq 는 채널 하나의 번호다 — B 의 최신(100)을 A 가 기다리면 A 의 이어 받기는 끝내 거기 닿지 않아 읽음이 가지 않는다
    const A = uid(41_000);
    const B = uid(41_001);
    useUnread.getState().beginSnapshot();
    useUnread.getState().applySnapshot({
      channels: [CH, CH2],
      conversations: [
        { conversationId: A, channelId: CH, lastReadSeq: 40, latestSeq: 40, unread: false, mentions: 0 },
        { conversationId: B, channelId: CH, lastReadSeq: 60, latestSeq: 100, unread: true, mentions: 0 },
      ],
    });
    const sender = { request: vi.fn(), dispose: vi.fn() };
    const qc = authorsClient();
    subscribedWith(
      qc,
      qk.timeline(CH, A),
      timelineOf(range(1, 40).map((m) => ({ ...m, conversationId: A }))),
    );
    renderWithClient(
      <ReadSenderContext.Provider value={sender}>
        <MessageList channelId={CH} conversationId={A} entryReadSeq={40} initialRect={RECT} />
      </ReadSenderContext.Provider>,
      qc,
    );
    await screen.findByText("본문 40");
    // 기다림의 끝(AWAIT_UNREAD_MAX_MS 5초)이 대신 보내기 전에 — 기다리지 않았다는 것을 시간으로 가른다
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(A, 40), { timeout: 1_500 });
    expect(sender.request.mock.calls.map(([id]) => id)).not.toContain(B);
  });

  it("읽은 자리가 0 이면(새 멤버가 처음 여는 채널) 구분선이 아니라 끝에서 열고 읽음이 간다", async () => {
    const { sender, fromEnd } = open(timelineOf(range(1, 100)), 0);
    await screen.findByText("본문 100");
    await waitFor(() => expect(fromEnd()).toBe(0));
    await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 100));
    expect(screen.queryByRole("button", { name: /새 메시지 \d+개/ })).toBeNull();
  });

  describe("낡은 캐시에 이미 구분선이 있을 때", () => {
    // 캐시는 42 까지(41·42 는 안 읽음), 서버가 아는 최신은 100. 구분선 뒤가 두 줄이라 구분선을 위에 두면 끝도 보인다
    it("이어 받기 전에는 끝이 보여도 읽음을 보내지 않고, 이어 받은 뒤에는 끝으로 끌려가지 않고 구분선에 선다", async () => {
      known(40, 100);
      const { qc, scroller, sender, fromEnd } = open(timelineOf(range(1, 42)), 40);
      await screen.findByRole("separator", { name: "새 메시지" });
      await settle();
      expect(sender.request).not.toHaveBeenCalled();

      await catchUp(qc, 43, 100);
      await waitFor(() => expect(scroller().scrollTop).toBe(41 * ROW - CONTEXT));
      await settle();
      expect(scroller().scrollTop).toBe(41 * ROW - CONTEXT);
      expect(fromEnd()).toBeGreaterThan(0);
      expect(sender.request).not.toHaveBeenCalled();
      expect(isViewingAtEnd(CH)).toBe(false);
      // 끝으로 가는 길 — 이어 받은 것까지 안 읽은 60개
      expect(screen.getByRole("button", { name: /새 메시지 60개/ })).toBeInTheDocument();
    });

    it("이어 받은 뒤에도 구분선과 끝이 한 화면이면 그때 끝 보임이다 — 다 받은 끝까지 읽음이 간다", async () => {
      known(40, 45);
      const { qc, sender } = open(timelineOf(range(1, 42)), 40);
      await screen.findByRole("separator", { name: "새 메시지" });
      await settle();
      expect(sender.request).not.toHaveBeenCalled();

      await catchUp(qc, 43, 45);
      await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 45));
      expect(sender.request).not.toHaveBeenCalledWith(CH, 42);
    });

    it("기다리는 동안 손을 대 옮긴 자리는 다 받은 뒤에도 그대로다 — 구분선으로 다시 끌고 가지 않고, 끝이 아니면 읽음이 가지 않는다", async () => {
      known(40, 100);
      const { qc, scroller, scrollTo, sender } = open(timelineOf(range(1, 42)), 40);
      await screen.findByRole("separator", { name: "새 메시지" });
      await settle();
      await scrollTo(1000);
      await catchUp(qc, 43, 100);
      await settle();
      expect(scroller().scrollTop).toBe(1000);
      expect(sender.request).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /새 메시지 60개/ })).toBeInTheDocument();
    });

    it("기다리는 동안 다른 글로 갔으면 다 받은 뒤에도 그 글에 남는다 — 구분선으로 되끌지 않는다", async () => {
      onTestFinished(() => useJumpStore.setState({ targets: {} }));
      known(40, 100);
      const { qc, scroller, sender } = open(timelineOf(range(1, 42)), 40);
      await screen.findByRole("separator", { name: "새 메시지" });
      await settle();
      act(() => requestJump({ conversationId: CH, messageId: msg(10).id, seq: 10 }));
      // 날짜 구분선 1 + 메시지 9 개 뒤의 글을 가운데
      const centered = 10 * ROW - (RECT.height - ROW) / 2;
      await waitFor(() => expect(scroller().scrollTop).toBe(centered));
      await catchUp(qc, 43, 100);
      await settle();
      expect(scroller().scrollTop).toBe(centered);
      expect(sender.request).not.toHaveBeenCalled();
    });

    it("기다리는 동안 손만 대고 끝에 남아 있어도 받는 글을 따라 내려가지 않는다 — 다 받은 뒤 그 자리는 끝이 아니라 읽음이 가지 않는다", async () => {
      // 캐시에 구분선이 아직 없는 쪽(끝에서 연다) — 손을 댔으므로 이어 받기가 구분선을 만들어도 내려앉지 않는다
      known(40, 100);
      const { qc, scroller, sender } = open(timelineOf(range(1, 40)), 40);
      await screen.findByText("본문 40");
      await settle();
      const oldEnd = MAX_TOP(41);
      expect(scroller().scrollTop).toBe(oldEnd);
      await act(async () => {
        scroller().dispatchEvent(new Event("pointerdown"));
        await new Promise((r) => setTimeout(r, 20));
      });
      await catchUp(qc, 41, 100);
      await settle();
      expect(scroller().scrollTop).toBe(oldEnd);
      expect(sender.request).not.toHaveBeenCalled();
    });

    it("기다리는 동안 손만 댄 자리가 다 받은 뒤에도 끝이 보이면 그 자리에서 끝 보임이다 — 읽음이 간다", async () => {
      // 이어 받은 것이 한 줄뿐이라 따라 내려가지 않아도 끝이 STICK_PX 안에 남는다
      known(40, 43);
      const { qc, scroller, sender } = open(timelineOf(range(1, 42)), 40);
      await screen.findByRole("separator", { name: "새 메시지" });
      await settle();
      await act(async () => {
        scroller().dispatchEvent(new Event("pointerdown"));
        await new Promise((r) => setTimeout(r, 20));
      });
      await catchUp(qc, 43, 43);
      await waitFor(() => expect(sender.request).toHaveBeenCalledWith(CH, 43));
    });

    /**
     * 5초(AWAIT_UNREAD_MAX_MS)는 가짜 시계로 건너뛴다 — 실제로 4.5초를 기다리면 서버·웹 테스트가 함께 도는 부하에서 그 사이에
     * 판정이 먼저 나 깨졌다(plan.md 이월). 타이머만 가짜로 두고 저절로도 흐르게 한다: rAF·performance.now(첫 붙임)와
     * findBy·waitFor 의 대기는 그대로 돈다
     */
    it("이어 받기가 끝내 안 오면 5초 뒤 가진 것으로 판정한다 — 그때 구분선과 끝이 한 화면이면 읽음이 간다", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
        shouldAdvanceTime: true,
      });
      onTestFinished(() => void vi.useRealTimers());
      known(40, 100);
      const { sender } = open(timelineOf(range(1, 42)), 40);
      await screen.findByRole("separator", { name: "새 메시지" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_500);
      });
      expect(sender.request).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(sender.request).toHaveBeenCalledWith(CH, 42);
    });
  });
});

describe("MessageList 응답 안의 활동", () => {
  const TOOL_EVENTS = [
    { type: "REASONING_MESSAGE_START", runId: RUN, seq: 1, ts: "2027-01-15T08:00:00.000Z", messageId: "r" },
    {
      type: "REASONING_MESSAGE_CONTENT",
      runId: RUN,
      seq: 2,
      ts: "2027-01-15T08:00:00.000Z",
      messageId: "r",
      delta: "먼저 파일을 읽자",
    },
    { type: "REASONING_MESSAGE_END", runId: RUN, seq: 3, ts: "2027-01-15T08:00:01.000Z", messageId: "r" },
    {
      type: "TOOL_CALL_START",
      runId: RUN,
      seq: 4,
      ts: "2027-01-15T08:00:01.000Z",
      toolCallId: "t1",
      toolCallName: "Read",
    },
    {
      type: "TOOL_CALL_RESULT",
      runId: RUN,
      seq: 5,
      ts: "2027-01-15T08:00:03.000Z",
      toolCallId: "t1",
      content: "ok",
      ok: true,
    },
  ];
  const eventCalls = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).includes(`/runs/${RUN}/events`)).length;
  const answer = (over: Partial<Message> = {}) =>
    msg(1, { authorType: "agent", authorId: AGENT, bodyMd: "답 본문", runId: RUN, ...over });
  const summary = () => screen.getByRole("button", { name: /^활동/ });
  const finishedEvent = (seq: number) =>
    RunEvent.parse({ type: "RUN_FINISHED", runId: RUN, seq, ts: "2027-01-15T08:00:04.000Z", messageIds: [] });

  beforeEach(() => useRunStore.getState().reset());
  afterEach(() => useRunStore.getState().reset());

  it("runId 있는 에이전트 메시지는 요약 「활동」만 — 펼치기 전에는 부르지 않는다", async () => {
    setup(timelineOf([answer(), msg(2, { bodyMd: "사람 글", runId: undefined })]));
    await screen.findByText("답 본문");
    expect(summary()).toHaveTextContent(/^활동$/);
    expect(summary()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByRole("button", { name: /^활동/ })).toHaveLength(1);
    expect(eventCalls()).toBe(0);
  });

  it("펼치면 GET /runs/<id>/events 한 번, 받은 뒤 요약에 수", async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes(`/runs/${RUN}/events`)
        ? Response.json({ events: TOOL_EVENTS })
        : new Response("{}", { status: 500 }),
    );
    setup(timelineOf([answer()]));
    await userEvent.click(await screen.findByRole("button", { name: /^활동/ }));
    await waitFor(() => expect(summary()).toHaveTextContent("활동 · 추론 · 도구 1 · 3초"));
    expect(screen.getByText("먼저 파일을 읽자")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Read 자세히" })).toBeInTheDocument();
    // 접었다 다시 펼쳐도 더 부르지 않는다
    await userEvent.click(summary());
    await userEvent.click(summary());
    expect(eventCalls()).toBe(1);
  });

  it("빈 응답이면 「활동 기록이 없습니다」", async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes(`/runs/${RUN}/events`)
        ? Response.json({ events: [] })
        : new Response("{}", { status: 500 }),
    );
    setup(timelineOf([answer()]));
    await userEvent.click(await screen.findByRole("button", { name: /^활동/ }));
    expect(await screen.findByText("활동 기록이 없습니다")).toBeInTheDocument();
  });

  it("실패면 그 자리에 「활동을 불러오지 못했습니다」+「다시 시도」, 전역 토스트 없음", async () => {
    const error = vi.spyOn(toast, "error");
    setup(timelineOf([answer()]));
    await userEvent.click(await screen.findByRole("button", { name: /^활동/ }));
    expect(await screen.findByText("활동을 불러오지 못했습니다")).toBeInTheDocument();
    expect(error).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async () => Response.json({ events: TOOL_EVENTS }));
    await userEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    await waitFor(() => expect(summary()).toHaveTextContent("활동 · 추론 · 도구 1"));
  });

  it("그 탭에서 막 끝난 런(처음부터 본 런)은 호출 없이 수가 바로 보인다", async () => {
    const store = useRunStore.getState();
    act(() => {
      store.applyState(runState({ status: "queued" }));
      for (const e of TOOL_EVENTS) store.applyEvent(RunEvent.parse(e));
      store.applyEvent(textDelta(6, "답"));
      store.applyEvent(finishedEvent(7));
      store.applyState(runState({ status: "done" }));
      store.remove(RUN);
    });
    setup(timelineOf([answer()]));
    await waitFor(() => expect(summary()).toHaveTextContent("활동 · 추론 · 도구 1 · 3초"));
    await userEvent.click(summary());
    expect(screen.getByText("먼저 파일을 읽자")).toBeInTheDocument();
    expect(eventCalls()).toBe(0);
  });

  it("결과 없이 끝난 도구는 확정된 메시지에서 도는 중이 아니라 「결과 없음」", async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes(`/runs/${RUN}/events`)
        ? Response.json({ events: TOOL_EVENTS.slice(0, -1) })
        : new Response("{}", { status: 500 }),
    );
    setup(timelineOf([answer()]));
    await userEvent.click(await screen.findByRole("button", { name: /^활동/ }));
    expect(await screen.findByRole("img", { name: "결과 없음" })).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "실행 중" })).not.toBeInTheDocument();
  });

  it("도는 런이 도중에 올린 메시지의 도구는 「실행 중」, 그 런이 끝나면 「결과 없음」", async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes(`/runs/${RUN}/events`)
        ? Response.json({ events: TOOL_EVENTS.slice(0, -1) })
        : new Response("{}", { status: 500 }),
    );
    const store = useRunStore.getState();
    act(() => store.applyState(runState({ status: "tool" })));
    setup(timelineOf([answer()]));
    // 버블도 제 활동 줄을 그린다 — 확정 메시지 안만 본다
    const message = within((await screen.findByText("답 본문")).closest("article") as HTMLElement);
    await userEvent.click(message.getByRole("button", { name: /^활동/ }));
    expect(await message.findByRole("img", { name: "실행 중" })).toBeInTheDocument();
    expect(message.queryByRole("img", { name: "결과 없음" })).not.toBeInTheDocument();

    act(() => store.applyState(runState({ status: "aborted" })));
    expect(message.getByRole("img", { name: "결과 없음" })).toBeInTheDocument();
    expect(message.queryByRole("img", { name: "실행 중" })).not.toBeInTheDocument();
  });

  it("처음부터 본 런에 활동이 없었으면(바로 답한 런) 요약 줄이 없다", async () => {
    const store = useRunStore.getState();
    act(() => {
      store.applyState(runState({ status: "queued" }));
      store.applyEvent(textDelta(1, "답"));
      store.applyEvent(finishedEvent(2));
    });
    setup(timelineOf([answer()]));
    await screen.findByText("답 본문");
    expect(screen.queryByRole("button", { name: /^활동/ })).toBeNull();
  });

  it("끊긴 사이 끝난 런(끝 이벤트를 못 보고 지운 런)은 굳히지 않는다 — 펼치면 GET 한 번", async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes(`/runs/${RUN}/events`)
        ? Response.json({ events: TOOL_EVENTS })
        : new Response("{}", { status: 500 }),
    );
    const store = useRunStore.getState();
    act(() => {
      store.applyState(runState({ status: "queued" }));
      store.applyEvent(RunEvent.parse(TOOL_EVENTS[0]));
      // 재연결 구독 응답의 activeRuns 에 없다 — applySubscribed 가 지운다(사이의 이벤트·끝은 못 봤다)
      store.remove(RUN);
    });
    setup(timelineOf([answer()]));
    await screen.findByText("답 본문");
    expect(summary()).toHaveTextContent(/^활동$/);
    expect(eventCalls()).toBe(0);
    await userEvent.click(summary());
    await waitFor(() => expect(summary()).toHaveTextContent("활동 · 추론 · 도구 1 · 3초"));
    expect(screen.getByRole("button", { name: "Read 자세히" })).toBeInTheDocument();
    expect(eventCalls()).toBe(1);
  });

  it("한 런의 메시지가 여럿이면 요약 줄은 가장 앞(seq 가 작은) 메시지에 하나만", async () => {
    setup(
      timelineOf([
        answer({ bodyMd: "먼저 게시" }),
        msg(2, { authorType: "agent", authorId: AGENT, bodyMd: "마지막 답", runId: RUN }),
      ]),
    );
    const first = (await screen.findByText("먼저 게시")).closest("article");
    const last = screen.getByText("마지막 답").closest("article");
    expect(screen.getAllByRole("button", { name: /^활동/ })).toHaveLength(1);
    expect(within(first as HTMLElement).getByRole("button", { name: /^활동/ })).toBeInTheDocument();
    expect(within(last as HTMLElement).queryByRole("button", { name: /^활동/ })).toBeNull();
  });

  it("스레드 패널의 에이전트 답글에도 같다", async () => {
    const root = msg(1, { bodyMd: "루트" });
    const reply = msg(2, {
      authorType: "agent",
      authorId: AGENT,
      bodyMd: "스레드 답",
      runId: RUN,
      threadRootId: root.id,
    });
    const qc = authorsClient();
    subscribedWith(qc, qk.thread(CH, CH, root.id), timelineOf([root, reply]));
    renderWithClient(
      <MessageList channelId={CH} conversationId={CH} threadRootId={root.id} initialRect={RECT} />,
      qc,
    );
    await screen.findByText("스레드 답");
    expect(summary()).toHaveTextContent(/^활동$/);
    expect(eventCalls()).toBe(0);
  });
});

describe("MessageList 답 묶음", () => {
  const FIN = uid(12);
  const FIN_AGENT = { ...DEV, id: FIN, handle: "fin", name: "Fin", providerAgentId: "fin" };
  const [RA, RB] = [uid(301), uid(302)];
  const people = range(1, 30, { authorType: "user", authorId: USER });
  const root = msg(31, { bodyMd: "@dev 봐줘" });
  const answer = (seq: number, agentId: string, runId: string, bodyMd: string) =>
    msg(seq, {
      authorType: "agent",
      authorId: agentId,
      runId,
      bodyMd,
      runRoot: { runId, agentId, rootMessageId: root.id, triggerMessageId: root.id },
    });
  beforeEach(() => {
    useRunStore.getState().reset();
    useBundleExpansion.getState().reset();
  });
  const draw = (items: Message[], threadRootId?: string) => {
    const qc = authorsClient([DEV, FIN_AGENT]);
    subscribedWith(
      qc,
      threadRootId === undefined ? qk.timeline(CH, CH) : qk.thread(CH, CH, threadRootId),
      timelineOf(items),
    );
    const view = renderWithClient(
      <MessageList channelId={CH} conversationId={CH} threadRootId={threadRootId} initialRect={RECT} />,
      qc,
    );
    const scroller = () => view.container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
    const atEnd = () => scroller().scrollTop === scroller().scrollHeight - scroller().clientHeight;
    return { ...view, qc, atEnd };
  };

  it("두 에이전트 답은 루트 아래 묶음으로, 메인에 따로 없다", async () => {
    draw([...people, root, answer(32, AGENT, RA, "dev 의 답"), answer(33, FIN, RB, "fin 의 답")]);
    const group = await screen.findByRole("group", { name: "@dev·@fin 답" });
    // 답은 접힌 줄의 미리보기로만 — 메시지 행(article)으로 따로 그리지 않는다
    expect(within(group).getByRole("button", { name: /@dev/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("dev 의 답").closest("article")).toBeNull();
    // 루트 바로 뒤
    const rootRow = screen.getByText("@dev 봐줘").closest("[data-index]") as HTMLElement;
    const groupRow = group.closest("[data-index]") as HTMLElement;
    expect(Number(groupRow.dataset.index)).toBe(Number(rootRow.dataset.index) + 1);
  });

  it("스레드 패널(threadRootId)에서는 여럿을 부른 스레드 답글 아래에 묶는다 — 답은 그 줄 안(부른 글 기준 설계 덧붙임)", async () => {
    const r = msg(1, { bodyMd: "루트" });
    const q = msg(2, { bodyMd: "둘에게 묻는다", threadRootId: r.id });
    const inThread = (seq: number, agentId: string, runId: string, bodyMd: string) =>
      msg(seq, {
        authorType: "agent",
        authorId: agentId,
        runId,
        bodyMd,
        threadRootId: r.id,
        runRoot: { runId, agentId, rootMessageId: q.id, triggerMessageId: q.id },
      });
    draw([r, q, inThread(3, AGENT, RA, "dev 스레드 답"), inThread(4, FIN, RB, "fin 스레드 답")], r.id);
    const group = await screen.findByRole("group", { name: "@dev·@fin 답" });
    // 접힌 줄에는 미리보기뿐 — 답 글(article)은 펼쳐야 보인다
    expect(screen.getByText("dev 스레드 답").closest("article")).toBeNull();
    // 묶음은 그 답글 바로 아래
    expect(
      screen.getByText("둘에게 묻는다").compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await userEvent.click(within(group).getByRole("button", { name: /^@dev 답/ }));
    await waitFor(() =>
      expect(
        within(group)
          .getAllByText("dev 스레드 답")
          .some((el) => el.closest("article")),
      ).toBe(true),
    );
  });

  it("둘째 런이 시작되면 첫 답이 묶음으로 옮겨 가고 바닥 고정이 유지된다", async () => {
    // 행 높이를 추정(64)과 다르게 — 마지막 행이 묶음 행(새 key)으로 바뀌어 추정으로 먼저 잡혔다 재어지는 경로
    restore();
    restore = stubScrollLayout({ ...RECT, rowHeight: 55 });
    const { atEnd } = draw([...people, root, answer(32, AGENT, RA, "dev 의 답")]);
    expect((await screen.findByText("dev 의 답")).closest("article")).not.toBeNull();
    await waitFor(() => expect(atEnd()).toBe(true));
    // 앞선 끝 맞추기가 멎은 뒤에 바꾼다(위 「마지막 행이 다른 key 로 바뀌면」 시험과 같은 까닭)
    await act(() => new Promise((r) => setTimeout(r, 300)));
    act(() =>
      useRunStore.getState().applyState(
        runState({
          id: RB,
          agentId: FIN,
          status: "queued",
          rootMessageId: root.id,
          triggerMessageId: root.id,
        }),
      ),
    );
    const group = await screen.findByRole("group", { name: "@dev·@fin 답" });
    expect(within(group).getByRole("button", { name: /@fin/ })).toHaveTextContent("대기 중");
    expect(screen.getByText("dev 의 답").closest("article")).toBeNull();
    await waitFor(() => expect(atEnd()).toBe(true));
  });

  it("묶음 런의 승인 카드는 그 줄에 하나 — 목록 맨 아래에 따로 서지 않는다", async () => {
    useApprovalStore.getState().reset();
    onTestFinished(() => useApprovalStore.getState().reset());
    act(() => useApprovalStore.getState().apply(approval({ runId: RB, agentId: FIN })));
    const { container } = draw([root, answer(32, AGENT, RA, "dev 의 답"), answer(33, FIN, RB, "fin 의 답")]);
    const card = await screen.findByRole("group", { name: /^승인 요청/ });
    expect(container.querySelector(`[data-run-id="${RB}"]`)).toContainElement(card);
    // 날짜 · 루트 글 · 묶음
    expect(container.querySelectorAll("[data-index]")).toHaveLength(3);
  });
});

describe("MessageList 「답 도착」 칩", () => {
  const FIN = uid(12);
  const FIN_AGENT = { ...DEV, id: FIN, handle: "fin", name: "Fin", providerAgentId: "fin" };
  const [RA, RB] = [uid(301), uid(302)];
  const root = msg(1, { bodyMd: "@dev 봐줘" });
  const answer = (seq: number, agentId: string, runId: string, bodyMd: string) =>
    msg(seq, {
      authorType: "agent",
      authorId: agentId,
      runId,
      bodyMd,
      runRoot: { runId, agentId, rootMessageId: root.id, triggerMessageId: root.id },
    });
  beforeEach(() => {
    useRunStore.getState().reset();
    useBundleExpansion.getState().reset();
  });
  const draw = (items: Message[] | Timeline) => {
    const qc = authorsClient([DEV, FIN_AGENT]);
    subscribedWith(qc, qk.timeline(CH, CH), Array.isArray(items) ? timelineOf(items) : items);
    const view = renderWithClient(<MessageList channelId={CH} conversationId={CH} initialRect={RECT} />, qc);
    const scroller = () => view.container.querySelector<HTMLElement>("[data-scroller]") as HTMLElement;
    const atEnd = () => scroller().scrollTop === scroller().scrollHeight - scroller().clientHeight;
    return { ...view, qc, atEnd, scroller };
  };
  const later = range(4, 60, { authorType: "user", authorId: USER });

  it("화면 밖 묶음에 답이 오면 「답 도착」 칩, 누르면 그 묶음으로", async () => {
    const { qc, atEnd, scroller } = draw([
      root,
      answer(2, AGENT, RA, "dev 의 답"),
      answer(3, FIN, RB, "fin 첫 답"),
      ...later,
    ]);
    await waitFor(() => expect(atEnd()).toBe(true));
    expect(screen.queryByRole("group", { name: /답$/ })).toBeNull();
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, answer(61, FIN, RB, "fin 둘째 답"))));
    const chip = await screen.findByRole("button", { name: "@fin 새 답변 보기" });
    // 묶음이 위에 있으면 위 화살표
    expect(chip.querySelector(".lucide-arrow-up")).not.toBeNull();
    // 바닥 따라가기·「새 메시지」 칩은 없다 — 묶음 안 글은 루트 자리에 있다
    expect(atEnd()).toBe(true);
    expect(screen.queryByRole("button", { name: /^새 메시지/ })).toBeNull();
    const top = scroller().scrollTop;
    await userEvent.click(chip);
    const lane = await screen.findByRole("button", { name: /^@fin / });
    await waitFor(() => expect(lane).toHaveAttribute("aria-expanded", "true"));
    expect(scroller().scrollTop).toBeLessThan(top);
    expect(screen.queryByRole("button", { name: /답 도착/ })).toBeNull();
  });

  it("떨어진 창을 최신 쪽으로 갈아 끼우면 옛 답에 칩이 없다 — 그 뒤 실시간 답에는 뜬다", async () => {
    const top = msg(100, { bodyMd: "@dev @fin 봐줘" });
    const old = (seq: number, agentId: string, runId: string) =>
      msg(seq, {
        authorType: "agent",
        authorId: agentId,
        runId,
        bodyMd: `옛 답 ${seq}`,
        runRoot: { runId, agentId, rootMessageId: top.id, triggerMessageId: top.id },
      });
    const { qc } = draw({ ...timelineOf(range(1, 20)), hasNewer: true, lastSeq: 160 });
    await screen.findByText("본문 20");
    const latest = [
      top,
      old(101, AGENT, RA),
      old(102, FIN, RB),
      ...range(103, 160, { authorType: "user", authorId: USER }),
    ];
    act(() => qc.setQueryData(qk.timeline(CH, CH), timelineOf(latest)));
    await screen.findByText("본문 160");
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole("button", { name: /답 도착/ })).toBeNull();
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, old(161, FIN, RB))));
    expect(await screen.findByRole("button", { name: "@fin 새 답변 보기" })).toBeInTheDocument();
  });

  it("떨어진 창을 아래로 이어 받는 동안 옛 답에 칩이 없다 — 다 붙은 뒤 실시간 답에는 뜬다", async () => {
    const top = msg(21, { bodyMd: "@dev @fin 봐줘" });
    const old = (seq: number, agentId: string, runId: string) =>
      msg(seq, {
        authorType: "agent",
        authorId: agentId,
        runId,
        bodyMd: `옛 답 ${seq}`,
        runRoot: { runId, agentId, rootMessageId: top.id, triggerMessageId: top.id },
      });
    const { qc } = draw({ ...timelineOf(range(1, 20)), hasNewer: true, lastSeq: 160 });
    await screen.findByText("본문 20");
    act(() =>
      updateTimeline(qc, CH, CH, (t) =>
        appendNewer(
          t,
          [
            top,
            old(22, AGENT, RA),
            old(23, FIN, RB),
            ...range(24, 100, { authorType: "user", authorId: USER }),
          ],
          true,
        ),
      ),
    );
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole("button", { name: /답 도착/ })).toBeNull();
    act(() =>
      updateTimeline(qc, CH, CH, (t) =>
        appendNewer(
          t,
          [old(101, FIN, RB), ...range(102, 160, { authorType: "user", authorId: USER })],
          false,
        ),
      ),
    );
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole("button", { name: /답 도착/ })).toBeNull();
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, old(161, FIN, RB))));
    expect(await screen.findByRole("button", { name: "@fin 새 답변 보기" })).toBeInTheDocument();
  });

  it("묶음이 화면 아래에 있으면 칩 화살표가 아래", async () => {
    const top = msg(60, { bodyMd: "@dev @fin 봐줘" });
    const a = (seq: number, agentId: string, runId: string) =>
      msg(seq, {
        authorType: "agent",
        authorId: agentId,
        runId,
        bodyMd: `답 ${seq}`,
        runRoot: { runId, agentId, rootMessageId: top.id, triggerMessageId: top.id },
      });
    const { qc, atEnd, scroller } = draw([
      ...range(1, 59, { authorType: "user", authorId: USER }),
      top,
      a(61, AGENT, RA),
      a(62, FIN, RB),
    ]);
    await waitFor(() => expect(atEnd()).toBe(true));
    await act(async () => {
      scroller().dispatchEvent(new Event("wheel"));
      scroller().scrollTop = 0;
      scroller().dispatchEvent(new Event("scroll"));
      await new Promise((r) => setTimeout(r, 10));
    });
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, a(63, FIN, RB))));
    const chip = await screen.findByRole("button", { name: "@fin 새 답변 보기" });
    expect(chip.querySelector(".lucide-arrow-down")).not.toBeNull();
    expect(chip.querySelector(".lucide-arrow-up")).toBeNull();
  });

  it("묶음이 화면 안이면 칩이 없다", async () => {
    const { qc } = draw([root, answer(2, AGENT, RA, "dev 의 답"), answer(3, FIN, RB, "fin 첫 답")]);
    await screen.findByRole("group", { name: "@dev·@fin 답" });
    act(() => updateTimeline(qc, CH, CH, (t) => upsert(t, answer(4, FIN, RB, "fin 둘째 답"))));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole("button", { name: /답 도착/ })).toBeNull();
  });
});
