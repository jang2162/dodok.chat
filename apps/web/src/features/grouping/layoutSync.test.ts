import { onlineManager, QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { toast } from "@/ui/toast";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createQueryClient } from "@/app/queryClient";
import { resetClientState } from "@/app/session";
import { json } from "../../../test/shellApi";
import { createLayoutSync } from "./layoutSync";

// 배치 저장 상태(세션 그룹 계획 Task 2) — sync 마다 따로다: 한 배치의 저장·끌기가 다른 배치를 건드리지 않는다

type Layout = { v: string };
const syncOf = (name: string) =>
  createLayoutSync<Layout>({
    queryKey: ["layout", name],
    path: `/layouts/${name}`,
    parse: (body) => body as Layout,
    read: (qc) => qc.getQueryData<Layout>(["layout", name]),
    write: (qc, layout) => void qc.setQueryData(["layout", name], layout),
    failedText: `${name} 저장 실패`,
    toastId: `save-${name}`,
  });

type Call = { name: string; body: Layout; reply: (r: Response) => void };
let calls: Call[];
let qc: QueryClient;
let toastError: MockInstance<typeof toast.error>;

beforeEach(() => {
  calls = [];
  qc = createQueryClient(() => undefined);
  toastError = vi.spyOn(toast, "error");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(
      (input, init) =>
        new Promise((reply) => {
          const name = String(input).split("/").at(-1) ?? "";
          calls.push({ name, body: JSON.parse(String(init?.body)) as Layout, reply });
        }),
    ),
  );
});
afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const shown = (name: string) => qc.getQueryData<Layout>(["layout", name])?.v;
const seed = (name: string, v: string) => qc.setQueryData(["layout", name], { v });
const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: qc }, children);
/** 저장 하나를 시작하고 PUT 이 나갈 때까지 */
async function save(update: (change: (l: Layout) => Layout) => void, v: string): Promise<Call> {
  const n = calls.length;
  act(() => update(() => ({ v })));
  await waitFor(() => expect(calls).toHaveLength(n + 1));
  return calls[n] as Call;
}
const fail = (call: Call) => act(async () => call.reply(json(500, { code: "INTERNAL", message: "x" })));
const ok = (call: Call) => act(async () => call.reply(json(200, call.body)));

describe("createLayoutSync", () => {
  it("A 저장이 나가 있는 동안 B 를 저장 — A 의 실패는 A 만 되돌린다. B 의 배치와 미룬 값은 그대로", async () => {
    const [a, b] = [syncOf("a"), syncOf("b")];
    seed("a", "a0");
    seed("b", "b0");
    const hookA = renderHook(() => a.useUpdate(), { wrapper });
    const hookB = renderHook(() => b.useUpdate(), { wrapper });
    const putA = await save(hookA.result.current, "a1");
    const putB = await save(hookB.result.current, "b1");
    expect([putA.name, putB.name]).toEqual(["a", "b"]);
    act(() => b.receive(qc, { v: "b-다른탭" }));
    await fail(putA);
    await waitFor(() => expect(shown("a")).toBe("a0"));
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith("a 저장 실패", { id: "save-a" });
    // B 는 아직 저장 중이다 — 낙관 배치 그대로, 미룬 값은 저장이 끝나야 그린다
    expect(shown("b")).toBe("b1");
    await ok(putB);
    await waitFor(() => expect(shown("b")).toBe("b-다른탭"));
    expect(shown("a")).toBe("a0");
  });

  it("한 화면이 A 에서 B 로 바꿔 저장해도 — 나가 있던 A 의 실패가 B 를 되돌리지 않는다", async () => {
    const syncs = { a: syncOf("a"), b: syncOf("b") };
    seed("a", "a0");
    seed("b", "b0");
    const hook = renderHook(({ name }: { name: "a" | "b" }) => syncs[name].useUpdate(), {
      wrapper,
      initialProps: { name: "a" },
    });
    const putA = await save(hook.result.current, "a1");
    hook.rerender({ name: "b" });
    const putB = await save(hook.result.current, "b1");
    expect(putB).toMatchObject({ name: "b", body: { v: "b1" } });
    await fail(putA);
    await waitFor(() => expect(shown("a")).toBe("a0"));
    expect(toastError).toHaveBeenCalledWith("a 저장 실패", { id: "save-a" });
    expect(shown("b")).toBe("b1");
    await ok(putB);
    expect(shown("b")).toBe("b1");
    expect(shown("a")).toBe("a0");
  });

  it("A 를 hold 한 동안 — A 는 놓은 뒤 마지막 것을 그리고, B 의 receive 는 곧바로 그린다", () => {
    const [a, b] = [syncOf("a"), syncOf("b")];
    seed("a", "a0");
    seed("b", "b0");
    const release = a.hold(qc);
    a.receive(qc, { v: "a1" });
    a.receive(qc, { v: "a2" });
    b.receive(qc, { v: "b1" });
    expect([shown("a"), shown("b")]).toEqual(["a0", "b1"]);
    release();
    release();
    expect([shown("a"), shown("b")]).toEqual(["a2", "b1"]);
    a.receive(qc, { v: "a3" });
    expect(shown("a")).toBe("a3");
  });

  it("잇단 저장은 앞 저장이 끝난 뒤 나간다 — 앞 저장의 늦은 응답·실패가 뒤 저장의 화면을 덮지 않는다", async () => {
    const a = syncOf("a");
    seed("a", "0");
    const { result } = renderHook(() => a.useUpdate(), { wrapper });
    const first = await save(result.current, "1");
    act(() => result.current(() => ({ v: "2" })));
    await act(async () => undefined);
    expect([calls.length, shown("a")]).toEqual([1, "2"]);
    await ok(first);
    expect(shown("a")).toBe("2");
    await waitFor(() => expect(calls).toHaveLength(2));
    act(() => result.current(() => ({ v: "3" })));
    await act(async () => undefined);
    expect([calls.length, shown("a")]).toEqual([2, "3"]);
    await fail(calls[1] as Call);
    expect(shown("a")).toBe("3");
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.map((c) => c.body.v)).toEqual(["1", "2", "3"]);
    // 마지막 저장이 실패하면 서버가 아는 마지막 배치(첫 저장)로
    await fail(calls[2] as Call);
    await waitFor(() => expect(shown("a")).toBe("1"));
  });

  it("오프라인에서 셋을 저장하고 다시 붙으면 — 하나씩 차례로 나가 마지막 것이 서버에 남는다", async () => {
    const a = syncOf("a");
    seed("a", "0");
    const { result } = renderHook(() => a.useUpdate(), { wrapper });
    act(() => onlineManager.setOnline(false));
    for (const n of ["1", "2", "3"]) act(() => result.current((l) => ({ v: l.v + n })));
    await act(async () => undefined);
    expect([calls.length, shown("a")]).toEqual([0, "0123"]);
    act(() => onlineManager.setOnline(true));
    for (const [i, v] of ["01", "012", "0123"].entries()) {
      await waitFor(() => expect(calls).toHaveLength(i + 1));
      await act(async () => undefined);
      expect(calls.map((c) => c.body.v)).toHaveLength(i + 1);
      expect(calls[i]?.body.v).toBe(v);
      await ok(calls[i] as Call);
      expect(shown("a")).toBe("0123");
    }
    expect(toastError).not.toHaveBeenCalled();
  });

  it("뒤 저장의 메아리가 응답보다 늦어도 — 앞 저장의 메아리로 되돌아가지 않고 다음 저장이 앞 변경을 싣는다", async () => {
    const a = syncOf("a");
    seed("a", "0");
    const { result } = renderHook(() => a.useUpdate(), { wrapper });
    const add = (n: string) => act(() => result.current((l) => ({ v: l.v + n })));
    add("1");
    add("2");
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => a.receive(qc, { v: "01" }));
    await ok(calls[0] as Call);
    await waitFor(() => expect(calls).toHaveLength(2));
    await ok(calls[1] as Call);
    expect(shown("a")).toBe("012");
    add("3");
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]?.body.v).toBe("0123");
  });

  it("줄 선 저장이 남은 채 세션이 끝나도 — 다시 로그인하면 다른 탭의 배치를 그린다", async () => {
    const a = syncOf("a");
    seed("a", "0");
    const { result, unmount } = renderHook(() => a.useUpdate(), { wrapper });
    for (const n of ["1", "2", "3"]) act(() => result.current((l) => ({ v: l.v + n })));
    await waitFor(() => expect(calls).toHaveLength(1));
    unmount();
    act(() => resetClientState(qc));
    await ok(calls[0] as Call);
    expect(calls).toHaveLength(1);
    seed("a", "새 세션");
    act(() => a.receive(qc, { v: "다른 탭" }));
    expect(shown("a")).toBe("다른 탭");
  });

  it.each([
    ["성공", ok],
    ["실패", fail],
  ])(
    "앞 세션에서 나간 저장이 다시 로그인한 뒤 늦게 끝나도(%s) 새 세션의 배치를 덮지 않는다",
    async (_name, late) => {
      const a = syncOf("a");
      seed("a", "0");
      const before = renderHook(() => a.useUpdate(), { wrapper });
      const old = await save(before.result.current, "앞 세션의 저장");
      act(() => a.receive(qc, { v: "앞 세션의 다른 탭" }));
      before.unmount();
      act(() => resetClientState(qc));
      seed("a", "새 세션");
      const after = renderHook(() => a.useUpdate(), { wrapper });
      const put = await save(after.result.current, "새 저장");
      await late(old);
      expect(shown("a")).toBe("새 저장");
      await ok(put);
      expect(shown("a")).toBe("새 저장");
    },
  );

  it("배치를 못 받았거나 바뀐 것이 없으면 저장하지 않는다", () => {
    const a = syncOf("a");
    const { result } = renderHook(() => a.useUpdate(), { wrapper });
    act(() => result.current(() => ({ v: "빈 배치로 덮기" })));
    seed("a", "0");
    act(() => result.current((l) => l));
    expect(calls).toHaveLength(0);
    expect(shown("a")).toBe("0");
  });
});
