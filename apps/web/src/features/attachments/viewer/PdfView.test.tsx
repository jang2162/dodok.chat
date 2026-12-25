import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PdfDoc, PdfPage } from "./pdf";
import { PdfView } from "./PdfView";

const WIDTH = 432;
const HEIGHT = 700;
type Draw = { n: number; width: number; signal: AbortSignal; done: () => void; fail: () => void };

/** 크기가 정해진 스크롤 상자 — jsdom 은 자리를 재지 않는다 */
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(WIDTH);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEIGHT);
});
afterEach(() => vi.restoreAllMocks());

/** 쪽을 그리라고 한 것을 남기는 문서. `auto` 가 아니면 시험이 끝낸다 */
function fake(pageCount: number, size: (n: number) => [number, number] = () => [400, 600], auto = true) {
  const draws: Draw[] = [];
  const doc: PdfDoc = {
    pageCount,
    close: vi.fn(),
    page: async (n): Promise<PdfPage> => {
      const [width, height] = size(n);
      return {
        width,
        height,
        draw: (_canvas, cssWidth, signal) =>
          new Promise((resolve, reject) => {
            draws.push({ n, width: cssWidth, signal, done: resolve, fail: () => reject(new Error("bad")) });
            signal.addEventListener("abort", () => reject(new DOMException("", "AbortError")));
            if (auto) resolve();
          }),
      };
    },
  };
  return { doc, draws };
}
const box = () => screen.getByTestId("box");
const slots = () => Array.from(document.querySelectorAll<HTMLElement>("[data-page]"));
const heightOf = (n: number) => Number.parseFloat(slots()[n - 1]!.style.height);
const drawn = () => screen.queryAllByRole("img").map((c) => c.getAttribute("aria-label"));
const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));
const total = () => slots().reduce((sum, s) => sum + Number.parseFloat(s.style.height), 0);
/** 쪽 n 의 가운데가 보이게 */
async function scrollToPage(n: number) {
  const before = slots()
    .slice(0, n - 1)
    .reduce((sum, s) => sum + Number.parseFloat(s.style.height) + 8, 16);
  box().scrollTop = before + heightOf(n) / 2 - HEIGHT / 2;
  fireEvent.scroll(box());
  await settle();
}
const view = (doc: PdfDoc, zoom = 1, onPageChange: (n: number) => void = () => {}) => (
  <div data-testid="box">
    <PdfView doc={doc} zoom={zoom} onPageChange={onPageChange} />
  </div>
);

test("300쪽에서 보이는 근처만 그리고, 멀어지면 그림을 놓되 자리는 남긴다", async () => {
  const { doc, draws } = fake(300);
  render(view(doc));
  await settle();
  expect(slots()).toHaveLength(300);
  expect(drawn()[0]).toBe("1페이지");
  expect(drawn().length).toBeLessThan(6);
  const firstHeight = heightOf(1);
  const canvas = screen.getByRole("img", { name: "1페이지" }) as HTMLCanvasElement;

  await scrollToPage(150);
  expect(drawn()).toContain("150페이지");
  expect(drawn()).not.toContain("1페이지");
  expect(drawn().length).toBeLessThan(6);
  expect(canvas.width).toBe(0);
  expect(heightOf(1)).toBe(firstHeight);
  expect(new Set(draws.map((d) => d.n)).size).toBeLessThan(12);
});

test("쪽마다 자기 비율의 자리를 갖고, 크기를 몰랐던 쪽을 알게 돼도 보던 자리가 튀지 않는다", async () => {
  // 짝수 쪽은 가로로 누운 쪽
  const { doc } = fake(20, (n) => (n % 2 ? [400, 600] : [600, 400]));
  render(view(doc));
  await settle();
  expect(heightOf(1) / heightOf(2)).toBeCloseTo(1.5 / (2 / 3), 1);
  // 아직 모르는 쪽은 1쪽의 비율
  expect(heightOf(20)).toBe(heightOf(1));

  const offsetOf = (n: number) =>
    slots()
      .slice(0, n - 1)
      .reduce((sum, s) => sum + Number.parseFloat(s.style.height) + 8, 16) - box().scrollTop;
  box().scrollTop =
    slots()
      .slice(0, 10)
      .reduce((sum, s) => sum + Number.parseFloat(s.style.height) + 8, 16) + 5;
  fireEvent.scroll(box());
  const before = offsetOf(11);
  await settle();
  expect(heightOf(10)).toBeLessThan(heightOf(11));
  expect(offsetOf(11)).toBeCloseTo(before, 0);
});

test("보던 쪽의 번호를 알린다 — 처음은 1쪽, 끝까지 내리면 마지막 쪽", async () => {
  const pages: number[] = [];
  const { doc } = fake(30, () => [600, 200]); // 한 화면에 여러 쪽
  render(view(doc, 1, (n) => pages.push(n)));
  await settle();
  expect(pages.at(-1) ?? 1).toBe(1);
  await scrollToPage(15);
  expect(pages.at(-1)).toBe(15);
  box().scrollTop = total() + 29 * 8 + 32 - HEIGHT;
  fireEvent.scroll(box());
  await settle();
  expect(pages.at(-1)).toBe(30);
});

test("잇달아 확대하면 앞 그리기를 끊고 마지막 폭으로만 그린다 — 보던 쪽은 그대로", async () => {
  const pages: number[] = [];
  const { doc, draws } = fake(40, undefined, false);
  const onPage = (n: number) => pages.push(n);
  const { rerender } = render(view(doc, 1, onPage));
  await settle();
  await scrollToPage(20);
  expect(pages.at(-1)).toBe(20);
  const base = draws.at(-1)!.width;
  rerender(view(doc, 1.25, onPage));
  await settle();
  rerender(view(doc, 2, onPage));
  await settle();
  const live = draws.filter((d) => !d.signal.aborted);
  expect(live.length).toBeGreaterThan(0);
  expect(new Set(live.map((d) => d.width))).toEqual(new Set([base * 2]));
  fireEvent.scroll(box());
  await settle();
  expect(pages.at(-1)).toBe(20);
  for (const d of live) d.done();
  await settle();
  expect(screen.getByRole("img", { name: "20페이지" })).toBeInTheDocument();
  expect(screen.queryByText("페이지를 표시하지 못했습니다")).toBeNull();
});

test("한 쪽을 못 그리면 그 자리에만 알리고, 다른 쪽은 그려진다", async () => {
  const { doc, draws } = fake(2, undefined, false);
  render(view(doc));
  await waitFor(() => expect(draws).toHaveLength(2));
  await act(async () => {
    draws.find((d) => d.n === 1)!.fail();
    draws.find((d) => d.n === 2)!.done();
  });
  expect(slots()[0]).toHaveTextContent("페이지를 표시하지 못했습니다");
  expect(drawn()).toEqual(["2페이지"]);
});

test("떠나면 그리던 것을 끊고 그림을 놓는다", async () => {
  const { doc, draws } = fake(3, undefined, false);
  const { unmount } = render(view(doc));
  await waitFor(() => expect(draws.length).toBeGreaterThan(0));
  unmount();
  expect(draws.every((d) => d.signal.aborted)).toBe(true);
});

test("새 쪽의 크기를 알아도 자리가 그대로면 스크롤을 건드리지 않는다 — WebKit 의 부드러운 스크롤이 끊긴다", async () => {
  const { doc } = fake(40);
  render(view(doc));
  await settle();
  const written = vi.fn();
  let top = 0;
  Object.defineProperty(box(), "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      written(value);
      top = value;
    },
  });
  for (top of [3_000, 9_000, 15_000]) {
    fireEvent.scroll(box());
    await settle();
  }
  expect(drawn().length).toBeGreaterThan(0);
  expect(written).not.toHaveBeenCalled();
});
