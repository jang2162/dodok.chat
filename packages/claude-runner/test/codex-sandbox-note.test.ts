import { RunnerPermissionMode } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { codexMode } from "../src/drivers/codex/permissions";
import { sandboxNote } from "../src/drivers/codex/sandbox-note";

// 안내가 그 실행에서 참인지 — 모드 여섯 × 갇힘 × 도구. 갇힘은 run.ts 처럼 묻지 않는 모드면 늘 참이다
const ALL = RunnerPermissionMode.options.flatMap((name) =>
  [false, true].flatMap((saved) =>
    [
      { shell: true, edit: true },
      { shell: false, edit: true },
      { shell: true, edit: false },
    ].map((tools) => ({ name, saved, tools })),
  ),
);
const noteOf = (c: (typeof ALL)[number]) => {
  const mode = codexMode(c.name);
  return sandboxNote({ mode, confined: mode.approvalPolicy === "never" || c.saved, tools: c.tools });
};

describe("Codex 의 샌드박스 안내", () => {
  it("모드가 여섯이다 — 늘면 아래의 표도 늘린다", () => {
    expect(ALL).toHaveLength(36);
  });

  it.each(ALL)("$name, 저장된 허용 $saved, $tools", (c) => {
    const note = noteOf(c);
    const says = {
      noSandbox: note.includes("There is no sandbox"),
      escalate: note.includes("require_escalated"),
      approvalUseless: note.includes("Approval cannot open it"),
      readOnly: note.includes("Files are read-only"),
      patch: /Create and edit files with apply_patch/.test(note),
      patchFree: note.includes("usually needs no approval inside the project"),
      patchAsks: note.includes("requests approval by itself"),
    };
    const free = c.name === "bypassPermissions";
    const asks = !free && c.name !== "plan" && c.name !== "dontAsk";
    const auto = c.name === "acceptEdits" || c.name === "auto";
    expect(says).toEqual({
      noSandbox: free,
      escalate: asks && !c.saved && c.tools.shell,
      approvalUseless: !free && (!asks || c.saved) && c.tools.shell,
      readOnly: !free && !asks,
      patch: asks && c.tools.edit,
      patchFree: asks && c.tools.edit && auto,
      patchAsks: asks && c.tools.edit && !auto,
    });
    expect(note).toMatch(/replaces any earlier sandbox note/);
    // 매 실행에 붙는다
    expect(note.length).toBeLessThan(720);
  });
});
