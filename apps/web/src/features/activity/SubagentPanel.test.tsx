import type { BackgroundTask, RunEvent } from "@dodok/shared";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRunStore } from "@/features/runs/runStore";
import { useWireStatus } from "@/realtime/wire";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { CH, RUN, runEvent, runState, uid } from "../../../test/fixtures";
import { json, ME, renderRoute, shellGet } from "../../../test/shellApi";
import { LEGACY_RUNNER_NOTE, SUBAGENT_NOT_FOUND } from "./SubagentPanel";
import { SUBAGENT_TRUNCATED_NOTE } from "./SubagentRows";
import { useBackgroundTaskStore } from "./useBackgroundTasks";
import { LINGER_MS } from "./useLinger";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

// 도구 줄이 그려질 때마다 한 번 부른다 — 어느 줄이 다시 그려졌는지 센다
const drawn = vi.hoisted(() => [] as string[]);
vi.mock("./toolView", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./toolView")>();
  return {
    ...actual,
    toolOutcome: (...args: Parameters<typeof actual.toolOutcome>) => {
      drawn.push((args[0] as { toolCallId: string }).toolCallId);
      return actual.toolOutcome(...args);
    },
  };
});

const [S1, S2] = [uid(401), uid(402)];
const started = (seq: number, over: Record<string, unknown> = {}) =>
  runEvent({ type: "SUBAGENT_STARTED", seq, subagentRunId: S1, name: "Explore", ...over });
const tool = (seq: number, name: string, over: Record<string, unknown> = {}) =>
  runEvent({
    type: "TOOL_CALL_START",
    seq,
    subagentRunId: S1,
    toolCallId: `x${seq}`,
    toolCallName: name,
    ...over,
  });
const text = (seq: number, delta: string) =>
  runEvent({ type: "TEXT_MESSAGE_CONTENT", seq, subagentRunId: S1, messageId: `m${seq}`, delta });

let fake: FakeSocket;
let restore: () => void;
let rest: { status: number; events: RunEvent[] };
beforeEach(() => {
  restore = stubEditorDom();
  fake = createFakeSocket();
  wire.socket = fake.wire;
  rest = { status: 200, events: [] };
  useWireStatus.getState().setStatus("connected");
  useRunStore.getState().reset();
  useBackgroundTaskStore.getState().reset();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return json(200, ME);
      if (url.startsWith(`/api/v1/orgs/default/runs/${RUN}/events`)) {
        if (rest.status !== 200) return json(rest.status, { code: "NOT_FOUND", message: "x" });
        // 서버처럼 — 청하지 않으면 안의 활동을 뺀다
        const all = url.includes("subagents=1");
        return json(200, {
          events: rest.events.filter((e) => all || !("subagentRunId" in e) || e.type.startsWith("SUBAGENT_")),
        });
      }
      return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: "x" });
    }),
  );
});
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 5));
  restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

const open = (id = S1) => renderRoute(`/c/${CH}/s/${CH}/sa/${RUN}/${id}`);
const panel = async () => {
  await waitFor(() => expect(document.querySelector('[data-slot="subagent-panel"]')).not.toBeNull());
  return document.querySelector('[data-slot="subagent-panel"]') as HTMLElement;
};
const emit = (event: RunEvent) => act(() => fake.serverEmit("run.event", { event }));
const active = () => act(() => useRunStore.getState().applyState(runState({ status: "tool" })));
const task = (over: Partial<BackgroundTask> = {}): BackgroundTask => ({
  taskId: "t1",
  kind: "subagent",
  description: "찾기",
  startedAt: new Date(Date.now() - 65_000).toISOString(),
  originRunId: RUN,
  subagentRunId: S1,
  ...over,
});
const putTasks = (tasks: BackgroundTask[], runnerConnected = true) =>
  act(() => useBackgroundTaskStore.getState().apply(CH, { conversationId: CH, runnerConnected, tasks }));

describe("서브에이전트 패널", () => {
  it("받아 둔 기록에 실시간을 이어 쌓는다 — 생각·도구·글·중첩 시작, 다른 서브에이전트의 것은 없다", async () => {
    rest.events = [
      started(1, { description: "첨부 보기 리뷰" }),
      started(2, { subagentRunId: S2, name: "다른 것" }),
      runEvent({
        type: "REASONING_MESSAGE_CONTENT",
        seq: 3,
        subagentRunId: S1,
        messageId: "r",
        delta: "먼저 본다",
      }),
      tool(4, "Grep", { subagentRunId: S2 }),
      tool(5, "Read"),
    ];
    active();
    open();
    const el = await panel();
    expect(within(el).getByRole("heading", { name: "Explore" })).toBeInTheDocument();
    expect(el).toHaveTextContent("첨부 보기 리뷰");
    const list = within(el).getByRole("list", { name: "서브에이전트 활동" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["먼저 본다", "Read"]);
    emit(text(6, "확인했다"));
    emit(started(7, { subagentRunId: uid(403), parentSubagentRunId: S1, name: "Plan" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    expect(list).toHaveTextContent("확인했다");
    expect(within(list).getByRole("link", { name: "서브에이전트 시작됨 · Plan" })).toHaveAttribute(
      "href",
      `/c/${CH}/s/${CH}/sa/${RUN}/${uid(403)}`,
    );
    // 쌓이는 줄을 화면 낭독기가 읽어 대지 않는다
    expect(el.querySelector("[aria-live], [role=status], [role=log]")).toBeNull();
  });

  it("채널에 들어온 뒤의 일부만 이 탭에 있어도 처음부터 보인다", async () => {
    rest.events = [started(1), tool(2, "Read"), tool(3, "Grep"), tool(4, "Bash")];
    // 입장 재생에는 안의 활동이 없고, 그 뒤 실시간으로 온 것만 런 스토어에 있다
    act(() => {
      useRunStore.getState().applyReplay(runState({ status: "tool" }), [started(1)]);
      useRunStore.getState().applyEvent(tool(4, "Bash"));
    });
    open();
    const list = await within(await panel()).findByRole("list", { name: "서브에이전트 활동" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Read", "Grep", "Bash"]);
  });

  it("끝난 실행에 run.state 없이 이어 온 활동과 끝도 나타난다", async () => {
    rest.events = [
      started(1, { background: true }),
      runEvent({ type: "RUN_FINISHED", seq: 2, messageIds: [] }),
    ];
    putTasks([task()]);
    open();
    const el = await panel();
    expect(el).toHaveAttribute("data-status", "running");
    expect(el).toHaveTextContent("활동이 없습니다");
    emit(tool(3, "Read"));
    expect(await within(el).findByText("Read")).toBeInTheDocument();
    expect(within(el).getByRole("img", { name: "실행 중" })).toBeInTheDocument();
    emit(runEvent({ type: "SUBAGENT_FINISHED", seq: 4, subagentRunId: S1 }));
    putTasks([]);
    expect(el).toHaveTextContent("서브에이전트 · 완료");
    expect(within(el).queryByRole("img", { name: "실행 중" })).toBeNull();
    expect(useRunStore.getState().runs).toEqual({});
  });

  it("작업 목록에서 먼저 빠져도 끝 이벤트를 잠깐 기다린다 — 끝내 오지 않으면 「종료 여부 알 수 없음」", async () => {
    rest.events = [started(1, { background: true })];
    putTasks([task()]);
    open();
    const el = await panel();
    putTasks([]);
    expect(el).toHaveAttribute("data-status", "running");
    expect(el).toHaveTextContent("초째");
    await waitFor(() => expect(el).toHaveTextContent("종료 여부 알 수 없음"), { timeout: LINGER_MS + 1_500 });
    emit(runEvent({ type: "SUBAGENT_FINISHED", seq: 2, subagentRunId: S1 }));
    expect(el).toHaveTextContent("서브에이전트 · 완료");
  });

  it("도는 백그라운드 서브에이전트에만 「종료」 — 러너가 끊기면 없고 「러너 연결 끊김」", async () => {
    rest.events = [started(1, { ts: new Date(Date.now() - 65_000).toISOString() })];
    putTasks([task()]);
    fake.onAck("task.stop", () => ({ ok: true, data: null }));
    open();
    const el = await panel();
    expect(el).toHaveTextContent("1분째");
    await userEvent.click(within(el).getByRole("button", { name: "서브에이전트 Explore 종료" }));
    expect(fake.sentOf("task.stop")).toEqual([{ runId: RUN, taskId: "t1" }]);
    // 누른 단추가 사라져도 초점은 패널 안에 남는다
    putTasks([task()], false);
    expect(within(el).queryByRole("button", { name: /종료/ })).toBeNull();
    expect(within(el).getByRole("heading", { name: "Explore" })).toHaveFocus();
    expect(el).toHaveTextContent("러너 연결 끊김");
  });

  it("끝난 실행에서 끝도 없고 작업 목록에도 없으면 「종료 여부 알 수 없음」 — 도는 표시도 흐르는 시간도 없다", async () => {
    rest.events = [
      started(1),
      runEvent({ type: "REASONING_MESSAGE_START", seq: 2, subagentRunId: S1, messageId: "r" }),
      tool(3, "Read"),
    ];
    open();
    const el = await panel();
    expect(el).toHaveTextContent("종료 여부 알 수 없음");
    expect(el).not.toHaveTextContent(/초째|분째/);
    expect(el).not.toHaveTextContent("생각 중…");
    expect(within(el).queryByRole("img", { name: "실행 중" })).toBeNull();
    expect(within(el).getByRole("img", { name: "결과 없음" })).toBeInTheDocument();
  });

  it("상한에 닿았으면 끝에 「이후 활동 생략됨」 — 결과가 오지 않은 도구를 도는 것으로 그리지 않는다", async () => {
    rest.events = [
      started(1),
      tool(2, "Read"),
      runEvent({ type: "CUSTOM", seq: 3, subagentRunId: S1, name: "dodok.subagent.truncated" }),
    ];
    active();
    open();
    const el = await panel();
    expect(el).toHaveAttribute("data-status", "running");
    expect(el).toHaveTextContent(SUBAGENT_TRUNCATED_NOTE);
    expect(within(el).queryByRole("img", { name: "실행 중" })).toBeNull();
  });

  it.each([
    [{ message: "터졌다", code: "failed" }, "서브에이전트 · 실패: 터졌다"],
    [{ message: "세션이 끝났다", code: "process_exited" }, "서브에이전트 · 실패: 세션이 끝났다"],
    [{ message: "", code: "failed" }, "서브에이전트 · 실패"],
    [{ message: "멈춤", code: "stopped" }, "서브에이전트 · 중지됨"],
  ])("오류 %o 는 「%s」", async (over, expected) => {
    rest.events = [started(1), runEvent({ type: "SUBAGENT_ERROR", seq: 2, subagentRunId: S1, ...over })];
    open();
    const line = (await panel()).querySelector("header p");
    expect(line?.textContent).toBe(expected);
  });

  it("옛 기록이고 활동이 없으면 러너 판을 알린다", async () => {
    rest.events = [
      runEvent({ type: "SUBAGENT_STARTED", seq: 1, subagentRunId: S1, label: "조사" }),
      runEvent({ type: "SUBAGENT_FINISHED", seq: 2, subagentRunId: S1 }),
    ];
    open();
    const el = await panel();
    expect(within(el).getByRole("heading", { name: "조사" })).toBeInTheDocument();
    expect(el).toHaveTextContent(LEGACY_RUNNER_NOTE);
  });

  it("없는 서브에이전트·볼 수 없는 실행은 「찾을 수 없습니다」", async () => {
    rest.events = [started(1)];
    open(S2);
    expect(await screen.findByText(SUBAGENT_NOT_FOUND)).toBeInTheDocument();
    cleanup();
    rest.status = 404;
    open();
    expect(await screen.findByText(SUBAGENT_NOT_FOUND)).toBeInTheDocument();
  });

  it.each([429, 503])("%i 는 「찾을 수 없습니다」가 아니라 다시 시도할 수 있는 실패다", async (status) => {
    rest.status = status;
    open();
    // 5xx 는 두 번 더 해 본 뒤에 실패로 선다
    expect(
      await screen.findByText("활동 기록을 불러오지 못했습니다", undefined, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText(SUBAGENT_NOT_FOUND)).toBeNull();
    rest = { status: 200, events: [started(1), tool(2, "Read")] };
    await userEvent.click(screen.getByRole("button", { name: /다시/ }));
    expect(await within(await panel()).findByText("Read")).toBeInTheDocument();
  });

  it("다른 서브에이전트의 이벤트에는 줄이 다시 그려지지 않고, 자기 이벤트에는 바뀐 줄만 그려진다", async () => {
    rest.events = [
      started(1),
      started(2, { subagentRunId: S2 }),
      ...Array.from({ length: 20 }, (_, i) => tool(i + 3, "Read")),
    ];
    active();
    open();
    const el = await panel();
    drawn.length = 0;
    emit(tool(30, "Grep", { subagentRunId: S2 }));
    emit(runEvent({ type: "TOOL_CALL_START", seq: 31, toolCallId: "main", toolCallName: "Edit" }));
    expect(drawn).toEqual([]);
    emit(tool(32, "Bash"));
    emit(
      runEvent({
        type: "TOOL_CALL_RESULT",
        seq: 33,
        subagentRunId: S1,
        toolCallId: "x5",
        content: "ok",
        ok: true,
      }),
    );
    expect(new Set(drawn)).toEqual(new Set(["x32", "x5"]));
    expect(within(el).getAllByRole("listitem")).toHaveLength(21);
    expect(within(el).getByRole("img", { name: "완료" })).toBeInTheDocument();
  });

  it("탭 머리에 「서브에이전트」가 서고, 「시작한 실행 보기」는 활동 탭의 그 카드로 간다", async () => {
    rest.events = [started(1)];
    const { router } = open();
    const el = await panel();
    const tabs = screen.getByRole("navigation", { name: "패널 탭" });
    expect(within(tabs).getByRole("link", { name: "서브에이전트" })).toHaveAttribute("aria-current", "page");
    await userEvent.click(within(el).getByRole("link", { name: "시작한 실행 보기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/activity`));
    await waitFor(() =>
      expect(
        within(screen.getByRole("navigation", { name: "패널 탭" })).queryByRole("link", {
          name: "서브에이전트",
        }),
      ).toBeNull(),
    );
  });
});
