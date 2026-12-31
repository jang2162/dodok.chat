import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL, APPROVAL2, approval, iso, uid } from "../../../test/fixtures";
import { authorsClient, DEV, renderWithClient } from "../../../test/messages";
import { ApprovalBar } from "./ApprovalBar";

const NOW = Date.parse("2027-01-15T08:00:00.000Z");
const FIN = uid(12);
const soon = approval({ expiresAt: iso(NOW + 252_000) });
const later = approval({ id: APPROVAL2, agentId: FIN, expiresAt: iso(NOW + 600_000) });

beforeEach(() => void vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true }));
afterEach(() => void vi.useRealTimers());

const draw = (
  approvals: Parameters<typeof ApprovalBar>[0]["approvals"],
  onGo = vi.fn(),
  inThread?: Parameters<typeof ApprovalBar>[0]["inThread"],
) => ({
  onGo,
  ...renderWithClient(
    <ApprovalBar approvals={approvals} onGo={onGo} inThread={inThread} />,
    authorsClient([DEV, { ...DEV, id: FIN, handle: "fin", name: "Fin", providerAgentId: "fin" }]),
  ),
});

describe("ApprovalBar", () => {
  it("하나면 누가 기다리는지·남은 시간·「보기」 — 남은 시간은 라이브 영역 밖", async () => {
    const { onGo } = draw([soon]);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/^@dev 승인 대기$/);
    const left = screen.getByText("4분 12초 남음");
    expect(status).not.toContainElement(left);
    await userEvent.click(screen.getByRole("button", { name: "보기" }));
    expect(onGo).toHaveBeenCalledWith(APPROVAL);
  });

  it("둘이면 먼저 만료되는 것과 「외 1」", async () => {
    const { onGo } = draw([later, soon]);
    expect(screen.getByRole("status")).toHaveTextContent(/^@dev 승인 대기 외 1$/);
    expect(screen.getByText("4분 12초 남음")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "보기" }));
    expect(onGo).toHaveBeenCalledWith(APPROVAL);
  });

  it("시계로 만료된 승인은 빼고 센다 — 다 만료되면 사라진다", () => {
    const { container } = draw([soon, later]);
    act(() => void vi.advanceTimersByTime(253_000));
    expect(screen.getByRole("status")).toHaveTextContent(/^@fin 승인 대기$/);
    act(() => void vi.advanceTimersByTime(400_000));
    expect(container).toBeEmptyDOMElement();
  });

  it("먼저 만료되는 것이 스레드의 카드면 「스레드에서」 로 시작한다 — 여럿이어도 줄은 하나다", () => {
    const { container } = draw([later, soon], vi.fn(), (a) => a.id === soon.id);
    expect(screen.getByRole("status")).toHaveTextContent(/^스레드에서 @dev 승인 대기 외 1$/);
    expect(container.querySelectorAll('[data-slot="approval-bar"]')).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(253_000));
    expect(screen.getByRole("status")).toHaveTextContent(/^@fin 승인 대기$/);
  });

  it("빈 배열이면 아무것도 없다", () => {
    expect(draw([]).container).toBeEmptyDOMElement();
  });
});
