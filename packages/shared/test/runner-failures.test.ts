import { expect, it } from "vitest";
import {
  readRunnerFailure,
  RUNNER_FAILURE_DETAIL_MAX,
  type RunnerFailure,
  runnerFailureDetail,
  runnerFailureMessage,
  runnerFailureText,
} from "../src";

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

it("0.12.0 뒤에 더한 까닭은 옛 서버도 아는 머리를 붙여 보내고, 지금 서버는 떼고 보인다", () => {
  const added: [RunnerFailure, string?][] = [
    ["untestedVersion", "2.10.10 2.5.1 2.6.7 2.7.0 2.8.0"],
    ["answered"],
    ["compaction"],
  ];
  for (const [kind, version] of added) {
    const text = runnerFailureText(kind, "opencode", version);
    // 잘리면 떼어 읽지 못한다
    expect(text.length).toBeLessThanOrEqual(RUNNER_FAILURE_DETAIL_MAX);
    const sent = runnerFailureMessage(kind, "opencode", version);
    expect(sent).toBe(`OpenCode가 오류로 끝났습니다: ${text}`);
    expect(readRunnerFailure(sent, "opencode")).toBe(text);
  }
  expect(runnerFailureMessage("sandbox", "codex")).toBe(runnerFailureText("sandbox", "codex"));
});

it("프로그램이 낸 글은 코드로 싸서 멘션과 링크로 풀리지 않는다", () => {
  const sent = runnerFailureDetail("codex", "`@all`\n[a](b)");
  expect(readRunnerFailure(sent, "codex")).toBe("Codex가 오류로 끝났습니다: `@all [a](b)`");
  expect(readRunnerFailure(runnerFailureDetail("codex", "x".repeat(999)), "codex")!.length).toBeLessThan(330);
});
