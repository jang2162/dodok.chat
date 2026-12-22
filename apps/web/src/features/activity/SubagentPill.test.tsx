import type { BackgroundTask, RunEvent, RunState } from "@dodok/shared";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRunStore } from "@/features/runs/runStore";
import { setChannelSeq } from "@/realtime/timelineCache";
import { useWireStatus } from "@/realtime/wire";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { CH, msg, RUN, RUN2, runEvent, runState, uid } from "../../../test/fixtures";
import { stubMedia } from "../../../test/media";
import { json, ME, renderRoute, shellGet } from "../../../test/shellApi";
import { useBackgroundTaskStore } from "./useBackgroundTasks";
import { LINGER_MS } from "./useLinger";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

const [S1, S2] = [uid(401), uid(402)];
const started = (seq: number, id: string, over: Record<string, unknown> = {}) =>
  runEvent({ type: "SUBAGENT_STARTED", seq, subagentRunId: id, name: "Explore", ...over });
const finished = (seq: number, id: string) => runEvent({ type: "SUBAGENT_FINISHED", seq, subagentRunId: id });
const task = (taskId: string, over: Partial<BackgroundTask> = {}): BackgroundTask => ({
  taskId,
  kind: "shell",
  description: "pnpm test",
  startedAt: new Date(Date.now() - 40_000).toISOString(),
  originRunId: RUN2,
  ...over,
});

let fake: FakeSocket;
let restore: () => void;
beforeEach(() => {
  restore = stubEditorDom();
  fake = createFakeSocket();
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  useRunStore.getState().reset();
  useBackgroundTaskStore.getState().reset();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return json(200, ME);
      if (/\/runs\/[^/]+\/events/.test(url)) return json(200, { events: [started(1, S1), started(2, S2)] });
      if (/\/conversations\/[^/]+\/messages/.test(url))
        return json(200, { messages: [msg(1)], hasMore: false });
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

const run = (events: RunEvent[], over: Partial<RunState> = {}) =>
  act(() => useRunStore.getState().applyReplay(runState({ status: "tool", ...over }), events));
const event = (e: RunEvent) => act(() => useRunStore.getState().applyEvent(e));
const putTasks = (tasks: BackgroundTask[], runnerConnected = true, conversationId = CH) =>
  act(() => useBackgroundTaskStore.getState().apply(CH, { conversationId, runnerConnected, tasks }));
const pill = () => document.querySelector<HTMLElement>('[data-slot="subagent-pill"]');
/** 끝난 뒤 잠깐 남았다가 사라진다(LINGER_MS) */
const pillGone = () => waitFor(() => expect(pill()).toBeNull(), { timeout: LINGER_MS + 1_500 });
const button = () => within(pill() as HTMLElement).getByRole("button", { expanded: undefined, name: /\d$/ });
async function show() {
  const res = renderRoute(`/c/${CH}/s/${CH}`);
  await waitFor(() => expect(document.querySelector('[data-slot="composer"]')).not.toBeNull());
  return res;
}

describe("작성기 위 알약", () => {
  it("도는 것이 있을 때만 — 종류마다 세고 다 끝나면 사라진다. 스레드 실행도 세고 다른 대화의 것은 세지 않는다", async () => {
    await show();
    expect(pill()).toBeNull();
    run([started(1, S1), started(2, S2)]);
    expect(button()).toHaveTextContent("서브에이전트 2");
    run([started(1, uid(403), { runId: uid(103) })], { id: uid(103), threadRootId: uid(500) });
    run([started(1, uid(404), { runId: uid(104) })], { id: uid(104), conversationId: uid(3001) });
    putTasks([task("s1"), task("o1", { kind: "other" })]);
    putTasks([task("s9")], true, uid(3001));
    expect(button()).toHaveTextContent("서브에이전트 3 · 셸 1 · 작업 1");
    // 수가 바뀔 때마다 읽히지 않는다
    expect(pill()?.closest("[aria-live], [role=status]")).toBeNull();
    expect(pill()?.querySelector("[aria-live], [role=status]")).toBeNull();
    event(finished(3, S1));
    event(finished(4, S2));
    event(runEvent({ type: "SUBAGENT_FINISHED", seq: 2, runId: uid(103), subagentRunId: uid(403) }));
    putTasks([]);
    await pillGone();
  });

  it("하나가 끝나고 곧 다음이 시작하면 펼친 채로 남는다. 다른 대화로 옮기면 남기지 않는다", async () => {
    const { router } = await show();
    run([started(1, S1)]);
    await userEvent.click(button());
    event(finished(2, S1));
    expect(button()).toHaveTextContent(/^서브에이전트 1$/);
    event(started(3, S2, { description: "다음" }));
    expect(button()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "서브에이전트 다음 — 활동 보기" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "서브에이전트 Explore — 활동 보기" })).toBeNull();
    event(finished(4, S2));
    expect(pill()).not.toBeNull();
    await act(() => router.navigate({ to: `/c/${CH}/s/${uid(3001)}` }));
    expect(router.state.location.pathname).toBe(`/c/${CH}/s/${uid(3001)}`);
    expect(pill()).toBeNull();
  });

  it("전경에서 백그라운드로 옮겨 간 같은 서브에이전트는 하나다. 중첩은 세지 않는다", async () => {
    await show();
    run([started(1, S1), started(2, S2, { parentSubagentRunId: S1 })]);
    putTasks([
      task("a1", { kind: "subagent", originRunId: RUN, subagentRunId: S1 }),
      task("a2", { kind: "subagent", originRunId: RUN, subagentRunId: S2, parentSubagentRunId: S1 }),
    ]);
    expect(button()).toHaveTextContent(/^서브에이전트 1$/);
    // 실행이 끝나도 작업 목록에 있으면 그대로다
    act(() => useRunStore.getState().applyState(runState({ status: "done" })));
    expect(button()).toHaveTextContent(/^서브에이전트 1$/);
    // 부모가 끝났는데 중첩이 아직 돌면 그것을 센다 — 알약이 비지 않는다
    const nested = {
      kind: "subagent",
      originRunId: RUN,
      subagentRunId: S2,
      parentSubagentRunId: S1,
    } as const;
    putTasks([task("a2", { ...nested, description: "속" })]);
    expect(button()).toHaveTextContent(/^서브에이전트 1$/);
    await userEvent.click(button());
    expect(screen.getByRole("link", { name: "서브에이전트 속 — 활동 보기" })).toHaveAttribute(
      "href",
      `/c/${CH}/s/${CH}/sa/${RUN}/${S2}`,
    );
  });

  it("초점이 있던 줄이 끝나 사라지면 알약으로, 알약까지 사라지면 메시지 목록으로", async () => {
    const { queryClient } = await show();
    // 구독이 커서를 세우면 메시지 목록이 선다
    act(() => setChannelSeq(queryClient, CH, 1));
    await waitFor(() => expect(document.querySelector("[data-scroller]")).not.toBeNull());
    run([started(1, S1, { description: "먼저" }), started(2, S2, { description: "나중" })]);
    await userEvent.click(button());
    screen.getByRole("link", { name: "서브에이전트 먼저 — 활동 보기" }).focus();
    event(finished(3, S1));
    expect(button()).toHaveFocus();
    event(finished(4, S2));
    await pillGone();
    expect(document.activeElement).toHaveAttribute("data-scroller");
  });

  it("키보드로 펼치고 Esc 로 닫으면 초점이 알약으로 — 「종료」는 백그라운드 작업에만", async () => {
    await show();
    run([started(1, S1, { description: "파일 찾기" })]);
    putTasks([task("s1")]);
    expect(button()).toHaveAttribute("aria-expanded", "false");
    button().focus();
    await userEvent.keyboard("{Enter}");
    expect(button()).toHaveAttribute("aria-expanded", "true");
    const list = screen.getByRole("list", { name: "지금 도는 일" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(
      within(list)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["셸 pnpm test 종료"]);
    // 긴 설명은 한 줄로 줄이고 전체는 툴팁과 접근 이름에
    expect(within(list).getByTitle("파일 찾기")).toHaveClass("truncate");
    within(list).getByRole("link", { name: "서브에이전트 파일 찾기 — 활동 보기" }).focus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("list", { name: "지금 도는 일" })).toBeNull();
    expect(button()).toHaveFocus();
  });

  it("서브에이전트 줄은 그 패널을 열고, 닫으면 초점이 알약으로 돌아간다", async () => {
    const { router } = await show();
    run([started(1, S1)]);
    await userEvent.click(button());
    await userEvent.click(screen.getByRole("link", { name: "서브에이전트 Explore — 활동 보기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/sa/${RUN}/${S1}`));
    await userEvent.click(await screen.findByRole("link", { name: "서브에이전트 닫기" }));
    await waitFor(() => expect(screen.queryByTestId("page-channel-panel")).toBeNull());
    expect(button()).toHaveFocus();
  });

  it("좁은 화면: 시트로 뜬 패널을 Esc 로 닫아도 알약으로 돌아간다", async () => {
    stubMedia(true);
    await show();
    run([started(1, S1)]);
    await userEvent.click(button());
    await userEvent.click(screen.getByRole("link", { name: "서브에이전트 Explore — 활동 보기" }));
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(button()).toHaveFocus());
  });

  it("그사이 알약이 사라졌으면 헤더의 「채널 설정」으로", async () => {
    await show();
    run([started(1, S1)]);
    await userEvent.click(button());
    await userEvent.click(screen.getByRole("link", { name: "서브에이전트 Explore — 활동 보기" }));
    const close = await screen.findByRole("link", { name: "서브에이전트 닫기" });
    event(finished(2, S1));
    await pillGone();
    await userEvent.click(close);
    expect(
      within(screen.getByTestId("channel-header")).getByRole("link", { name: "채널 설정" }),
    ).toHaveFocus();
  });

  it("셸 줄과 어느 서브에이전트인지 모르는 작업(옛 러너)은 활동 탭의 그 실행 카드로 간다", async () => {
    await show();
    putTasks([task("s1"), task("a1", { kind: "subagent", description: "훑기" })]);
    expect(button()).toHaveTextContent("서브에이전트 1 · 셸 1");
    await userEvent.click(button());
    for (const name of ["셸 pnpm test — 활동 탭에서 보기", "서브에이전트 훑기 — 활동 탭에서 보기"])
      expect(screen.getByRole("link", { name })).toHaveAttribute(
        "href",
        `/c/${CH}/s/${CH}/activity?run=${RUN2}`,
      );
  });

  it("러너가 끊기면 「러너 연결 끊김」 — 줄이 흐려지고 「종료」가 없다", async () => {
    await show();
    putTasks([task("s1")], false);
    await userEvent.click(button());
    const list = screen.getByRole("list", { name: "지금 도는 일" });
    expect(list).toHaveTextContent("러너 연결 끊김");
    expect(list.querySelector('[data-task-id="s1"]')).toHaveClass("opacity-60");
    expect(within(list).queryByRole("button")).toBeNull();
  });
});
