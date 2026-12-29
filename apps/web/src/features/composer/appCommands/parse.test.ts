import type { JSONContent } from "@tiptap/core";
import { expect, it } from "vitest";
import { parseAppCommand, whereTo } from "./parse";

const A = "01a00000-0000-7000-8000-00000000000a";
const p = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", content });
const t = (text: string): JSONContent => ({ type: "text", text });
const chip = (name: string, scope = "session"): JSONContent => ({
  type: "appCommand",
  attrs: { name, scope },
});
const at = (id: string, label: string): JSONContent => ({ type: "mention", attrs: { id, label } });
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });

it("칩이 맨 앞일 때만 명령이다 — 글자로 적힌 이름은 아니다", () => {
  expect(parseAppCommand(doc(p(t("/close"))))).toBeNull();
  expect(parseAppCommand(doc(p(t("a "), chip("close"))))).toBeNull();
  expect(parseAppCommand(doc({ type: "blockquote", content: [p(chip("close"))] }))).toBeNull();
  expect(parseAppCommand(doc(p(chip("close"))))).toMatchObject({ name: "close", text: "", rest: undefined });
});

it("뒤의 글을 줄로 — 멘션은 @핸들, 기호는 이스케이프하지 않는다", () => {
  const parsed = parseAppCommand(
    doc(p(chip("todo"), t(" 1. 표지 "), at(`a:${A}`, "dev"), { type: "hardBreak" }, t("둘째")), p(t("셋째"))),
  );
  expect(parsed?.text).toBe("1. 표지 @dev\n둘째\n셋째");
  expect(parsed?.mentions).toEqual([{ id: `a:${A}`, label: "dev" }]);
});

it("칩을 뺀 문서는 멘션을 그대로 들고 간다", () => {
  expect(parseAppCommand(doc(p(chip("new"), t(" "), at(`a:${A}`, "dev"), t(" 봐 줘"))))?.rest).toEqual(
    doc(p(at(`a:${A}`, "dev"), t(" 봐 줘"))),
  );
});

const where = (d: JSONContent, opts: { directAgentId?: string; attachments?: number } = {}) =>
  whereTo(d, { handleOf: (id) => (id === A ? "dev" : undefined), attachments: 0, ...opts });

it("어디로 가나", () => {
  expect(where(doc(p(t("안녕"))))).toBeUndefined();
  expect(where(doc(p(t("/usr/bin 이 뭐야"))))).toBeUndefined();
  expect(where(doc(p(t("https://a.b/c"))))).toBeUndefined();
  expect(where(doc(p(t("/close"))))).toBe("명령이 아니라 메시지로 보냅니다");
  expect(where(doc(p(t("/stop"))))).toBe("dodok 명령입니다");
  expect(where(doc(p(chip("close"))))).toBe("dodok 명령입니다");
  expect(where(doc(p(t("/review 결제"))), { directAgentId: A })).toBe("@dev에게 보내는 명령입니다");
  expect(where(doc(p(at(`a:${A}`, "dev"), t(" /compact"))))).toBe("@dev에게 보내는 명령입니다");
  // 첨부가 있으면 서버도 명령으로 보지 않는다
  expect(where(doc(p(t("/review"))), { directAgentId: A, attachments: 1 })).toBe(
    "명령이 아니라 메시지로 보냅니다",
  );
});

it("초대는 에이전트가 들어갈 곳을 함께 말한다", () => {
  expect(where(doc(p(chip("invite"), t(" "), at("u:1", "mia"))))).toBe("dodok 명령입니다");
  expect(where(doc(p(chip("invite"), t(" "), at(`a:${A}`, "dev"))))).toContain("이 세션에만");
  expect(where(doc(p(chip("invite", "channel"))))).toContain("채널에");
});
