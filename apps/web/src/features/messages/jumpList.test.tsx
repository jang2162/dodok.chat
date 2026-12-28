import type { Agent, Message } from "@dodok/shared";
import { _resetIOSDetectionForTests } from "@tanstack/react-virtual";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "@/ui/toast";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { qk } from "@/api/queries";
import { getTimeline, setChannelSeq } from "@/realtime/timelineCache";
import { AGENT, CH, msg, uid, USER } from "../../../test/fixtures";
import { authorsClient, DEV, renderWithClient } from "../../../test/messages";
import { recordMoves, remeasureRows, setViewportHeight, stubScrollLayout } from "../../../test/scrollLayout";
import { json } from "../../../test/shellApi";
import { useBundleExpansion } from "./bundleExpansion";
import { HIGHLIGHT_MS, requestJump, useJumpStore } from "./jumpTarget";
import { MessageList } from "./MessageList";
import { addPending, emptyTimeline, type Timeline, upsert } from "./timeline";

const RECT = { width: 800, height: 600 };
const range = (from: number, to: number): Message[] =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    msg(from + i, { authorType: "agent", authorId: AGENT, bodyMd: `본문 ${from + i}` }),
  );
const timelineOf = (items: Message[], over: Partial<Timeline> = {}): Timeline => ({
  ...emptyTimeline(),
  items,
  hasOlder: true,
  lastSeq: items.at(-1)?.seq ?? 0,
  ...over,
});
const url = (q: string) => `/api/v1/orgs/default/conversations/${CH}/messages?${q}`;

let restore: () => void;
let routes: Map<string, () => Response | Promise<Response>>;
let fetchMock: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
beforeEach(() => {
  restore = stubScrollLayout(RECT);
  routes = new Map();
  fetchMock = vi.fn<typeof globalThis.fetch>(
    async (input) => routes.get(String(input))?.() ?? json(404, { code: "NOT_FOUND", message: "없음" }),
  );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useJumpStore.setState({ targets: {} });
});

/** 세션 타임라인을 채우고 그 채널을 구독한 것으로(채널 커서) — `subscribed: false` 면 구독 전(사본에서 복원한 목록) */
function setup(
  t: Timeline,
  { subscribed = true, agents = [DEV] }: { subscribed?: boolean; agents?: Agent[] } = {},
) {
  const qc = authorsClient(agents);
  qc.setQueryData(qk.timeline(CH, CH), t);
  if (subscribed) setChannelSeq(qc, CH, t.lastSeq);
  const view = renderWithClient(<MessageList channelId={CH} conversationId={CH} initialRect={RECT} />, qc);
  const row = (text: string) => screen.getByText(text).closest<HTMLElement>("[data-index]");
  return { ...view, qc, row };
}
const fetched = () => fetchMock.mock.calls.map((c) => String(c[0]));
const jumpTo = (seq: number) => act(() => requestJump({ conversationId: CH, messageId: msg(seq).id, seq }));

describe("결과로 가기 — 채널 목록", () => {
  it("가진 메시지면 받지 않고 그 행으로 스크롤해 강조한다 — 강조는 2초 뒤 풀린다", async () => {
    const { row } = setup(timelineOf(range(1, 100)));
    // 처음은 끝에 붙는다 — 10번 행은 그려지지 않는다
    await waitFor(() => expect(screen.queryByText("본문 10")).toBeNull());
    jumpTo(10);
    await waitFor(() => expect(row("본문 10")).toHaveAttribute("data-highlighted", "true"));
    expect(fetched().filter((u) => u.includes("/messages"))).toEqual([]);
    expect(HIGHLIGHT_MS).toBe(2_000);
    await waitFor(() => expect(row("본문 10")).not.toHaveAttribute("data-highlighted"), {
      timeout: HIGHLIGHT_MS + 1_000,
    });
  });

  it("초점을 바라는 목표(검색에서 골랐다)면 도착한 행이 초점을 받는다 — 강조가 풀려도 그대로", async () => {
    const { row } = setup(timelineOf(range(1, 100)));
    await waitFor(() => expect(screen.queryByText("본문 10")).toBeNull());
    act(() => requestJump({ conversationId: CH, messageId: msg(10).id, seq: 10 }, { focus: true }));
    await waitFor(() => expect(row("본문 10")).toHaveFocus());
    expect(row("본문 10")).toHaveAttribute("tabindex", "-1");
    await waitFor(() => expect(row("본문 10")).not.toHaveAttribute("data-highlighted"), {
      timeout: HIGHLIGHT_MS + 1_000,
    });
    expect(row("본문 10")).toHaveFocus();
  });

  it("초점을 바라지 않는 목표는 초점을 옮기지 않는다", async () => {
    const { row } = setup(timelineOf(range(1, 100)));
    await waitFor(() => expect(screen.queryByText("본문 10")).toBeNull());
    jumpTo(10);
    await waitFor(() => expect(row("본문 10")).toHaveAttribute("data-highlighted", "true"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(row("본문 10")).not.toHaveFocus();
    expect(row("본문 10")).not.toHaveAttribute("tabindex");
  });

  it("가지지 않은 메시지도 around 로 받은 뒤 도착하면 초점을 받는다", async () => {
    routes.set(url("limit=50&around=10"), () =>
      json(200, { messages: range(1, 20), hasMore: false, hasMoreAfter: true }),
    );
    const { row } = setup(timelineOf(range(60, 100)));
    act(() => requestJump({ conversationId: CH, messageId: msg(10).id, seq: 10 }, { focus: true }));
    await waitFor(() => expect(row("본문 10")).toHaveFocus());
  });

  it("받는 동안 사람이 다른 곳(작성기 등)으로 옮긴 초점은 도착해도 그대로 둔다", async () => {
    let answer: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const { row } = setup(timelineOf(range(60, 100)));
    const input = document.createElement("input");
    document.body.append(input);
    try {
      act(() => requestJump({ conversationId: CH, messageId: msg(10).id, seq: 10 }, { focus: true }));
      await waitFor(() => expect(fetched()).toContain(url("limit=50&around=10")));
      input.focus();
      answer(json(200, { messages: range(1, 20), hasMore: false, hasMoreAfter: true }));
      await waitFor(() => expect(row("본문 10")).toHaveAttribute("data-highlighted", "true"));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(input).toHaveFocus();
    } finally {
      input.remove();
    }
  });

  it("강조는 색만 바꾸고 움직임은 prefers-reduced-motion 이면 끈다", async () => {
    const { row } = setup(timelineOf(range(1, 30)));
    jumpTo(5);
    await waitFor(() => expect(row("본문 5")).toHaveAttribute("data-highlighted", "true"));
    expect(row("본문 5")).toHaveClass("motion-reduce:transition-none");
  });

  it("가지지 않은 메시지면 around 페이지로 갈아 끼우고 강조 — 더 새것이 있으면 「최신 메시지로 이동」", async () => {
    routes.set(url("limit=50&around=10"), () =>
      json(200, { messages: range(1, 20), hasMore: false, hasMoreAfter: true }),
    );
    const { qc, row } = setup(timelineOf(range(60, 100)));
    jumpTo(10);
    await waitFor(() => expect(row("본문 10")).toHaveAttribute("data-highlighted", "true"));
    expect(getTimeline(qc, CH, CH)).toMatchObject({ hasNewer: true, lastSeq: 100 });
    expect(screen.getByRole("button", { name: /최신 메시지로/ })).toBeInTheDocument();
  });

  it("목표를 안고 열린 목록은 끝으로 붙지 않는다 — around 를 받는 동안에도", async () => {
    let answer: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    requestJump({ conversationId: CH, messageId: msg(10).id, seq: 10 });
    const { container, row } = setup(timelineOf(range(60, 100)));
    const scroller = container.querySelector<HTMLElement>("[data-scroller]")!;
    await new Promise((r) => setTimeout(r, 50));
    expect(scroller.scrollTop).toBe(0);
    answer(json(200, { messages: range(1, 20), hasMore: false, hasMoreAfter: true }));
    await waitFor(() => expect(row("본문 10")).toHaveAttribute("data-highlighted", "true"));
  });

  it("around 를 받는 사이 목록이 바뀌어도(wire 새 메시지) around 는 한 번만 부른다", async () => {
    let answer: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const { qc, row } = setup(timelineOf(range(60, 100)));
    jumpTo(10);
    await waitFor(() => expect(fetched()).toContain(url("limit=50&around=10")));
    act(() => qc.setQueryData<Timeline>(qk.timeline(CH, CH), (t) => upsert(t!, range(101, 101)[0]!)));
    act(() => qc.setQueryData<Timeline>(qk.timeline(CH, CH), (t) => upsert(t!, range(102, 102)[0]!)));
    await screen.findByText("본문 102");
    await new Promise((r) => setTimeout(r, 20));
    expect(fetched().filter((u) => u === url("limit=50&around=10"))).toHaveLength(1);
    answer(json(200, { messages: range(1, 20), hasMore: false, hasMoreAfter: true }));
    await waitFor(() => expect(row("본문 10")).toHaveAttribute("data-highlighted", "true"));
  });

  it("구독 전(채널 커서 없음 — 오프라인 사본에서 복원)이면 기다렸다가 받는다 — 구독 뒤의 다시 받기가 덮지 않게", async () => {
    routes.set(url("limit=50&around=10"), () =>
      json(200, { messages: range(1, 20), hasMore: false, hasMoreAfter: true }),
    );
    const { qc, row } = setup(timelineOf(range(60, 100)), { subscribed: false });
    jumpTo(10);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetched()).not.toContain(url("limit=50&around=10"));
    act(() => setChannelSeq(qc, CH, 100));
    await waitFor(() => expect(row("본문 10")).toHaveAttribute("data-highlighted", "true"));
  });

  it("받아도 그 메시지가 없으면(지워졌다) 안내 한 줄 뒤 목표를 버린다", async () => {
    const info = vi.spyOn(toast, "info");
    routes.set(url("limit=50&around=10"), () =>
      json(200, { messages: range(1, 9), hasMore: false, hasMoreAfter: true }),
    );
    setup(timelineOf(range(60, 100)));
    jumpTo(10);
    await waitFor(() => expect(info).toHaveBeenCalledWith("메시지를 찾을 수 없습니다"));
    expect(useJumpStore.getState().targets).toEqual({});
  });

  it("받지 못하면(오류) 토스트 한 줄 뒤 목표를 버린다", async () => {
    const error = vi.spyOn(toast, "error");
    routes.set(url("limit=50&around=10"), () => json(500, { code: "INTERNAL", message: "서버 오류" }));
    setup(timelineOf(range(60, 100)));
    jumpTo(10);
    await waitFor(() => expect(error).toHaveBeenCalledWith("서버 오류"));
    expect(useJumpStore.getState().targets).toEqual({});
  });
});

describe("간 글을 붙든다", () => {
  /** 잴 때마다 물어보는 행 높이 — 추정(64)과 다르고, 시험이 도중에 키운다 */
  let height = 100;
  beforeEach(() => {
    height = 100;
    restore();
    restore = stubScrollLayout({ ...RECT, rowHeight: () => height });
    routes.set(url("limit=50&around=10"), () =>
      json(200, { messages: range(1, 50), hasMore: false, hasMoreAfter: true }),
    );
  });
  const frames = (ms = 100) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  const open = (t: Timeline) => {
    const view = setup(t);
    const scroller = view.container.querySelector<HTMLElement>("[data-scroller]")!;
    /** 그 글의 윗변이 목록 화면 위에서 떨어진 거리. 그려지지 않았으면 undefined */
    const at = (text: string) => {
      const row = screen.queryByText(text)?.closest<HTMLElement>("[data-index]");
      const start = row && /translateY\(([\d.]+)px\)/.exec(row.style.transform)?.[1];
      return start ? Number(start) - scroller.scrollTop : undefined;
    };
    const atEnd = () => scroller.scrollTop === scroller.scrollHeight - scroller.clientHeight;
    return { ...view, scroller, at, atEnd };
  };
  const centered = () => (RECT.height - height) / 2;
  /** 받지 않은 10번 글로 가서 자리가 잡힐 때까지 */
  const arrived = async () => {
    const view = open(timelineOf(range(60, 100)));
    await waitFor(() => expect(view.atEnd()).toBe(true));
    jumpTo(10);
    await waitFor(() => expect(view.row("본문 10")).toHaveAttribute("data-highlighted", "true"));
    await waitFor(() => expect(view.at("본문 10")).toBe(centered()));
    return view;
  };

  it("갈아 끼운 목록의 행이 추정과 다른 높이로 재어져도 그 글이 가운데 선다 — 앞 목록의 자리로 되끌리지 않는다", async () => {
    const { at } = await arrived();
    await frames();
    expect(at("본문 10")).toBe(centered());
  });

  it.each([
    [10, () => centered()],
    // 행 앞에 날짜 구분선 하나 — 맨 위에서 더 올릴 데가 없다
    [1, () => height],
  ])("터치 기기(iOS)에서도 — 미뤄 둔 보정이 맞춘 자리에 또 더해지지 않는다(%i번)", async (seq, place) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
    _resetIOSDetectionForTests();
    try {
      const { at, atEnd, container, scroller } = open(timelineOf(range(60, 100)));
      await waitFor(() => expect(atEnd()).toBe(true));
      // 보정은 스크롤 중(마지막 이벤트 150ms 안)에만 미뤄진다. 옮긴 자리의 이벤트보다 행을 잰 값이 먼저 오면 옛 자리로 셈한다
      const late = (e: Event) => e.stopPropagation();
      routes.set(url(`limit=50&around=${seq}`), () => {
        scroller.dispatchEvent(new Event("scroll"));
        container.addEventListener("scroll", late, { capture: true });
        return json(200, { messages: range(1, 50), hasMore: false, hasMoreAfter: true });
      });
      jumpTo(seq);
      // 새 목록이 그려지자마자 — 자리를 모르면 이벤트가 올 때까지 옛 자리(끝 쪽)의 행이 그려진다
      await waitFor(() => expect(at(`본문 ${seq}`) ?? at("본문 45")).toBeDefined(), { interval: 5 });
      height = 140;
      act(() => remeasureRows());
      await frames(50);
      container.removeEventListener("scroll", late, { capture: true });
      act(() => void scroller.dispatchEvent(new Event("scroll")));
      // virtual-core 는 마지막 scroll 150ms 뒤에 미룬 보정을 쓴다
      await frames(400);
      expect(at(`본문 ${seq}`)).toBe(place());
    } finally {
      vi.restoreAllMocks();
      _resetIOSDetectionForTests();
    }
  });

  it("도착한 뒤 위아래 글이 늦게 커져도 그 글이 가운데 남는다", async () => {
    const { at } = await arrived();
    height = 180;
    act(() => remeasureRows());
    await waitFor(() => expect(at("본문 10")).toBe(centered()));
    await frames();
    expect(at("본문 10")).toBe(centered());
  });

  it("손을 대면 놓는다 — 옮긴 자리에서 글이 커져도 간 글로 끌고 가지 않는다", async () => {
    const { at, scroller } = await arrived();
    await act(async () => {
      scroller.dispatchEvent(new Event("wheel"));
      scroller.scrollTop += 1_500;
      await new Promise((r) => setTimeout(r, 50));
    });
    const moved = scroller.scrollTop;
    height = 110;
    act(() => remeasureRows());
    await frames();
    expect(scroller.scrollTop).toBeGreaterThanOrEqual(moved);
    expect(at("본문 10")).not.toBe(centered());
  });

  it("놓은 직후 손을 대 1px 움직이기 시작해도 놓았던 자리로 되돌려 쓰지 않는다 — 부드러운 스크롤이 끊긴다", async () => {
    onTestFinished(() => setViewportHeight(RECT.height));
    const { scroller } = await arrived();
    await frames();
    let moved = 0;
    scroller.addEventListener(
      "scroll",
      () => {
        scroller.dispatchEvent(new Event("keydown"));
        scroller.scrollTop += 1;
        moved = scroller.scrollTop;
      },
      { once: true },
    );
    act(() => setViewportHeight(RECT.height - 40));
    await frames();
    expect(moved).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBe(moved);
  });

  it("놓은 뒤 스크롤하며 새로 그려진 행도 그리자마자 잰다 — 늦은 보정이 스크롤을 끊지 않는다", async () => {
    onTestFinished(() => setViewportHeight(RECT.height));
    const { scroller } = await arrived();
    await frames();
    scroller.addEventListener(
      "scroll",
      () => {
        scroller.dispatchEvent(new Event("keydown"));
        scroller.scrollTop += 1_500;
      },
      { once: true },
    );
    act(() => setViewportHeight(RECT.height - 40));
    await frames();
    // ResizeObserver 는 알리지 않았다(시험이 부를 때만) — 재어졌다면 그릴 때 잰 것이다
    const starts = [...scroller.querySelectorAll<HTMLElement>("[data-index]")].map((row) =>
      Number(/translateY\(([\d.]+)px\)/.exec(row.style.transform)?.[1]),
    );
    expect(starts.length).toBeGreaterThan(5);
    expect(starts.slice(1).map((s, i) => s - starts[i]!)).toEqual(starts.slice(1).map(() => height));
  });

  it("1px 만 어긋나도 다시 맞춘다 — 끝 글이 1px 잘린 채 남지 않는다", async () => {
    onTestFinished(() => setViewportHeight(RECT.height));
    const { at } = await arrived();
    await frames();
    // 화면이 2px 줄면 가운데는 1px 올라간다
    act(() => setViewportHeight(RECT.height - 2));
    await frames();
    expect(at("본문 10")).toBe(centered() - 1);
  });

  it("글이 다른 길로 먼저 와 이미 갔으면 뒤늦은 around 응답이 목록을 갈아 끼우지 않는다", async () => {
    const info = vi.spyOn(toast, "info");
    onTestFinished(() => info.mockRestore());
    let answer = () => {};
    routes.set(
      url("limit=50&around=10"),
      () =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(json(200, { messages: range(1, 50), hasMore: false, hasMoreAfter: true }));
        }),
    );
    const { qc, row, scroller, atEnd } = open(timelineOf(range(60, 100)));
    await waitFor(() => expect(atEnd()).toBe(true));
    jumpTo(10);
    // 위로 이어 받기가 먼저 끝났다
    act(() => qc.setQueryData<Timeline>(qk.timeline(CH, CH), (t) => ({ ...t!, items: range(1, 100) })));
    await waitFor(() => expect(row("본문 10")).toHaveAttribute("data-highlighted", "true"));
    await frames();
    await act(async () => {
      scroller.dispatchEvent(new Event("wheel"));
      scroller.scrollTop += 1_500;
      await Promise.resolve();
    });
    const moved = scroller.scrollTop;
    await act(async () => answer());
    await frames();
    expect(getTimeline(qc, CH, CH)?.items).toHaveLength(100);
    expect(scroller.scrollTop).toBeGreaterThanOrEqual(moved);
    expect(info).not.toHaveBeenCalled();
  });

  it("받는 사이 다른 글을 골랐으면 앞 글의 응답은 버리고 못 찾았다고도 하지 않는다", async () => {
    const info = vi.spyOn(toast, "info");
    onTestFinished(() => info.mockRestore());
    let answer = () => {};
    routes.set(
      url("limit=50&around=10"),
      () =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(json(200, { messages: range(1, 50), hasMore: false, hasMoreAfter: true }));
        }),
    );
    const { qc, row } = open(timelineOf(range(60, 100)));
    jumpTo(10);
    await waitFor(() => expect(fetched()).toContain(url("limit=50&around=10")));
    jumpTo(70);
    await waitFor(() => expect(row("본문 70")).toHaveAttribute("data-highlighted", "true"));
    await act(async () => answer());
    await frames();
    expect(getTimeline(qc, CH, CH)?.items[0]?.seq).toBe(60);
    expect(info).not.toHaveBeenCalled();
  });

  it.each(["wheel", "touchstart", "keydown", "pointerdown"])(
    "%s — 아직 옮기기 전이라도 손을 댄 순간 놓는다",
    async (type) => {
      const { at, scroller } = await arrived();
      const was = at("본문 10");
      act(() => void scroller.dispatchEvent(new Event(type)));
      height = 180;
      act(() => remeasureRows());
      await frames();
      // 화면 안 윗글이 커진 만큼 밀린다. 붙들고 있었다면 커진 글을 다시 가운데(더 위) 둔다
      expect(at("본문 10")).toBeGreaterThan(was!);
    },
  );

  it.each([
    ["이미 잰 행 안", 700],
    ["아직 재지 않은 행까지", 2_000],
  ])("손을 댔다는 이벤트 없이 자리만 옮겨도(스크롤 막대 끌기) 놓는다 — %s", async (_, by) => {
    const { scroller } = await arrived();
    const before = scroller.scrollTop;
    act(() => {
      scroller.scrollTop = before + by;
    });
    await frames();
    expect(scroller.scrollTop).toBeGreaterThanOrEqual(before + by);
  });

  it("끝 가까운 글로 가 끝에 서 있으면 새 글을 따라간다", async () => {
    const { qc, row, atEnd } = open(timelineOf(range(1, 100)));
    await waitFor(() => expect(atEnd()).toBe(true));
    jumpTo(99);
    await waitFor(() => expect(row("본문 99")).toHaveAttribute("data-highlighted", "true"));
    await frames();
    expect(atEnd()).toBe(true);
    for (const n of [101, 102, 103])
      act(() => qc.setQueryData<Timeline>(qk.timeline(CH, CH), (t) => upsert(t!, range(n, n)[0]!)));
    await waitFor(() => expect(row("본문 103")).not.toBeNull());
    await frames();
    expect(atEnd()).toBe(true);
  });

  it("끝 가까운 글로 간 뒤 아래 글이 늦게 커지면 끝을 따라가지 않고 그 글을 남긴다", async () => {
    const { row, at, atEnd, scroller } = open(timelineOf(range(1, 100)));
    await waitFor(() => expect(atEnd()).toBe(true));
    jumpTo(98);
    await waitFor(() => expect(row("본문 98")).toHaveAttribute("data-highlighted", "true"));
    await frames();
    height = 500;
    const moves = recordMoves(scroller);
    act(() => remeasureRows());
    // frames 로 기다리지 않는다 — act 안에서는 커진 높이의 그리기가 act 가 끝날 때까지 밀릴 수 있다
    await waitFor(() => expect(at("본문 98")).toBe(centered()));
    await frames();
    expect(at("본문 98")).toBe(centered());
    expect(atEnd()).toBe(false);
    // 끝으로 갔다가 돌아온 것도 아니다 — 선 자리보다 아래로 내려간 적이 없다
    expect(Math.max(...moves)).toBe(scroller.scrollTop);
  });

  it("「최신 메시지로 이동」를 누르면 받는 동안 이미 놓았다 — 받은 뒤 행이 커져도 끝에 선다", async () => {
    let answer = () => {};
    routes.set(
      url("limit=50"),
      () =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(json(200, { messages: range(51, 100), hasMore: true }));
        }),
    );
    const { at, atEnd, row } = await arrived();
    const was = at("본문 10");
    await userEvent.click(screen.getByRole("button", { name: /최신 메시지로/ }));
    await waitFor(() => expect(fetched()).toContain(url("limit=50")));
    height = 180;
    act(() => remeasureRows());
    await frames();
    expect(at("본문 10")).toBeGreaterThan(was!);
    await act(async () => answer());
    await waitFor(() => expect(row("본문 100")).not.toBeNull());
    height = 240;
    act(() => remeasureRows());
    await frames();
    expect(atEnd()).toBe(true);
  });

  it("「최신 메시지로 이동」가 받지 못해도 놓은 채다", async () => {
    const error = vi.spyOn(toast, "error");
    onTestFinished(() => error.mockRestore());
    routes.set(url("limit=50"), () => json(500, { code: "INTERNAL", message: "서버 오류" }));
    const { at } = await arrived();
    const was = at("본문 10");
    await userEvent.click(screen.getByRole("button", { name: /최신 메시지로/ }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("서버 오류"));
    height = 180;
    act(() => remeasureRows());
    await frames();
    expect(at("본문 10")).toBeGreaterThan(was!);
  });

  it("높이 0 으로 열린 목록(막 열리는 스레드 시트)에서도 앞쪽 글로 간다 — 끝으로 치지 않는다", async () => {
    // 높이가 생기기 전에는 크기·자리가 0 으로 읽히고 옮겨지지 않는다
    let flat = true;
    const proto = HTMLElement.prototype;
    for (const key of ["scrollTop", "scrollHeight", "clientHeight"] as const) {
      const real = Object.getOwnPropertyDescriptor(proto, key)!;
      Object.defineProperty(proto, key, {
        configurable: true,
        get(this: HTMLElement) {
          return flat ? 0 : real.get!.call(this);
        },
        set(this: HTMLElement, value: number) {
          if (!flat) real.set?.call(this, value);
        },
      });
    }
    const scrollTo = proto.scrollTo as (this: HTMLElement, to?: ScrollToOptions) => void;
    proto.scrollTo = function (this: HTMLElement, to?: ScrollToOptions) {
      if (!flat) scrollTo.call(this, to);
    } as typeof proto.scrollTo;
    requestJump({ conversationId: CH, messageId: msg(5).id, seq: 5 });
    const { at, row } = open(timelineOf(range(1, 100)));
    await waitFor(() => expect(row("본문 5")).toHaveAttribute("data-highlighted", "true"));
    flat = false;
    act(() => setViewportHeight(RECT.height));
    await waitFor(() => expect(at("본문 5")).toBe(centered()));
    await frames();
    expect(at("본문 5")).toBe(centered());
  });
});

describe("떨어진 창(hasNewer)", () => {
  const detached = () => timelineOf(range(1, 20), { hasNewer: true, lastSeq: 100 });

  it("「최신 메시지로 이동」 — 최신 페이지로 새로 시작하고 단추가 사라진다", async () => {
    routes.set(url("limit=50"), () => json(200, { messages: range(51, 100), hasMore: true }));
    const { qc } = setup(detached());
    await userEvent.click(screen.getByRole("button", { name: /최신 메시지로/ }));
    await waitFor(() => expect(getTimeline(qc, CH, CH)?.items.at(-1)?.seq).toBe(100));
    expect(getTimeline(qc, CH, CH)?.hasNewer).toBeFalsy();
    expect(screen.queryByRole("button", { name: /최신 메시지로/ })).toBeNull();
    expect(await screen.findByText("본문 100")).toBeInTheDocument();
  });

  it("보내면(보내는 중 항목이 붙으면) 최신으로 — 떨어진 창 뒤에 내 메시지만 붙지 않게", async () => {
    routes.set(url("limit=50"), () => json(200, { messages: range(51, 100), hasMore: true }));
    const { qc } = setup(detached());
    act(() =>
      qc.setQueryData<Timeline>(qk.timeline(CH, CH), (t) =>
        addPending(t!, {
          clientMsgId: "c1",
          channelId: CH,
          bodyMd: "새 말",
          createdAt: new Date().toISOString(),
          state: "sending",
        }),
      ),
    );
    await waitFor(() => expect(fetched()).toContain(url("limit=50")));
    await waitFor(() => expect(getTimeline(qc, CH, CH)?.hasNewer).toBeFalsy());
    expect(getTimeline(qc, CH, CH)?.pending).toHaveLength(1);
  });

  it("아래 끝 근처에 닿으면 가장 새 항목 뒤를 이어 받는다", async () => {
    routes.set(url("limit=50&afterSeq=20"), () => json(200, { messages: range(21, 30), hasMore: true }));
    const { qc, container } = setup(detached());
    const scroller = container.querySelector<HTMLElement>("[data-scroller]")!;
    await act(async () => {
      scroller.dispatchEvent(new Event("wheel"));
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(getTimeline(qc, CH, CH)?.items.at(-1)?.seq).toBe(30));
    expect(getTimeline(qc, CH, CH)?.hasNewer).toBe(true);
    // 붙은 행을 따라 끝으로 가지 않는다 — 따라가면 또 아래 끝이라 다음 쪽이 연달아 불린다
    await new Promise((r) => setTimeout(r, 100));
    expect(fetched()).not.toContain(url("limit=50&afterSeq=30"));
  });
});

describe("결과로 가기 — 답 묶음 안", () => {
  const FIN = uid(12);
  const [RA, RB] = [uid(301), uid(302)];
  afterEach(() => useBundleExpansion.getState().reset());

  it("묶음 안 메시지로 가면 그 줄이 펼쳐지고 강조된다", async () => {
    const root = msg(1, { authorType: "user", authorId: USER, bodyMd: "@dev 봐줘" });
    const answer = (seq: number, agentId: string, runId: string, bodyMd: string) =>
      msg(seq, {
        authorType: "agent",
        authorId: agentId,
        runId,
        bodyMd,
        runRoot: { runId, agentId, rootMessageId: root.id },
      });
    const target = answer(3, FIN, RB, "fin 의 답");
    // 묶음은 맨 위 — 처음에는 끝에 붙어 그려지지 않는다
    setup(
      timelineOf([root, answer(2, AGENT, RA, "dev 의 답"), target, ...range(4, 100)], { hasOlder: false }),
      {
        agents: [DEV, { ...DEV, id: FIN, handle: "fin", name: "Fin", providerAgentId: "fin" }],
      },
    );
    await waitFor(() => expect(screen.queryByRole("group", { name: /답$/ })).toBeNull());
    act(() => requestJump({ conversationId: CH, messageId: target.id, seq: 3 }));
    const lane = await screen.findByRole("button", { name: /^@fin / });
    await waitFor(() => expect(lane).toHaveAttribute("aria-expanded", "true"));
    const lit = (await screen.findByText("fin 의 답", { selector: "p" })).closest("[data-message-id]");
    expect(lit).toHaveAttribute("data-highlighted", "true");
    // 다른 줄은 그대로 접힘
    expect(screen.getByRole("button", { name: /^@dev / })).toHaveAttribute("aria-expanded", "false");
    expect(fetched().filter((u) => u.includes("/messages"))).toEqual([]);
  });

  it("묶음이 화면보다 길면 묶음이 아니라 그 안의 글을 화면에 둔다", async () => {
    const root = msg(40, { authorType: "user", authorId: USER, bodyMd: "@dev @fin 봐줘" });
    const answer = (seq: number, agentId: string, runId: string, bodyMd: string) =>
      msg(seq, {
        authorType: "agent",
        authorId: agentId,
        runId,
        bodyMd,
        runRoot: { runId, agentId, rootMessageId: root.id },
      });
    const target = answer(42, FIN, RB, "fin 의 답");
    // 묶음 행은 1,500px, 그 안의 답은 행 위에서 1,200px 아래에 선 100px
    restore();
    restore = stubScrollLayout({ ...RECT, rowHeight: 1_500 });
    const rect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.getAttribute("data-message-id") === target.id) return new DOMRect(0, 1_200, 800, 100);
      if (this.getAttribute("data-slot") === "lane-body") return new DOMRect(0, 1_100, 800, 384);
      return rect.call(this);
    });
    const { container } = setup(
      timelineOf([...range(1, 39), root, answer(41, AGENT, RA, "dev 의 답"), target, ...range(43, 100)], {
        hasOlder: false,
      }),
      { agents: [DEV, { ...DEV, id: FIN, handle: "fin", name: "Fin", providerAgentId: "fin" }] },
    );
    const scroller = container.querySelector<HTMLElement>("[data-scroller]")!;
    act(() => requestJump({ conversationId: CH, messageId: target.id, seq: 42 }));
    await waitFor(() => {
      const row = container
        .querySelector(`[data-message-id="${target.id}"]`)
        ?.closest<HTMLElement>("[data-index]");
      const start = Number(/translateY\(([\d.]+)px\)/.exec(row?.style.transform ?? "")?.[1]);
      expect(scroller.scrollTop).toBe(start + 1_200 - (RECT.height - 100) / 2);
    });
  });
});
