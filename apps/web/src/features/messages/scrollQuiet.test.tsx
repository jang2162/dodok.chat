import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScrollQuiet, ScrollQuietContext, useSettled } from "./scrollQuiet";

const Row = () => <p>{useSettled() ? "단추 있음" : "단추 없음"}</p>;
const show = (quiet: ScrollQuiet | null) =>
  render(
    <ScrollQuietContext value={quiet}>
      <Row />
    </ScrollQuietContext>,
  );

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("굴러가는 동안 생긴 줄은 멈춘 뒤에 단추가 생긴다 — 계속 굴러가면 더 기다린다", () => {
  const quiet = new ScrollQuiet();
  quiet.noteScroll();
  show(quiet);
  expect(screen.getByText("단추 없음")).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(100));
  quiet.noteScroll();
  act(() => vi.advanceTimersByTime(100));
  expect(screen.getByText("단추 없음")).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(30));
  expect(screen.getByText("단추 있음")).toBeInTheDocument();
});

it("멈춰 있을 때 생긴 줄과 목록 밖의 글은 처음부터 있고, 다시 굴러가도 사라지지 않는다", () => {
  const quiet = new ScrollQuiet();
  const { unmount } = show(quiet);
  expect(screen.getByText("단추 있음")).toBeInTheDocument();
  act(() => quiet.noteScroll());
  expect(screen.getByText("단추 있음")).toBeInTheDocument();
  unmount();
  show(null);
  expect(screen.getByText("단추 있음")).toBeInTheDocument();
});

it("단추가 늘 보이는 손가락 화면에서는 굴러가는 중에도 처음부터 있다", () => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) => ({ matches: query === "(hover: none)", media: query }) as MediaQueryList,
  );
  const quiet = new ScrollQuiet();
  quiet.noteScroll();
  show(quiet);
  expect(screen.getByText("단추 있음")).toBeInTheDocument();
});
