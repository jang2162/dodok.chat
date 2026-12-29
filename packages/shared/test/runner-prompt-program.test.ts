import { describe, expect, it } from "vitest";
import { buildChannelRulesAppend } from "../src/runner";
import { CLAUDE_FRAME_INPUTS } from "./runner-prompt-frames";
import FRAMES from "./runner-prompt-frames.json";

describe("지시 틀의 프로그램 이름", () => {
  it("Claude Code 의 글은 프로그램 이름을 넣기 전과 한 글자도 다르지 않다", () => {
    expect(FRAMES).toHaveLength(CLAUDE_FRAME_INPUTS.length);
    expect(CLAUDE_FRAME_INPUTS.map((i) => buildChannelRulesAppend(i))).toEqual(FRAMES);
    expect(CLAUDE_FRAME_INPUTS.map((i) => buildChannelRulesAppend({ ...i, program: "claude" }))).toEqual(
      FRAMES,
    );
  });

  it.each([
    ["codex", "Codex"],
    ["opencode", "OpenCode"],
  ] as const)("%s 는 이름만 바뀐다", (program, name) => {
    for (const [i, input] of CLAUDE_FRAME_INPUTS.entries()) {
      const text = buildChannelRulesAppend({ ...input, program });
      expect(text).not.toContain("Claude");
      expect(text).toBe(FRAMES[i]!.replaceAll("This Claude Code session", `This ${name} session`));
    }
  });
});
