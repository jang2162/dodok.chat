import { CLAUDE_BUILTIN_ALLOWED, OPENCLAW_COMMANDS } from "@dodok/shared";
import { expect, it } from "vitest";
import { APP_COMMAND_NAMES, APP_COMMANDS, matchAppCommands } from "./catalog";

const names = (q: string) => matchAppCommands(APP_COMMANDS, q).map((c) => c.name);

it("이름이 에이전트에게 넘기는 내장 명령과 겹치지 않는다 — 새 명령을 더할 때 그 이름을 뺏지 않게", () => {
  const passed = new Set([...CLAUDE_BUILTIN_ALLOWED, ...OPENCLAW_COMMANDS.map((c) => c.name)]);
  expect(APP_COMMAND_NAMES.filter((n) => passed.has(n))).toEqual(["model"]);
});

it("영어 앞부분, 한글, 한글 자판으로 잘못 친 영어로 찾는다", () => {
  expect(names("")).toEqual([...APP_COMMAND_NAMES]);
  expect(names("RE")).toEqual(["rename"]);
  expect(names("초대")).toEqual(["invite"]);
  expect(names("ㅑㅜㅍ")).toEqual(["invite"]);
  expect(names("새")).toEqual(["new"]);
  expect(names("zzz")).toEqual([]);
});

it("조합하는 도중에도 찾는다", () => {
  for (const q of ["ㅊ", "초", "촏", "초대"]) expect(names(q)).toContain("invite");
  expect(names("초대".normalize("NFD"))).toEqual(["invite"]);
});

it("쓸 수 없는 것은 끝으로", () => {
  const rows = APP_COMMANDS.map((c) => (c.name === "invite" ? { ...c, off: "까닭" } : c));
  expect(matchAppCommands(rows, "").at(-1)?.name).toBe("invite");
});
