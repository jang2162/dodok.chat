import type { Message, MessageDelegation } from "@dodok/shared";
import { useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { ConversationClosedContext } from "@/features/conversations/closed";
import { AGENT, CH, msg } from "../../../test/fixtures";
import { authorsClient, renderWithClient } from "../../../test/messages";
import { json } from "../../../test/shellApi";
import { emptyTimeline, type Timeline } from "./timeline";
import { DelegationStatus } from "./DelegationStatus";
import { MessageItem } from "./MessageItem";

const NOW = Date.parse("2027-01-15T08:00:00.000Z");
const deadline = (ms: number) => new Date(NOW + ms).toISOString();
const MIN = 60_000;
const of = (over: Partial<MessageDelegation> = {}): MessageDelegation => ({
  status: "gathering",
  total: 7,
  finished: 3,
  deadline: deadline(42 * MIN + 30_000),
  ...over,
});
const line = () => screen.getByRole("status");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("DelegationStatus", () => {
  it("상태별 문구", () => {
    vi.useFakeTimers({ now: NOW });
    const cases: [MessageDelegation, string][] = [
      [of(), "모으는 중 3/7 · 42분 남음"],
      [of({ status: "summarizing" }), "모두 끝남 · @dev 정리 중"],
      [of({ status: "summarizing", timedOut: true }), "시간 초과 · @dev 정리 중"],
      [of({ status: "done" }), "정리 완료"],
      [of({ status: "failed" }), "정리 실패"],
      [of({ status: "stopped" }), "중지됨 — 정리하지 않음"],
      [of({ status: "no_delegator" }), "정리할 에이전트가 없어 끝남"],
      [of({ status: "wake_blocked" }), "한도에 막혀 정리하지 못함"],
    ];
    for (const [delegation, text] of cases) {
      const { unmount } = render(<DelegationStatus delegation={delegation} delegatorHandle="dev" />);
      expect(line()).toHaveTextContent(text);
      unmount();
    }
  });

  it("남은 분은 시계를 따라 다시 그리고, 1분 미만이면 「곧 마감」", () => {
    vi.useFakeTimers({ now: NOW });
    render(
      <DelegationStatus delegation={of({ deadline: deadline(2 * MIN + 10_000) })} delegatorHandle="dev" />,
    );
    expect(line()).toHaveTextContent("모으는 중 3/7 · 2분 남음");
    act(() => vi.advanceTimersByTime(MIN));
    expect(line()).toHaveTextContent("1분 남음");
    act(() => vi.advanceTimersByTime(MIN));
    expect(line()).toHaveTextContent("모으는 중 3/7 · 곧 마감");
    // 마감이 지나도(서버가 아직 닫지 않음) 음수를 보이지 않는다
    act(() => vi.advanceTimersByTime(5 * MIN));
    expect(line()).toHaveTextContent("곧 마감");
  });

  it("MessageItem 은 위임 글 본문 아래 상태 줄을 그린다 — 위임자는 글쓴이, 위임 아닌 글은 없음", () => {
    const delegated = msg(1, {
      authorType: "agent",
      authorId: AGENT,
      bodyMd: "맡김",
      delegation: of({ status: "summarizing" }),
    });
    const view = renderWithClient(<MessageItem message={delegated} head />);
    expect(screen.getByRole("status")).toHaveTextContent("모두 끝남 · @dev 정리 중");
    view.unmount();
    renderWithClient(<MessageItem message={msg(2, { authorType: "agent", authorId: AGENT })} head />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("[서브세션] 마감이 없으면 남은 시간 대신 경과 시간 — 위임 글을 쓴 때부터 「n분째」, 시계를 따라 다시 그린다", () => {
    vi.useFakeTimers({ now: NOW });
    const startedAt = new Date(NOW - 12 * MIN - 5_000).toISOString();
    const { deadline: _none, ...open } = of();
    render(<DelegationStatus delegation={open} delegatorHandle="dev" startedAt={startedAt} />);
    expect(line()).toHaveTextContent("모으는 중 3/7 · 12분째");
    act(() => vi.advanceTimersByTime(MIN));
    expect(line()).toHaveTextContent("모으는 중 3/7 · 13분째");
  });

  it("[서브세션] 사람이 「지금까지로 정리」로 깨웠으면 「모두 끝남」이 아니라 「사람이 정리함」", () => {
    vi.useFakeTimers({ now: NOW });
    const cases: [MessageDelegation, string][] = [
      [of({ status: "summarizing", gatheredByPerson: true }), "사람이 정리함 · @dev 정리 중"],
      [of({ status: "done", gatheredByPerson: true }), "사람이 정리함 · 정리 완료"],
    ];
    for (const [delegation, text] of cases) {
      const { unmount } = render(<DelegationStatus delegation={delegation} delegatorHandle="dev" />);
      expect(line()).toHaveTextContent(text);
      expect(line()).not.toHaveTextContent("모두 끝남");
      unmount();
    }
  });

  it("[서브세션] 「지금까지로 정리」 — 누르면 POST gather-now 한 번, 응답 요약으로 글이 바뀌어 단추가 사라진다", async () => {
    const delegated = msg(1, {
      authorType: "agent",
      authorId: AGENT,
      bodyMd: "맡김",
      delegation: { status: "gathering", total: 7, finished: 6 },
    });
    const calls: { method: string; url: string }[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        calls.push({ method: init?.method ?? "GET", url: String(input) });
        await gate;
        return json(200, {
          delegation: { status: "summarizing", total: 7, finished: 6, gatheredByPerson: true },
        });
      }),
    );
    const qc = authorsClient();
    qc.setQueryData<Timeline>(qk.timeline(CH, CH), { ...emptyTimeline(), items: [delegated] });
    // 목록처럼 타임라인 캐시에서 글을 읽어 그린다 — 응답이 캐시를 고치면 다시 그린다
    function FromCache() {
      const m: Message | undefined = useQuery<Timeline>({
        queryKey: qk.timeline(CH, CH),
        queryFn: () => emptyTimeline(),
        enabled: false,
      }).data?.items[0];
      return m ? <MessageItem message={m} head /> : null;
    }
    renderWithClient(<FromCache />, qc);
    const button = screen.getByRole("button", { name: "지금까지로 정리" });
    await userEvent.click(button);
    // 응답을 기다리는 동안 두 번째 누름은 요청을 보내지 않는다
    await userEvent.click(button);
    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: "지금까지로 정리" })).toBeNull());
    expect(screen.getByRole("status")).toHaveTextContent("사람이 정리함 · @dev 정리 중");
    expect(calls).toEqual([{ method: "POST", url: `/api/v1/delegations/${delegated.id}/gather-now` }]);
  });

  it("[서브세션] 「지금까지로 정리」는 모으는 중일 때만, 글을 쓸 수 없는 자리(닫힌 세션)에는 없다", () => {
    const view = renderWithClient(
      <MessageItem
        message={msg(1, {
          authorType: "agent",
          authorId: AGENT,
          delegation: of({ status: "summarizing" }),
        })}
        head
      />,
    );
    expect(screen.queryByRole("button", { name: "지금까지로 정리" })).toBeNull();
    view.unmount();
    // 닫힌 세션(서버가 409) — 모으는 중이어도 없다
    const closed = renderWithClient(
      <ConversationClosedContext.Provider value={true}>
        <MessageItem
          message={msg(1, { authorType: "agent", authorId: AGENT, delegation: of({ deadline: undefined }) })}
          head
        />
      </ConversationClosedContext.Provider>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("모으는 중 3/7");
    expect(screen.queryByRole("button", { name: "지금까지로 정리" })).toBeNull();
    closed.unmount();
    render(<DelegationStatus delegation={of()} delegatorHandle="dev" />);
    // 단독 상태 줄(쓸 수 있는가를 모르는 자리)은 단추를 그리지 않는다
    expect(screen.queryByRole("button", { name: "지금까지로 정리" })).toBeNull();
  });
});
