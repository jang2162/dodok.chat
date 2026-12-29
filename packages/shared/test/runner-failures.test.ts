import { expect, it } from "vitest";
import { readRunnerFailure, runnerFailureDetail, runnerFailureText } from "../src";

it("여기서 만든 글만 카드에 싣는다", () => {
  for (const text of [
    runnerFailureText("untested", "codex", "0.181.2"),
    runnerFailureText("sandbox", "codex"),
    runnerFailureText("usageLimit", "opencode"),
    runnerFailureText("untestedVersion", "opencode", "2.9.0 2.5.1 2.6.7 2.7.0"),
    runnerFailureText("answered", "opencode"),
  ])
    expect(readRunnerFailure(text, text.includes("OpenCode") ? "opencode" : "codex")).toBe(text);
  for (const text of ["", "INTERNAL", "[눌러](https://x)", `${runnerFailureText("sandbox", "codex")} @all`])
    expect(readRunnerFailure(text, "codex")).toBeUndefined();
});

it("프로그램이 낸 글은 코드로 싸서 멘션과 링크로 풀리지 않는다", () => {
  const sent = runnerFailureDetail("codex", "`@all`\n[a](b)");
  expect(readRunnerFailure(sent, "codex")).toBe("Codex가 오류로 끝났습니다: `@all [a](b)`");
  expect(readRunnerFailure(runnerFailureDetail("codex", "x".repeat(999)), "codex")!.length).toBeLessThan(330);
});
