import { describe, expect, it } from "vitest";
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
