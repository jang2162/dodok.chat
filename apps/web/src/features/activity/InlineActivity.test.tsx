import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import { describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { useRunStore } from "@/features/runs/runStore";
import { RUN, RUN2, runEvent, runState, textDelta, uid } from "../../../test/fixtures";
import { renderWithClient } from "../../../test/messages";
import { InlineActivity, MessageActivity, REASONING_TRUNCATED_NOTE } from "./InlineActivity";
import type { ActivityRow } from "./timeline";

const reasoning = (over: Partial<Extract<ActivityRow, { kind: "reasoning" }>> = {}): ActivityRow => ({
  kind: "reasoning",
  key: "reasoning:1",
  text: "테스트 실패 원인부터 보자\n**굵게** 아님",
  state: "done",
  ...over,
});
const tool = (n: number, over: Partial<Extract<ActivityRow, { kind: "tool" }>> = {}): ActivityRow => ({
  kind: "tool",
  key: `tool:t${n}`,
  toolCallId: `t${n}`,
  name: n === 1 ? "Read" : "Bash",
  args: '{"path":"a.ts"}',
  result: "ok",
  ok: true,
  state: "done",
  ...over,
});

const summaryButton = () => screen.getByRole("button", { name: /^활동/ });

describe("InlineActivity", () => {
  it("요약 줄은 「활동 · 추론 · 도구 4 · 12초」, 접힘이 기본(aria-expanded=false)이고 줄은 숨는다", () => {
    render(
      <InlineActivity
        rows={[reasoning(), tool(1), tool(2), tool(3), tool(4)]}
        summary={{ reasoning: true, tools: 4, durationMs: 12_000 }}
      />,
    );
    expect(summaryButton()).toHaveTextContent("활동 · 추론 · 도구 4 · 12초");
    expect(summaryButton()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "응답 활동" })).not.toBeInTheDocument();
  });

  it("펼치면 추론 전체(마크다운 해석 없이)와 도구 줄", async () => {
    render(<InlineActivity rows={[reasoning(), tool(1)]} summary={{ reasoning: true, tools: 1 }} />);
    await userEvent.click(summaryButton());
    expect(summaryButton()).toHaveAttribute("aria-expanded", "true");
    const list = screen.getByRole("list", { name: "응답 활동" });
    // 줄바꿈까지 그대로 — **굵게** 가 strong 이 되지 않는다
    expect(list.querySelector("[data-slot=reasoning-row] p")?.textContent).toBe(
      "테스트 실패 원인부터 보자\n**굵게** 아님",
    );
    expect(list.querySelector("strong")).toBeNull();
    // 도구 줄은 활동 탭과 같은 꼴 — 줄 전체가 펼침 단추, 인자 한 줄 요약(고정폭), 누르면 인자·결과 <pre>
    const row = screen.getByRole("button", { name: "Read 자세히" });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(within(row).getByText("path=a.ts")).toHaveClass("font-mono");
    expect(screen.queryByText('{"path":"a.ts"}')).not.toBeInTheDocument();
    await userEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText('{"path":"a.ts"}').tagName).toBe("PRE");
    expect(screen.getByText("ok").tagName).toBe("PRE");
  });

  it("행이 없으면 아무것도 그리지 않는다(바로 답한 런)", () => {
    const { container } = render(<InlineActivity rows={[]} summary={{ reasoning: false, tools: 0 }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("잘린 추론은 「추론이 길어 일부만 표시합니다」, 글 없는 추론은 「생각 중…」", () => {
    render(
      <InlineActivity
        defaultOpen
        rows={[reasoning({ truncated: true }), reasoning({ key: "reasoning:9", text: "", state: "running" })]}
        summary={{ reasoning: true, tools: 0 }}
      />,
    );
    expect(screen.getByText(REASONING_TRUNCATED_NOTE)).toBeInTheDocument();
    expect(screen.getByText("생각 중…")).toBeInTheDocument();
  });

  it("진행 중 도구 줄에는 진행 표시", () => {
    render(
      <InlineActivity
        defaultOpen
        live
        rows={[tool(2, { state: "running", result: undefined, ok: undefined })]}
        summary={{ reasoning: false, tools: 1 }}
      />,
    );
    expect(screen.getByRole("img", { name: "실행 중" })).toBeInTheDocument();
  });

  it("아직 모르는 활동(rows 없음)도 notice 가 있으면 요약 「활동」만 그리고, 펼치면 notice", async () => {
    render(<InlineActivity rows={undefined} summary={undefined} notice="불러오는 중…" />);
    expect(summaryButton()).toHaveTextContent(/^활동$/);
    await userEvent.click(summaryButton());
    expect(screen.getByText("불러오는 중…")).toBeInTheDocument();
  });
});

describe("아는 도구의 줄과 펼친 자리", () => {
  const FILE = "/home/me/src/dodok/auth/session.ts";
  const EDIT = {
    file_path: FILE,
    old_string: "open {\n  if (revoked) return;\n  return at < now;\n}",
    new_string: "open {\n  if (revoked !== null) return;\n  return at <= now;\n}",
  };
  const show = (name: string, args: unknown, over: Parameters<typeof tool>[1] = {}) => {
    const text = typeof args === "string" ? args : JSON.stringify(args);
    const view = render(
      <InlineActivity
        defaultOpen
        rows={[tool(1, { name, args: text, ...over })]}
        summary={{ reasoning: false, tools: 1 }}
      />,
    );
    return { ...view, args: text };
  };
  /** getByText 는 공백을 접는다 — 원문은 글자 그대로 견준다 */
  const pres = () => [...document.querySelectorAll("pre")].map((el) => el.textContent);
  /** 이어진 같은 종류는 한 묶음 — 첫 칸은 낭독기가 읽는 말, 나머지가 줄이다 */
  const runsOf = (type: "same" | "del" | "add") =>
    [
      ...document.querySelectorAll(
        `[data-slot=tool-diff] > [role=group] > ${{ same: "span", del: "del", add: "ins" }[type]}`,
      ),
    ].map((run) => [...run.children].map((el) => el.textContent));
  const lineOf = (type: "same" | "del" | "add") => runsOf(type).flatMap(([, ...lines]) => lines);

  it("Edit 줄은 「수정 +2 −2」, 펼치면 전체 경로와 지운 줄·더한 줄, 「원문 보기」로 인자 JSON", async () => {
    const { args } = show("Edit", EDIT, { result: "updated" });
    const row = screen.getByRole("button", { name: "auth/session.ts 수정 +2 −2 자세히" });
    expect(row).not.toHaveTextContent("Edit");
    expect(within(row).getByText("auth/session.ts 수정 +2 −2")).toHaveAttribute("title", FILE);
    expect(within(row).getByText("auth/session.ts 수정 +2 −2")).not.toHaveClass("font-mono");
    expect(screen.queryByText(FILE)).not.toBeInTheDocument();

    await userEvent.click(row);
    expect(screen.getByText(FILE)).toBeInTheDocument();
    expect(lineOf("del")).toEqual(["  if (revoked) return;", "  return at < now;"]);
    expect(runsOf("del")[0]?.[0]).toBe("삭제");
    expect(runsOf("add")[0]?.[0]).toBe("추가");
    expect(lineOf("add")).toEqual(["  if (revoked !== null) return;", "  return at <= now;"]);
    expect(lineOf("same")).toEqual(["open {", "}"]);
    expect(screen.getByText("updated").tagName).toBe("PRE");

    const raw = screen.getByRole("button", { name: "원문 보기" });
    expect(raw).toHaveAttribute("aria-expanded", "false");
    expect(pres()).not.toContain(args);
    await userEvent.click(raw);
    expect(raw).toHaveAttribute("aria-expanded", "true");
    expect(pres()).toContain(args);
  });

  it("실패한 Edit 은 「수정 실패」 — 바뀐 줄 수가 없다", () => {
    show("Edit", EDIT, { ok: false, result: "거절됨" });
    expect(screen.getByRole("button", { name: "auth/session.ts 수정 실패 자세히" })).not.toHaveTextContent(
      "+2",
    );
  });

  it("성공 여부 없이 결과만 온 Edit 은 끝난 것이다", () => {
    show("Edit", EDIT, { ok: undefined });
    expect(screen.getByRole("button", { name: "auth/session.ts 수정 +2 −2 자세히" })).toBeInTheDocument();
  });

  it("replace_all 이면 펼친 자리에 「일치 항목 모두 변경」, 아니면 없다", async () => {
    const { unmount } = show("Edit", { ...EDIT, replace_all: true });
    await userEvent.click(screen.getByRole("button", { name: "auth/session.ts 수정 · 모두 변경 자세히" }));
    expect(screen.getByText("일치 항목 모두 변경")).toBeInTheDocument();
    unmount();

    show("Edit", EDIT);
    await userEvent.click(screen.getByRole("button", { name: /수정 \+2/ }));
    expect(screen.queryByText("일치 항목 모두 변경")).not.toBeInTheDocument();
  });

  it("MultiEdit 은 수정마다 비교를 따로 보인다", async () => {
    show("MultiEdit", {
      file_path: FILE,
      edits: [
        { old_string: "a", new_string: "b" },
        { old_string: "c", new_string: "d", replace_all: true },
      ],
    });
    await userEvent.click(screen.getByRole("button", { name: "auth/session.ts 수정 · 모두 변경 자세히" }));
    expect(document.querySelectorAll("[data-slot=tool-diff]")).toHaveLength(2);
    expect(lineOf("del")).toEqual(["a", "c"]);
    expect(screen.getAllByText("일치 항목 모두 변경")).toHaveLength(1);
  });

  it("가려져 앞뒤가 같아진 조각은 그 비교 위에만 까닭을 적고, 같은 줄은 그대로 보인다", async () => {
    const note = "표시할 차이가 없습니다. 숨겨진 경로만 변경되었을 수 있습니다.";
    const masked = "FROM node\nWORKDIR <작업 디렉터리 밖>";
    show("MultiEdit", {
      file_path: FILE,
      edits: [
        { old_string: "a", new_string: "b" },
        { old_string: masked, new_string: masked },
      ],
    });
    await userEvent.click(screen.getByRole("button", { name: "auth/session.ts 수정 +1 −1 자세히" }));
    const second = document.querySelectorAll("[data-slot=tool-diff]")[1];
    expect(screen.getByText(note).nextElementSibling).toBe(second);
    expect(lineOf("same")).toEqual(["FROM node", "WORKDIR <작업 디렉터리 밖>"]);
  });

  it("Write 는 새 내용과 「이전 내용 알 수 없음」 — 더한 줄로 보이지 않는다", async () => {
    show("Write", { file_path: FILE, content: "one\ntwo\n" });
    await userEvent.click(screen.getByRole("button", { name: "auth/session.ts 쓰기 · 2줄 자세히" }));
    expect(screen.getByText("이전 내용 알 수 없음")).toBeInTheDocument();
    expect(document.querySelector("[data-slot=tool-content]")?.textContent).toBe("one\ntwo\n");
    expect(lineOf("add")).toEqual([]);
    expect(screen.getByRole("button", { name: "원문 보기" })).toBeInTheDocument();
  });

  it.each(["Bash", "Shell"])("%s 명령은 고정폭 한 줄, title 은 원래 명령", (tool) => {
    show(tool, { command: "pnpm test \\\n  --run" });
    const label = screen.getByText("pnpm test \\ --run");
    expect(label).toHaveClass("font-mono");
    expect(label).toHaveAttribute("title", "pnpm test \\\n  --run");
  });

  it("깨진 인자는 도구 이름과 원문 <pre> 그대로 — 비교도 「원문 보기」도 없다", async () => {
    const { args } = show("Edit", `{"file_path":"${FILE}","old_string":"a`);
    await userEvent.click(screen.getByRole("button", { name: "Edit 자세히" }));
    expect(pres()).toContain(args);
    expect(document.querySelector("[data-slot=tool-diff]")).toBeNull();
    expect(screen.queryByRole("button", { name: "원문 보기" })).not.toBeInTheDocument();
  });
});

it("MessageActivity 는 다른 런의 변화와 제 런의 글 델타로 다시 그려지지 않는다", () => {
  const store = useRunStore.getState();
  store.reset();
  store.applyState(runState({ status: "streaming" }));
  const commits = vi.fn();
  renderWithClient(
    <Profiler id="activity" onRender={commits}>
      <MessageActivity runId={RUN} />
    </Profiler>,
  );
  commits.mockClear();
  act(() => {
    store.applyState(runState({ id: RUN2, status: "tool" }));
    store.applyEvent(textDelta(1, "답"));
    store.applyState(runState({ status: "tool" }));
  });
  expect(commits).not.toHaveBeenCalled();
  act(() => store.applyState(runState({ status: "done" })));
  expect(commits).toHaveBeenCalled();
  act(() => store.reset());
});

/** 러너의 TOOL_CALL_END 는 인자가 닫혔다는 뜻이라 행은 `done` 인 채 결과가 없을 수 있다 */
describe("도구 줄의 상태 원과 글은 함께 움직인다", () => {
  const EDIT = JSON.stringify({ file_path: "auth/session.ts", old_string: "a", new_string: "b" });
  const ended = { state: "done", ok: undefined, result: undefined } as const;
  const ui = (live: boolean, over: Parameters<typeof tool>[1]) => (
    <InlineActivity defaultOpen live={live} rows={[tool(1, over)]} summary={{ reasoning: false, tools: 1 }} />
  );
  const icons = () => screen.getAllByRole("img").map((el) => el.getAttribute("aria-label"));

  it.each([
    ["도는 런", true, ended, "실행 중", "auth/session.ts 수정 중"],
    [
      "도는 실행, 인자도 아직 안 닫힘",
      true,
      { ...ended, state: "running" },
      "실행 중",
      "auth/session.ts 수정 중",
    ],
    ["끝난 런", false, ended, "결과 없음", "auth/session.ts 수정 · 결과 없음"],
    [
      "끝난 실행, 인자도 안 닫힘",
      false,
      { ...ended, state: "running" },
      "결과 없음",
      "auth/session.ts 수정 · 결과 없음",
    ],
    ["결과가 온 도는 런", true, {}, "완료", "auth/session.ts 수정 +1 −1"],
    ["결과가 온 끝난 런", false, {}, "완료", "auth/session.ts 수정 +1 −1"],
    ["실패", false, { ok: false }, "실패", "auth/session.ts 수정 실패"],
  ] as const)("%s", (_why, live, over, icon, label) => {
    const { unmount } = render(ui(live, { name: "Edit", args: EDIT, ...over }));
    expect(icons()).toEqual([icon]);
    expect(screen.getByRole("button", { name: `${label} 자세히` })).toBeInTheDocument();
    unmount();

    // 모르는 도구도 원은 같다 — 글은 이름과 인자 요약 그대로
    render(ui(live, { name: "lookup", args: '{"id":"7"}', ...over }));
    expect(icons()).toEqual([icon]);
    expect(screen.getByRole("button", { name: "lookup 자세히" })).toHaveTextContent(/^lookupid=7$/);
  });

  it("돌던 런이 결과 없이 끝나면 「수정 중」이 「결과 없음」으로 바뀐다", () => {
    const { rerender } = render(ui(true, { name: "Edit", args: EDIT, ...ended }));
    expect(icons()).toEqual(["실행 중"]);
    rerender(ui(false, { name: "Edit", args: EDIT, ...ended }));
    expect(icons()).toEqual(["결과 없음"]);
    expect(
      screen.getByRole("button", { name: "auth/session.ts 수정 · 결과 없음 자세히" }),
    ).toBeInTheDocument();
  });
});

it("펼치면 「서브에이전트 시작됨 · <이름>」 — 안의 활동은 없고 요약 수도 그대로다", async () => {
  const sub = uid(401);
  act(() => {
    useRunStore.getState().reset();
    useRunStore.getState().applyReplay(runState({ status: "done" }), [
      runEvent({ type: "TOOL_CALL_START", seq: 1, toolCallId: "a1", toolCallName: "Agent" }),
      runEvent({ type: "SUBAGENT_STARTED", seq: 2, subagentRunId: sub, name: "Explore" }),
      runEvent({
        type: "TOOL_CALL_START",
        seq: 3,
        subagentRunId: sub,
        toolCallId: "x1",
        toolCallName: "Grep",
      }),
      runEvent({ type: "RUN_FINISHED", seq: 4, messageIds: [] }),
    ]);
  });
  renderWithClient(<MessageActivity runId={RUN} />);
  expect(summaryButton()).toHaveTextContent("활동 · 도구 1");
  await userEvent.click(summaryButton());
  const list = screen.getByRole("list", { name: "응답 활동" });
  expect(within(list).getByText("서브에이전트 시작됨 · Explore")).toBeInTheDocument();
  expect(list).not.toHaveTextContent("Grep");
});

it("펼쳐 둔 활동은 다시 받기가 실패해도 그대로 보인다 — 처음부터 못 받았을 때만 오류", async () => {
  act(() => useRunStore.getState().reset());
  let ok = true;
  vi.stubGlobal("fetch", async () =>
    ok
      ? Response.json({
          events: [
            runEvent({ type: "TOOL_CALL_START", seq: 1, toolCallId: "a1", toolCallName: "Grep" }),
            runEvent({ type: "RUN_FINISHED", seq: 2, messageIds: [] }),
          ],
        })
      : Response.json({ code: "RATE_LIMITED", message: "x" }, { status: 429 }),
  );
  const { qc } = renderWithClient(<MessageActivity runId={RUN} />);
  await userEvent.click(summaryButton());
  const list = await screen.findByRole("list", { name: "응답 활동" });
  ok = false;
  await act(() => qc.invalidateQueries({ queryKey: qk.runEvents(RUN), exact: true }));
  expect(qc.getQueryState(qk.runEvents(RUN))?.status).toBe("error");
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(list).toBeInTheDocument();
  expect(screen.queryByText("활동을 불러오지 못했습니다")).toBeNull();

  await act(() => qc.resetQueries({ queryKey: qk.runEvents(RUN), exact: true }));
  expect(await screen.findByText("활동을 불러오지 못했습니다")).toBeInTheDocument();
  vi.unstubAllGlobals();
});
