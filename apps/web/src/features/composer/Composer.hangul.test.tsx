import type { Editor } from "@tiptap/core";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWireStatus } from "@/realtime/wire";
import { confirmed, flushEditorFrames, renderComposer } from "../../../test/composerHarness";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

let fake: FakeSocket;
let restoreDom: () => void;
let now: number;
beforeEach(() => {
  restoreDom = stubEditorDom();
  fake = createFakeSocket();
  fake.onAck("message.send", confirmed);
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await flushEditorFrames();
  restoreDom();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

/**
 * 입력기가 글자를 넣는다 — 앞의 `replaced` 글자를 바꾼다. 진짜 WKWebView 에서 잰 순서다: beforeinput → DOM 이 바뀌고 ProseMirror 의
 * 트랜잭션 → input → (따로) keydown
 */
function insert(box: HTMLElement, editor: Editor, text: string, replaced = 0) {
  const inputType = replaced ? "insertReplacementText" : "insertText";
  const init = { bubbles: true, inputType, data: replaced ? null : text };
  act(() => {
    box.dispatchEvent(new InputEvent("beforeinput", init));
    const { from } = editor.state.selection;
    editor.view.dispatch(editor.state.tr.insertText(text, from - replaced, from));
    box.dispatchEvent(new InputEvent("input", init));
  });
}
function keydown(box: HTMLElement, pressedAt: number) {
  const event = new KeyboardEvent("keydown", { bubbles: true, key: "a", keyCode: 229 });
  Object.defineProperty(event, "timeStamp", { value: pressedAt });
  act(() => void box.dispatchEvent(event));
}
const REST: [string, number][] = [
  ["ㄴ", 0],
  ["ㄴ", 0],
  ["녀", 1],
  ["녕", 1],
];
const sent = () => fake.sentOf("message.send").map((m) => (m as { bodyMd: string }).bodyMd);

/** 첫 글쇠 때 웹이 멈춰, 둘째 글쇠가 첫 글자보다 먼저 눌린 셈이 된 차례(진짜 WKWebView 에서 잰 이벤트 순서) */
function typeLate(box: HTMLElement, editor: Editor) {
  now = 1696;
  insert(box, editor, "ㅇ");
  insert(box, editor, "ㅏ");
  keydown(box, 1621);
  keydown(box, 1676);
  for (const [text, replaced] of REST) {
    now += 45;
    insert(box, editor, text, replaced);
    keydown(box, now - 1);
  }
}

it("앞 글자가 늦게 들어가 풀린 첫 음절은 보낼 때 다시 모은다", () => {
  const { box, editor } = renderComposer();
  typeLate(box, editor);
  // 치는 동안에는 건드리지 않는다 — 입력기가 제 자리를 놓친다
  expect(editor.getText()).toBe("ㅇㅏㄴ녕");
  fireEvent.keyDown(box, { key: "Enter" });
  expect(sent()).toEqual(["안녕"]);
});

it("빈칸을 치면 화면의 글도 고쳐지고 커서는 그대로 끝이다", async () => {
  const { box, editor } = renderComposer();
  typeLate(box, editor);
  insert(box, editor, " ");
  await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(editor.getText()).toBe("안녕 ");
  expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
});

it("제때 친 낱자는 사람이 쓴 그대로 보낸다", () => {
  const { box, editor } = renderComposer();
  for (const text of ["ㅇ", "ㅏ", "ㅋ", "ㅋ", "ㅠ"]) {
    now += 60;
    insert(box, editor, text);
    keydown(box, now - 2);
  }
  fireEvent.keyDown(box, { key: "Enter" });
  expect(sent()).toEqual(["ㅇㅏㅋㅋㅠ"]);
});

it("붙여넣은 낱자는 건드리지 않는다", () => {
  const { box, editor } = renderComposer();
  typeLate(box, editor);
  fireEvent.keyDown(box, { key: "ArrowRight" });
  act(() => void editor.commands.insertContent("ㄱㅏ"));
  fireEvent.keyDown(box, { key: "Enter" });
  expect(sent()).toEqual(["안녕ㄱㅏ"]);
});

it.each(["키", "글자"])("고르는 목록이 빈칸(%s)을 써도 풀린 한글은 다시 모은다", async (how) => {
  const { box, editor } = renderComposer();
  act(() => {
    editor.commands.focus();
    editor.commands.insertContent("@");
  });
  await flushEditorFrames();
  fireEvent.keyDown(box, { key: " " });
  await screen.findByRole("button", { name: "1명 멘션" });
  typeLate(box, editor);
  await flushEditorFrames();
  if (how === "키") expect(fireEvent.keyDown(box, { key: " " })).toBe(false);
  else {
    const { view, state } = editor;
    const at = state.selection.from;
    act(() => {
      box.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, inputType: "insertText", data: " " }));
      view.someProp("handleTextInput", (f) => f(view, at, at, " ", () => state.tr.insertText(" ")));
    });
  }
  await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(editor.getText()).toBe("@안녕");
  expect(screen.getByRole("button", { name: "1명 멘션" })).toBeInTheDocument();
});
