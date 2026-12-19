import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { InlineActivity, REASONING_TRUNCATED_NOTE } from "./InlineActivity";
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

  it("잘린 추론은 「추론이 길어 일부만 남겼습니다」, 글 없는 추론은 「생각 중…」", () => {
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
  const lineOf = (type: "same" | "del" | "add") =>
    [...document.querySelectorAll(`[data-line=${type}]`)].map((el) => el.textContent);

  it("Edit 줄은 「수정 +2 −2」, 펼치면 전체 경로와 지운 줄·더한 줄, 「원문 보기」로 인자 JSON", async () => {
    const { args } = show("Edit", EDIT, { result: "updated" });
    const row = screen.getByRole("button", { name: "auth/session.ts 수정 +2 −2 자세히" });
    expect(row).not.toHaveTextContent("Edit");
    expect(within(row).getByText("auth/session.ts 수정 +2 −2")).toHaveAttribute("title", FILE);
    expect(within(row).getByText("auth/session.ts 수정 +2 −2")).not.toHaveClass("font-mono");
    expect(screen.queryByText(FILE)).not.toBeInTheDocument();

    await userEvent.click(row);
    expect(screen.getByText(FILE)).toBeInTheDocument();
    expect(lineOf("del")).toEqual(["지움−  if (revoked) return;", "지움−  return at < now;"]);
    expect(lineOf("add")).toEqual(["더함+  if (revoked !== null) return;", "더함+  return at <= now;"]);
    expect(lineOf("same")).toEqual([" open {", " }"]);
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

  it("인자만 닫히고 결과가 아직 없는 Edit(승인을 기다리는 중)은 「수정 중」", () => {
    show("Edit", EDIT, { state: "done", ok: undefined, result: undefined });
    expect(screen.getByRole("button", { name: "auth/session.ts 수정 중 자세히" })).toBeInTheDocument();
  });

  it("성공 여부 없이 결과만 온 Edit 은 끝난 것이다", () => {
    show("Edit", EDIT, { ok: undefined });
    expect(screen.getByRole("button", { name: "auth/session.ts 수정 +2 −2 자세히" })).toBeInTheDocument();
  });

  it("replace_all 이면 펼친 자리에 「같은 곳 모두 바꿈」, 아니면 없다", async () => {
    const { unmount } = show("Edit", { ...EDIT, replace_all: true });
    await userEvent.click(screen.getByRole("button", { name: "auth/session.ts 수정 · 모두 바꿈 자세히" }));
    expect(screen.getByText("같은 곳 모두 바꿈")).toBeInTheDocument();
    unmount();

    show("Edit", EDIT);
    await userEvent.click(screen.getByRole("button", { name: /수정 \+2/ }));
    expect(screen.queryByText("같은 곳 모두 바꿈")).not.toBeInTheDocument();
  });

  it("MultiEdit 은 수정마다 비교를 따로 보인다", async () => {
    show("MultiEdit", {
      file_path: FILE,
      edits: [
        { old_string: "a", new_string: "b" },
        { old_string: "c", new_string: "d", replace_all: true },
      ],
    });
    await userEvent.click(screen.getByRole("button", { name: "auth/session.ts 수정 · 모두 바꿈 자세히" }));
    expect(document.querySelectorAll("[data-slot=tool-diff]")).toHaveLength(2);
    expect(lineOf("del")).toEqual(["지움−a", "지움−c"]);
    expect(screen.getAllByText("같은 곳 모두 바꿈")).toHaveLength(1);
  });

  it("Write 는 새 내용과 「이전 내용은 알 수 없음」 — 더한 줄로 보이지 않는다", async () => {
    show("Write", { file_path: FILE, content: "one\ntwo\n" });
    await userEvent.click(screen.getByRole("button", { name: "auth/session.ts 쓰기 · 2줄 자세히" }));
    expect(screen.getByText("이전 내용은 알 수 없음")).toBeInTheDocument();
    expect(document.querySelector("[data-slot=tool-content]")?.textContent).toBe("one\ntwo\n");
    expect(lineOf("add")).toEqual([]);
    expect(screen.getByRole("button", { name: "원문 보기" })).toBeInTheDocument();
  });

  it("명령은 고정폭 한 줄, title 은 원래 명령", () => {
    show("Bash", { command: "pnpm test \\\n  --run" });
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
