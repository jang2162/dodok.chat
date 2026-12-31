import { CATALOG_ID, MessageSurface, SURFACE_POLICY_KEY } from "@dodok/shared";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWireStatus } from "@/realtime/wire";
import { AGENT, msg } from "../../../test/fixtures";
import { renderWithClient } from "../../../test/messages";
import { Surface } from "./Surface";

const el = (chart: object, rows?: unknown[]) => {
  const surface = MessageSurface.parse({
    message: {
      version: "1.0",
      createSurface: {
        surfaceId: "srf_1",
        catalogId: CATALOG_ID,
        metadata: { extensions: { [SURFACE_POLICY_KEY]: { ttlMs: 60_000, reusable: false } } },
        dataModel: { rows: rows ?? [] },
        components: [
          {
            id: "root",
            component: "Chart",
            label: "비용($)",
            type: "bar",
            columns: ["날짜", "가", "나"],
            rows: { "@path": "/rows" },
            ...chart,
          },
        ],
      },
    },
    revision: 1,
    componentsRevision: 1,
    expiresAt: "2999-01-01T00:00:00.000Z",
    consumed: [],
  });
  return <Surface message={msg(1, { authorType: "agent", authorId: AGENT, surface })} surface={surface} />;
};
const DAYS = [
  ["2026-12-29", 4, 1.5],
  ["2026-12-30", 5, ""],
  ["2026-12-31", 6.25, 2],
];
const figure = () => screen.getByRole("figure");

beforeEach(() => {
  useWireStatus.getState().setStatus("connected");
  // jsdom 은 폭을 재지 않는다 — 폭이 0 이면 그리지 않는다
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
});
afterEach(() => vi.restoreAllMocks());

describe("세운 막대", () => {
  it("고르기 전에는 합계, 화살표 키로 고르면 그 날의 값이다. Esc 로 푼다", async () => {
    renderWithClient(el({ target: { label: "예산", value: 5 } }, DAYS));
    expect(figure()).toHaveTextContent("합계18.75예산5가15.25나3.50");
    const slider = screen.getByRole("slider", { name: "비용($) 값 보기" });
    await userEvent.tab();
    expect(slider).toHaveFocus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(figure()).toHaveTextContent("12월 31일8.25예산5가6.25나2.00");
    await userEvent.keyboard("{ArrowLeft}");
    expect(slider).toHaveAttribute("aria-valuetext", "12월 30일, 가 5, 나 -");
    expect(figure()).toHaveTextContent("12월 30일5.00예산5가5.00나-");
    await userEvent.keyboard("{Escape}");
    expect(figure()).toHaveTextContent("합계18.75");
  });

  it("손가락으로 같은 자리를 다시 누르면 풀고, 마우스는 벗어나면 푼다", () => {
    renderWithClient(el({}, DAYS));
    const slider = screen.getByRole("slider");
    const touch = { pointerType: "touch", clientX: 60 };
    fireEvent.pointerDown(slider, touch);
    expect(figure()).toHaveTextContent("12월 29일");
    fireEvent.pointerUp(slider, touch);
    fireEvent.pointerLeave(slider, touch);
    expect(figure()).toHaveTextContent("12월 29일");
    fireEvent.pointerDown(slider, touch);
    fireEvent.pointerMove(slider, touch);
    expect(figure()).toHaveTextContent("합계");
    fireEvent.pointerMove(slider, { pointerType: "mouse", clientX: 390 });
    expect(figure()).toHaveTextContent("12월 31일");
    fireEvent.pointerLeave(slider, { pointerType: "mouse" });
    expect(figure()).toHaveTextContent("합계");
  });

  it("줄이 늘어도 고른 자리가 남고, 줄면 고른 것을 푼다", async () => {
    const { rerender } = renderWithClient(el({}, DAYS));
    await userEvent.tab();
    await userEvent.keyboard("{End}");
    rerender(el({}, [...DAYS, ["2027-01-01", 9, 9]]));
    expect(figure()).toHaveTextContent("2026년 12월 31일8.25");
    rerender(el({}, DAYS.slice(0, 1)));
    expect(figure()).toHaveTextContent("합계5.5");
  });
});

it("선은 마지막 값을 보이고, 값이 없는 자리에서 끊는다. 계열마다 점의 모양이 다르다", () => {
  const { container } = renderWithClient(
    el(
      { type: "line" },
      [...DAYS, ["2027-01-01", 7, 3]].map((r, i) => (i === 1 ? [r[0], r[1], ""] : r)),
    ),
  );
  expect(figure()).toHaveTextContent("마지막(2027년 1월 1일)가7.00나3.00");
  const lines = [...container.querySelectorAll('path[stroke-width="2"][fill="none"]')];
  expect(lines.map((p) => (p.getAttribute("d")?.match(/M/g) ?? []).length)).toEqual([1, 2]);
  expect(container.querySelectorAll("svg circle").length).toBeGreaterThan(0);
  expect(container.querySelectorAll('svg rect[fill="var(--chart-2)"]').length).toBeGreaterThan(0);
});

it("이름은 막대를 눕혀 값을 모두 적는다", () => {
  renderWithClient(
    el({ columns: ["에이전트", "입력", "출력"] }, [
      ["고객 문의를 요약해 매일 아침 알려 주는 봇", 31_204_412, 2_210_331],
      ["문서봇", -5, ""],
      ["새 봇", "", ""],
    ]),
  );
  expect(screen.queryByRole("slider")).toBeNull();
  const list = screen.getAllByRole("list").at(-1)!;
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual([
    "고객 문의를 요약해 매일 아침 알려 주는 봇33,414,743입력 31,204,412, 출력 2,210,331",
    "문서봇-5입력 -5, 출력 -",
    "새 봇-입력 -, 출력 -",
  ]);
});

it("비율은 큰 것 넷과 기타로 묶고, 모두 0 이어도 그린다", () => {
  const share = { type: "share", columns: ["종류", "크기"] };
  const parts = () => screen.getAllByRole("listitem").map((li) => li.textContent);
  const { rerender } = renderWithClient(
    el(share, [
      ["로그", 1.9],
      ["첨부", 21.4],
      ["DB", 9.8],
      ["백업", 5.2],
      ["색인", 0.7],
      ["아바타", 0.1],
    ]),
  );
  expect(parts()).toEqual(["첨부21.454.7%", "DB9.825.1%", "백업5.213.3%", "로그1.94.9%", "기타 2개0.82.0%"]);
  rerender(
    el(share, [
      ["가", 0],
      ["나", ""],
    ]),
  );
  expect(parts()).toEqual(["가00.0%", "나00.0%"]);
});

it("「표로 보기」 는 같은 자료의 표이고 돌아올 수 있다. 비었으면 안내만 있다", async () => {
  const { rerender } = renderWithClient(el({}, []));
  expect(figure()).toHaveTextContent("비용($)아직 내용이 없습니다");
  expect(screen.queryByRole("button")).toBeNull();
  rerender(el({}, DAYS));
  await userEvent.click(screen.getByRole("button", { name: "표로 보기" }));
  expect(screen.getByRole("table", { name: "비용($)" })).toHaveTextContent("2026-12-306.25".slice(0, 10));
  expect(screen.getAllByRole("row")).toHaveLength(4);
  await userEvent.click(screen.getByRole("button", { name: "차트로 보기" }));
  expect(screen.getByRole("slider")).toBeInTheDocument();
});
