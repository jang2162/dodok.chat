import { describe, expect, it } from "vitest";
import { runnerFailureText } from "@dodok/shared";
import { runFailureText } from "../src/modules/board/watch";

describe("멈춘 까닭 — 러너가 거절한 실행", () => {
  it.each([
    ["path:not_found", "프로젝트 폴더가 러너에 없어 실행하지 못했습니다."],
    ["path:not_directory", "프로젝트의 위치에 폴더가 아니라 파일이 있어 실행하지 못했습니다."],
    ["path:outside_root", "프로젝트 폴더가 러너에서 허용한 루트 밖에 있어 실행하지 못했습니다."],
    ["path", "프로젝트 폴더를 사용할 수 없어 실행하지 못했습니다."],
    ["permissionMode", "러너 설정이 이 에이전트를 허용하지 않아 실행하지 못했습니다."],
  ])("%s", (message, text) => {
    expect(runFailureText({ status: "error", error: { code: "RUNNER_CEILING", message } })).toBe(text);
  });
});

it("그 실행의 프로그램으로 말하고, 러너가 거절한 까닭은 그대로 옮긴다", () => {
  const of = (code: string, message = "") =>
    runFailureText({ status: "error", program: "codex", error: { code, message } });
  expect(of("PROVIDER_AUTH")).toBe("러너의 Codex 로그인이 풀려 실행하지 못했습니다.");
  expect(of("INTERNAL", runnerFailureText("sandbox", "codex"))).toBe(
    `${runnerFailureText("sandbox", "codex")}.`,
  );
  // 새 워크트리에서 하던 일이면 폴더 탓은 워크트리로 말하고, 나머지 까닭은 그대로다
  const inTree = (code: string, message: string) =>
    runFailureText({ status: "error", program: "codex", error: { code, message } }, true);
  expect(inTree("RUNNER_CEILING", "path:tree_elsewhere")).toContain("이 일의 워크트리를 사용할 수 없어");
  expect(inTree("INTERNAL", runnerFailureText("sandbox", "codex"))).toBe(
    `${runnerFailureText("sandbox", "codex")}.`,
  );
  expect(of("INTERNAL", "모르는 글")).toBe("실행이 오류로 끝났습니다.");
});
