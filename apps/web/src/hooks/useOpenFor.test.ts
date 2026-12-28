import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useOpenFor } from "./useOpenFor";

const render = () =>
  renderHook(({ target, available }) => useOpenFor(target, available), {
    initialProps: { target: "a", available: true },
  });

it("대상이 바뀌면 닫히고, 돌아와도 다시 열리지 않는다", () => {
  const { result, rerender } = render();
  act(() => result.current[1](true));
  expect(result.current[0]).toBe(true);
  rerender({ target: "b", available: true });
  expect(result.current[0]).toBe(false);
  rerender({ target: "a", available: true });
  expect(result.current[0]).toBe(false);
});

it("할 수 없게 되면 닫히고, 다시 할 수 있게 돼도 열리지 않는다", () => {
  const { result, rerender } = render();
  act(() => result.current[1](true));
  rerender({ target: "a", available: false });
  expect(result.current[0]).toBe(false);
  rerender({ target: "a", available: true });
  expect(result.current[0]).toBe(false);
});

it("앞 대상의 늦은 닫기는 다음 대상에서 연 것을 닫지 않는다", () => {
  const { result, rerender } = render();
  const closeA = result.current[1];
  rerender({ target: "b", available: true });
  act(() => result.current[1](true));
  act(() => closeA(false));
  expect(result.current[0]).toBe(true);
});
