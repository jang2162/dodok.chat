import { QueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRunReplay, forgetRunText } from "@/realtime/runReplay";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { RUN, RUN2, runEvent, textDelta, uid } from "../../../test/fixtures";
import { useLiveRunEvents } from "./useLiveRunEvents";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

const toolStart = (seq: number, runId = RUN) =>
  runEvent({ type: "TOOL_CALL_START", runId, seq, toolCallId: `t${seq}`, toolCallName: "Read" });

let fake: FakeSocket;
beforeEach(() => {
  fake = createFakeSocket();
  wire.socket = fake.wire;
});
afterEach(() => {
  wire.socket = undefined;
});

const emit = (event: unknown) => act(() => fake.serverEmit("run.event", { event }));

it("고른 런의 이벤트만 seq 순으로 모은다", () => {
  const { result } = renderHook(() => useLiveRunEvents(RUN));
  emit(toolStart(2));
  emit(toolStart(1));
  emit(toolStart(3, RUN2));
  expect(result.current.map((e) => e.seq)).toEqual([1, 2]);
});

it("행이 되지 않는 이벤트(텍스트 델타)는 모으지 않는다 — 델타마다 다시 정렬하지 않게", () => {
  const { result } = renderHook(() => useLiveRunEvents(RUN));
  emit(textDelta(1, "가"));
  emit(textDelta(2, "나"));
  expect(result.current).toEqual([]);
  emit(toolStart(3));
  expect(result.current).toHaveLength(1);
});

it("런을 바꾸면 앞 런의 이벤트를 버린다", () => {
  const { result, rerender } = renderHook(({ runId }: { runId: string }) => useLiveRunEvents(runId), {
    initialProps: { runId: RUN },
  });
  emit(toolStart(1));
  expect(result.current).toHaveLength(1);
  rerender({ runId: RUN2 });
  expect(result.current).toEqual([]);
});

it("떼어 내면 리스너를 거둔다", () => {
  const { unmount } = renderHook(() => useLiveRunEvents(RUN));
  expect(fake.listenerCount()).toBeGreaterThan(0);
  unmount();
  expect(fake.listenerCount()).toBe(0);
});

it("소켓이 없으면(연결 전) 빈 채로 돈다", () => {
  wire.socket = undefined;
  const { result } = renderHook(() => useLiveRunEvents(RUN));
  expect(result.current).toEqual([]);
});

it("추론 이벤트도 모은다 — 활동 탭 타임라인에 추론 줄이 선다", () => {
  const { result } = renderHook(() => useLiveRunEvents(RUN));
  emit(runEvent({ type: "REASONING_MESSAGE_START", seq: 1, messageId: "r" }));
  emit(runEvent({ type: "REASONING_MESSAGE_CONTENT", seq: 2, messageId: "r", delta: "생각" }));
  emit(runEvent({ type: "CUSTOM", seq: 3, name: "뭔가" }));
  expect(result.current.map((e) => e.type)).toEqual(["REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT"]);
});

it("그 런의 답이 지워지면 모아 둔 서브에이전트 글·생각을 걷는다 — 다른 런의 답이면 그대로, 떼어 내면 듣지 않는다", () => {
  const { result, unmount } = renderHook(() => useLiveRunEvents(RUN));
  const sub = { subagentRunId: uid(401) };
  emit(runEvent({ type: "TEXT_MESSAGE_CONTENT", seq: 1, ...sub, messageId: "m", delta: "비밀" }));
  emit(runEvent({ type: "SUBAGENT_ERROR", seq: 2, ...sub, message: "비밀 끝" }));
  const queryClient = new QueryClient();
  const removed = (runId: string) =>
    act(() => forgetRunText(queryClient, createRunReplay(fake.wire), runId, true));
  removed(RUN2);
  expect(result.current).toHaveLength(2);
  removed(RUN);
  expect(result.current).toMatchObject([{ seq: 2, message: "" }]);
  // 걷은 뒤의 활동은 이어서 모은다
  emit(toolStart(3));
  expect(result.current.map((e) => e.seq)).toEqual([2, 3]);
  unmount();
  expect(() => removed(RUN)).not.toThrow();
});
