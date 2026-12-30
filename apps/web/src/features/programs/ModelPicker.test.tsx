import type { RunnerModelEntry, SessionProgram } from "@dodok/shared";
import { RUNNER_NO_DRIVER_REASON } from "@dodok/shared";
import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubMedia } from "../../../test/media";
import {
  defaultMovedNote,
  handoffNote,
  ModelPicker,
  type ModelPickerProps,
  PICKER_TITLE,
  REFRESHED,
  RUNNING_NOTE,
  tasksNote,
} from "./ModelPicker";
import { EFFORT_UNSUPPORTED, type ProgramChoice } from "./models";

const FIVE = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE: RunnerModelEntry[] = [
  { value: "default", displayName: "Default", efforts: ["low", "high"], resolvedLabel: "Opus 5.6" },
  { value: "opus", displayName: "Opus 5.6", efforts: FIVE },
  { value: "sonnet", displayName: "Sonnet 5.6", efforts: ["low", "medium", "high"] },
  { value: "haiku", displayName: "Haiku 5.5", efforts: [] },
];
const CODEX: RunnerModelEntry[] = [
  { value: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", efforts: ["low", "brand-new"] },
  { value: "gpt-5.5", displayName: "GPT-5.5", efforts: ["high"] },
];
const claude = (over: Partial<SessionProgram> = {}): SessionProgram => ({
  program: "claude",
  available: true,
  ceiling: "acceptEdits",
  models: CLAUDE,
  model: null,
  effort: null,
  ...over,
});
const codex = (over: Partial<SessionProgram> = {}): SessionProgram => ({
  ...claude({ program: "codex", models: CODEX }),
  ...over,
});
const OPUS: ProgramChoice = { program: "claude", model: "opus", effort: "high" };

/** 고른 것을 쥐는 자리 — 저장은 늘 된다 */
function Held({ value, onChange, ...rest }: Partial<ModelPickerProps>) {
  const [now, setNow] = useState(value ?? OPUS);
  return (
    <ModelPicker
      handle="@coder"
      programs={[claude(), codex()]}
      scope="이 세션에만 적용됩니다."
      onRefresh={async () => {}}
      {...rest}
      value={now}
      onChange={async (patch) => {
        const ok = (await onChange?.(patch)) ?? true;
        if (ok) setNow((v) => ({ ...v, ...patch }));
        return ok;
      }}
    />
  );
}
async function open(props: Partial<ModelPickerProps> = {}) {
  const onChange = vi.fn<ModelPickerProps["onChange"]>(async () => true);
  render(<Held onChange={onChange} {...props} />);
  await userEvent.click(screen.getByRole("button", { name: /^@coder 모델:/ }));
  const picker = await screen.findByRole("dialog", { name: PICKER_TITLE });
  return { picker, onChange, user: userEvent.setup() };
}
const options = (at: HTMLElement) =>
  within(at)
    .getAllByRole("option")
    .map((o) => o.textContent);
const tab = (at: HTMLElement, name: string | RegExp) => within(at).getByRole("button", { name });

afterEach(() => vi.unstubAllGlobals());

describe("모델 고르기", () => {
  const OPENCODE = codex({
    program: "opencode",
    models: [
      { value: "default", displayName: "Default", efforts: ["low"], resolvedLabel: "Opus 5.6" },
      { value: "anthropic/opus", displayName: "Opus 5.6", group: "Anthropic", efforts: ["low"] },
      { value: "anthropic/haiku", displayName: "Haiku 5.5", group: "Anthropic", efforts: [] },
      { value: "zen/opus", displayName: "Opus 5.6", group: "OpenCode Zen", efforts: ["low"] },
    ],
  });

  it("OpenCode 의 모델은 공급자로 묶이고, 목록에 없는 모델이 있는 까닭이 보인다. 검색하면 공급자가 이름 옆에 붙는다", async () => {
    const { picker, onChange, user } = await open({ programs: [claude(), OPENCODE] });
    expect(picker).not.toHaveTextContent("opencode.json");
    await user.click(tab(picker, "OpenCode"));
    expect(picker).toHaveTextContent("opencode.json에만 적은 모델은 사용할 수 없습니다");
    expect(options(picker)).toEqual([
      "기본 · Opus 5.6마지막에 사용한 모델을 따라갑니다(터미널 포함)",
      "Opus 5.6",
      "Haiku 5.5",
      "Opus 5.6",
    ]);
    const group = within(picker).getByRole("group", { name: "OpenCode Zen" });
    expect(options(group)).toEqual(["Opus 5.6"]);
    await user.type(within(picker).getByRole("searchbox"), "zen");
    expect(options(picker)).toEqual(["Opus 5.6 OpenCode Zen"]);
    await user.click(within(picker).getByRole("option", { name: "Opus 5.6 OpenCode Zen" }));
    expect(onChange).toHaveBeenLastCalledWith({ program: "opencode", model: "zen/opus", effort: null });
  });

  const basic = (at: HTMLElement) => within(at).getAllByRole("option")[0]!;
  it.each([
    ["ok", "기본 · Opus 5.6이 세션에서 사용하던 모델을 유지합니다"],
    ["gone", "기본 · Opus 5.6사용하던 모델을 더 이상 사용할 수 없습니다. 아래에서 선택하세요"],
  ] as const)("하던 세션의 「기본」은 쓰던 모델이다 — %s", async (kept, text) => {
    const { picker } = await open({
      value: { program: "opencode", model: null, effort: null },
      programs: [claude(), { ...OPENCODE, kept }],
    });
    expect(basic(picker)).toHaveTextContent(text);
    // 사라졌으면 추론 강도보다 모델이 먼저다
    expect(picker.textContent?.includes("추론 강도")).toBe(kept === "ok");
  });

  it("「기본」이 무엇인지 모르면 이름을 짓지 않고 고르라고 한다. 다른 프로그램에는 설명이 없다", async () => {
    const { picker, user } = await open({
      value: { program: "opencode", model: null, effort: null },
      programs: [claude(), { ...OPENCODE, models: OPENCODE.models.slice(1) }],
    });
    expect(basic(picker)).toHaveTextContent("기본모델을 확인하지 못했습니다. 아래에서 선택하세요");
    await user.click(tab(picker, "Claude Code"));
    expect(basic(picker).textContent).toBe("기본 · Opus 5.6");
  });

  it("창을 열 때 한 번 조용히 다시 묻고, 그 사이 「기본」이 바뀌면 알린다. 못 물어도 말하지 않는다", async () => {
    const onRefresh = vi.fn(async (_quiet?: boolean) => {
      throw new Error("한도");
    });
    const props = (label: string): ModelPickerProps => ({
      handle: "@coder",
      scope: "",
      value: { program: "opencode", model: null, effort: null },
      programs: [
        claude(),
        {
          ...OPENCODE,
          models: [{ ...OPENCODE.models[0]!, resolvedLabel: label }, ...OPENCODE.models.slice(1)],
        },
      ],
      onChange: () => true,
      onRefresh,
    });
    const { rerender } = render(<ModelPicker {...props("Opus 5.6")} />);
    await userEvent.click(screen.getByRole("button", { name: /^@coder 모델:/ }));
    const picker = await screen.findByRole("dialog", { name: PICKER_TITLE });
    expect(onRefresh.mock.calls).toEqual([[true]]);
    expect(within(picker).queryByRole("alert")).toBeNull();
    rerender(<ModelPicker {...props("Haiku 5.5")} />);
    expect(within(picker).getByText(defaultMovedNote("Opus 5.6", "Haiku 5.5"))).toBeVisible();
    expect(basic(picker)).toHaveTextContent("기본 · Haiku 5.5");
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("「기본」이 저절로 바뀌는 프로그램이 없으면 창을 열어도 묻지 않는다", async () => {
    const onRefresh = vi.fn(async () => {});
    await open({ onRefresh });
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it.each([
    ["default", "opencode auth login"],
    ["dedicated", "XDG_DATA_HOME=<폴더> opencode auth login --standalone"],
  ] as const)("OpenCode 로그인 안내 — %s", async (login, command) => {
    const { picker, user } = await open({ programs: [claude(), { ...OPENCODE, auth: "missing", login }] });
    await user.click(tab(picker, "OpenCode, 로그인 필요"));
    expect(within(picker).getByText(command)).toBeInTheDocument();
  });

  it("버튼에 프로그램과 모델과 추론 강도가 함께 보인다", () => {
    render(<Held />);
    expect(screen.getByRole("button")).toHaveAccessibleName("@coder 모델: Claude Code Opus 5.6 · 높음");
  });

  it("지금 프로그램의 목록으로 열리고, 고른 것만 저장한다", async () => {
    const { picker, onChange, user } = await open();
    expect(options(picker)).toEqual(["기본 · Opus 5.6", "Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
    expect(within(picker).getByRole("option", { selected: true })).toHaveTextContent("Opus 5.6");
    await user.click(within(picker).getByRole("option", { name: "Sonnet 5.6" }));
    expect(onChange.mock.calls).toEqual([[{ model: "sonnet" }]]);
    // 창은 열려 있다 — 이어서 추론 강도를 고른다
    expect(picker).toBeInTheDocument();
  });

  it("프로그램을 누르면 목록만 보이고, 모델을 골라야 바뀐다", async () => {
    const { picker, onChange, user } = await open();
    await user.click(tab(picker, "Codex"));
    expect(options(picker)).toEqual(["기본", "GPT-6.2-Sol", "GPT-5.5"]);
    expect(within(picker).queryByRole("option", { selected: true })).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    // 「높음」 은 이 모델이 받지 않는다 — 앞 프로그램의 것을 가져오지 않는다
    await user.click(within(picker).getByRole("option", { name: "GPT-5.5" }));
    expect(onChange.mock.calls).toEqual([[{ program: "codex", model: "gpt-5.5", effort: null }]]);
  });

  it("돌아갈 때는 그 프로그램이 기억하던 추론 강도를 쓴다. 새 모델이 받지 않으면 「기본」이다", async () => {
    const value: ProgramChoice = { program: "codex", model: "gpt-5.5", effort: null };
    const programs = [claude({ model: "opus", effort: "max" }), codex()];
    const { picker, onChange, user } = await open({ value, programs });
    await user.click(tab(picker, "Claude Code"));
    await user.click(within(picker).getByRole("option", { name: "Opus 5.6" }));
    expect(onChange).toHaveBeenLastCalledWith({ program: "claude", model: "opus", effort: "max" });
    await user.click(within(picker).getByRole("option", { name: "Haiku 5.5" }));
    expect(onChange).toHaveBeenLastCalledWith({ model: "haiku", effort: null });
  });

  it("목록에 없는 저장된 모델은 맨 위에 그대로 있다", async () => {
    const { picker } = await open({ value: { program: "claude", model: "claude-custom", effort: null } });
    expect(options(picker)[0]).toBe("claude-custom");
    expect(within(picker).getByRole("option", { selected: true })).toHaveTextContent("claude-custom");
  });
});

describe("검색", () => {
  it("모든 프로그램에서 찾고, 쓸 수 없는 프로그램의 것은 빼고, 고르면 그 프로그램으로 바뀐다", async () => {
    const { picker, onChange, user } = await open();
    await user.type(within(picker).getByRole("searchbox"), "5.5");
    expect(options(picker)).toEqual(["Haiku 5.5", "GPT-5.5"]);
    await user.click(within(picker).getByRole("option", { name: "GPT-5.5" }));
    expect(onChange).toHaveBeenLastCalledWith({ program: "codex", model: "gpt-5.5", effort: null });
    expect(within(picker).getByRole("searchbox")).toHaveValue("");
  });

  it("없으면 지금 보는 프로그램의 모델 이름으로 쓸 수 있다", async () => {
    const { picker, onChange, user } = await open();
    await user.click(tab(picker, "Codex"));
    await user.type(within(picker).getByRole("searchbox"), "ft:gpt-6:mine");
    expect(picker).toHaveTextContent("검색 결과가 없습니다");
    await user.click(
      within(picker).getByRole("option", { name: "Codex 모델 이름으로 ‘ft:gpt-6:mine’ 사용" }),
    );
    expect(onChange).toHaveBeenLastCalledWith({ program: "codex", model: "ft:gpt-6:mine", effort: null });
  });

  it("키보드만으로 고른다. 한글을 조합하는 중의 ↓ 는 입력기의 것이다", async () => {
    const { picker, onChange, user } = await open();
    const box = within(picker).getByRole("searchbox");
    await waitFor(() => expect(box).toHaveFocus());
    await user.keyboard("sonnet");
    const composing = createEvent.keyDown(box, { key: "ArrowDown", isComposing: true });
    fireEvent(box, composing);
    expect(composing.defaultPrevented).toBe(false);
    expect(box).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(within(picker).getByRole("option", { name: "Sonnet 5.6" })).toHaveFocus();
    expect(onChange).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith({ model: "sonnet" });
    // 고른 뒤의 Esc 는 선택을 지우지 않고 창을 닫고, 초점은 버튼으로 돌아온다
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onChange).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("button", { name: /^@coder 모델:/ })).toHaveFocus());
  });
});

describe("추론 강도", () => {
  const thumb = (picker: HTMLElement) => within(picker).getByRole("slider");
  const press = async (picker: HTMLElement, keys: string) => {
    act(() => thumb(picker).focus());
    await userEvent.keyboard(keys);
  };

  it("맨 왼쪽은 「기본」이고 모델이 받는 단계만 있다. 모르는 단계는 받은 글자 그대로", async () => {
    const value: ProgramChoice = { program: "codex", model: "gpt-6.2-sol", effort: null };
    const { picker, onChange } = await open({ value });
    expect(thumb(picker)).toHaveAccessibleName("추론 강도 기본");
    await press(picker, "{ArrowRight}");
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ effort: "low" }));
    await press(picker, "{End}");
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ effort: "brand-new" }));
    expect(thumb(picker)).toHaveAccessibleName("추론 강도 brand-new");
    await press(picker, "{Home}");
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ effort: null }));
  });

  it("고를 수 없는 모델이면 그렇다고 하고, 받지 않는 값이 저장돼 있으면 알린다", async () => {
    const first = await open({ value: { program: "claude", model: "haiku", effort: null } });
    expect(first.picker).toHaveTextContent("Haiku 5.5: 추론 강도를 선택할 수 없는 모델입니다");
    expect(within(first.picker).queryByRole("slider")).toBeNull();
  });

  it("받지 않는 값은 스스로 바꾸지 않고 「기본」으로 되돌릴 수 있다", async () => {
    const { picker, onChange, user } = await open({
      value: { program: "claude", model: "haiku", effort: "high" },
    });
    expect(picker).toHaveTextContent(EFFORT_UNSUPPORTED);
    expect(onChange).not.toHaveBeenCalled();
    await user.click(tab(picker, "기본으로 변경"));
    expect(onChange).toHaveBeenLastCalledWith({ effort: null });
  });
});

describe("쓸 수 없는 프로그램", () => {
  it.each([
    [{ available: false, issue: "missing" as const }, "설치되지 않음", "Codex를 설치한 뒤 새로고침하세요"],
    [{ auth: "missing" as const }, "로그인 필요", "codex login"],
    [
      { auth: "missing" as const, login: "dedicated" as const },
      "로그인 필요",
      "CODEX_HOME=<폴더> codex login",
    ],
    [{ available: false, issue: "off" as const }, "꺼짐", "러너의 실행 설정에서 켜면"],
    [{ available: false, reason: RUNNER_NO_DRIVER_REASON }, "업데이트 필요", "러너를 업데이트하면"],
    [
      { available: false, issue: "outdated" as const, reason: "0.180.0 이상이 필요합니다" },
      "업데이트 필요",
      "0.180.0 이상이 필요합니다",
    ],
    // 갈래를 알리지 않는 앞 버전의 러너
    [
      { available: false, reason: "샌드박스를 쓸 수 없습니다" },
      "사용할 수 없음",
      "샌드박스를 쓸 수 없습니다",
    ],
  ])("%o — 상태와 할 일을 보이고 고를 것은 없다", async (over, chip, todo) => {
    const { picker, user } = await open({ programs: [claude(), codex(over)], lastProgram: "codex" });
    expect(picker).toHaveTextContent("Codex에서 바뀝니다");
    await user.click(tab(picker, `Codex, ${chip}`));
    expect(picker).toHaveTextContent(todo);
    // 지금 고른 것의 안내라, 다른 프로그램의 까닭을 보는 동안에는 없다
    expect(picker).not.toHaveTextContent("Codex에서 바뀝니다");
    expect(within(picker).queryByRole("option")).toBeNull();
    expect(within(picker).queryByRole("slider")).toBeNull();
    await user.type(within(picker).getByRole("searchbox"), "gpt");
    expect(within(picker).queryByRole("option", { name: /GPT/ })).toBeNull();
  });

  it("러너가 알리지 않으면 꺼진 것이고, 러너가 끊겼으면 확인할 수 없다. 아직 없는 프로그램은 보이지 않는다", async () => {
    const { picker, user } = await open({ programs: [claude()] });
    expect(tab(picker, "Codex, 꺼짐")).toBeInTheDocument();
    expect(tab(picker, "OpenCode, 꺼짐")).toBeInTheDocument();
    await user.keyboard("{Escape}");
  });

  it("러너가 끊겨도 지금 프로그램의 모델은 고를 수 있다", async () => {
    const { picker, user } = await open({ programs: [] });
    expect(options(picker)).toEqual(["기본", "sonnet", "opus", "haiku"]);
    await user.click(tab(picker, "Codex, 확인할 수 없음"));
    expect(picker).toHaveTextContent("러너가 연결되면 선택할 수 있습니다");
  });
});

describe("바꿀 때 알리는 것", () => {
  it("마지막으로 실행한 프로그램과 달라지면 무엇이 넘어가는지. 실행한 적이 없으면 없다", async () => {
    const { picker, user } = await open({ lastProgram: "claude" });
    expect(picker).not.toHaveTextContent("최근 대화 20개");
    await user.click(tab(picker, "Codex"));
    await user.click(within(picker).getByRole("option", { name: "GPT-6.2-Sol" }));
    await waitFor(() => expect(picker).toHaveTextContent(handoffNote("Claude Code")));
  });

  it("실행 중이면 다음 실행부터라고 한다", async () => {
    const { picker } = await open({ running: true });
    expect(picker).toHaveTextContent(RUNNING_NOTE);
    expect(picker).not.toHaveTextContent("이 세션에만 적용됩니다.");
  });

  it("백그라운드 작업이 있으면 바꾸기 전에 묻고, 초점은 취소에 있다", async () => {
    const { picker, onChange, user } = await open({ tasks: 2, lastProgram: "claude" });
    await user.click(tab(picker, "Codex"));
    await user.click(within(picker).getByRole("option", { name: "GPT-6.2-Sol" }));
    const ask = within(picker).getByRole("alertdialog", { name: "Codex로 변경" });
    expect(ask).toHaveTextContent(tasksNote(2, "Codex"));
    await waitFor(() => expect(tab(ask, "취소")).toHaveFocus());
    expect(onChange).not.toHaveBeenCalled();
    await user.click(tab(ask, "취소"));
    expect(within(picker).queryByRole("alertdialog")).toBeNull();
    await user.click(within(picker).getByRole("option", { name: "GPT-6.2-Sol" }));
    await user.click(tab(picker, "Codex로 변경"));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("작업을 쥔 프로그램으로 돌아가거나 모델만 바꾸면 묻지 않는다", async () => {
    const { picker, onChange, user } = await open({
      tasks: 1,
      lastProgram: "claude",
      value: { program: "codex", model: null, effort: null },
    });
    await user.click(within(picker).getByRole("option", { name: "GPT-5.5" }));
    await user.click(tab(picker, "Claude Code"));
    await user.click(within(picker).getByRole("option", { name: "Haiku 5.5" }));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("저장하지 못한 까닭은 창 안에", async () => {
    const { picker } = await open({ error: "저장하지 못했습니다" });
    expect(within(picker).getByRole("alert")).toHaveTextContent("저장하지 못했습니다");
  });
});

describe("새로고침", () => {
  it("도는 동안 다시 눌러도 한 번이고, 끝난 것과 못 한 까닭을 알린다", async () => {
    let done = () => {};
    const onRefresh = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
    const { picker, user } = await open({ onRefresh });
    const button = tab(picker, "모델 목록 새로고침");
    await user.click(button);
    await user.click(button);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await act(async () => done());
    expect(within(picker).getByRole("status")).toHaveTextContent(REFRESHED);
    expect(button).toHaveFocus();
    onRefresh.mockRejectedValueOnce(new Error("러너가 응답하지 않습니다. 다시 시도하세요."));
    await user.click(button);
    expect(await within(picker).findByRole("alert")).toHaveTextContent("러너가 응답하지 않습니다");
  });
});

it("좁은 화면은 아래에서 올라오는 시트다", async () => {
  stubMedia(true);
  const { picker, onChange, user } = await open();
  expect(picker).toHaveTextContent(PICKER_TITLE);
  await user.click(tab(picker, "Codex"));
  await user.click(within(picker).getByRole("option", { name: "GPT-5.5" }));
  expect(onChange).toHaveBeenCalledTimes(1);
});
