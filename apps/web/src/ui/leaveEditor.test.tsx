import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AppUI } from "./AppUI";

/**
 * Safari(WebKit)는 초점이 떠나도 선택이 남은 편집기에 친 글자를 넣는다. 편집기 상자를 떠나는 누름과 초점 이동에서 그 선택을 걷고,
 * 상자의 도구에서는 남긴다
 */
beforeEach(() => {
  render(
    <AppUI router={{ navigate: () => undefined }}>
      <div data-editor-box>
        <div className="tiptap" contentEditable suppressContentEditableWarning tabIndex={0} role="textbox">
          <p>쓰던 글</p>
        </div>
        <button type="button">첨부</button>
        <button type="button" aria-controls="picker">
          멘션
        </button>
      </div>
      <a href="#settings">채널 설정</a>
      <button type="button">설정</button>
      <button type="button" onMouseDown={(e) => e.preventDefault()}>
        초점을 두는 단추
      </button>
      <button type="button" onClick={() => screen.getByRole("textbox").focus()}>
        작성기로
      </button>
      <div id="picker">
        <button type="button">후보</button>
      </div>
      <p>본문</p>
    </AppUI>,
  );
  const box = screen.getByRole("textbox");
  act(() => box.focus());
  document.getSelection()?.collapse(box.querySelector("p")!.firstChild, 2);
});
afterEach(() => document.getSelection()?.removeAllRanges());

const kept = () => screen.getByRole("textbox").contains(document.getSelection()?.anchorNode ?? null);
const press = (el: HTMLElement, init = {}) => {
  fireEvent.mouseDown(el, init);
  fireEvent.click(el, init);
};

it.each([
  ["link", "채널 설정"],
  ["button", "설정"],
])("바깥 %s 를 누르면 초점이 옮겨 가지 않아도(Safari) 편집기를 떠난다", (role, name) => {
  press(screen.getByRole(role, { name }));
  expect(screen.getByRole("textbox")).not.toHaveFocus();
  expect(kept()).toBe(false);
});

it("키보드로 초점만 옮겨도 선택을 걷는다", () => {
  // jsdom 의 focus() 는 선택까지 옮긴다 — 이벤트만 보낸다
  fireEvent.focusIn(screen.getByRole("link"));
  expect(kept()).toBe(false);
});

it.each(["첨부", "멘션", "후보"])("편집기의 도구 「%s」 에서는 선택이 남는다", (name) => {
  const tool = screen.getByRole("button", { name });
  press(tool);
  fireEvent.focusIn(tool);
  expect(kept()).toBe(true);
});

it("누름을 막아 초점을 두는 단추는 편집기를 떠나지 않는다", () => {
  press(screen.getByRole("button", { name: "초점을 두는 단추" }));
  expect(screen.getByRole("textbox")).toHaveFocus();
  expect(kept()).toBe(true);
});

it("새 탭으로 여는 누름은 그대로 둔다", () => {
  press(screen.getByRole("link"), { metaKey: true });
  expect(screen.getByRole("textbox")).toHaveFocus();
  expect(kept()).toBe(true);
});

it("누른 단추가 편집기에 초점을 주면 그대로 받는다", () => {
  press(screen.getByRole("button", { name: "작성기로" }));
  expect(screen.getByRole("textbox")).toHaveFocus();
});

it("전파를 막은 누름에서도 떠난다", () => {
  const button = screen.getByRole("button", { name: "설정" });
  button.addEventListener("click", (e) => e.stopPropagation());
  fireEvent(button, createEvent.click(button));
  expect(kept()).toBe(false);
});
