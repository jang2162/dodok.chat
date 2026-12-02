import type { MessageDelegation } from "@dodok/shared";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT, msg } from "../../../test/fixtures";
import { renderWithClient } from "../../../test/messages";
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
});
