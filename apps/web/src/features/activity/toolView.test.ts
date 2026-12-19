import { describe, expect, it } from "vitest";
import { parseToolView, shortPath, toolLabel, toolOutcome } from "./toolView";

const PATH = "/home/me/src/dodok/auth/session.ts";
const parse = (name: string, args: unknown) => parseToolView(name, JSON.stringify(args));

describe("parseToolView", () => {
  it.each([
    [
      "Edit",
      { file_path: PATH, old_string: "a", new_string: "b" },
      { kind: "edit", path: PATH, edits: [{ before: "a", after: "b", all: false }] },
    ],
    [
      "Edit",
      { file_path: PATH, old_string: "a", new_string: "b", replace_all: true },
      { kind: "edit", path: PATH, edits: [{ before: "a", after: "b", all: true }] },
    ],
    [
      "MultiEdit",
      {
        file_path: PATH,
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d", replace_all: true },
        ],
      },
      {
        kind: "edit",
        path: PATH,
        edits: [
          { before: "a", after: "b", all: false },
          { before: "c", after: "d", all: true },
        ],
      },
    ],
    ["Write", { file_path: PATH, content: "" }, { kind: "write", path: PATH, content: "" }],
    ["Read", { file_path: PATH, offset: 10 }, { kind: "read", path: PATH }],
    ["Bash", { command: "pnpm test", timeout: 1 }, { kind: "command", command: "pnpm test" }],
    ["Grep", { pattern: "TODO", path: "src" }, { kind: "search", pattern: "TODO" }],
    ["Glob", { pattern: "**/*.ts" }, { kind: "search", pattern: "**/*.ts" }],
  ])("%s 인자를 푼다", (name, args, view) => {
    expect(parse(name, args)).toEqual(view);
  });

  it.each([
    ["인자 없음", "Edit", undefined],
    ["아직 흐르는 JSON", "Edit", `{"file_path":"${PATH}","old_str`],
    ["칸 없음", "Edit", JSON.stringify({ file_path: PATH, old_string: "a" })],
    ["칸이 글이 아님", "Edit", JSON.stringify({ file_path: PATH, old_string: 1, new_string: "b" })],
    [
      "replace_all 이 참거짓이 아님",
      "Edit",
      JSON.stringify({ file_path: PATH, old_string: "a", new_string: "b", replace_all: "true" }),
    ],
    ["수정이 하나도 없는 MultiEdit", "MultiEdit", JSON.stringify({ file_path: PATH, edits: [] })],
    ["빈 경로", "Read", JSON.stringify({ file_path: "" })],
    ["빈 명령", "Bash", JSON.stringify({ command: " \n" })],
    ["객체가 아님", "Bash", '"pnpm test"'],
    ["모르는 도구", "edit", JSON.stringify({ file_path: PATH, old_string: "a", new_string: "b" })],
    ["물려받은 속성 이름의 도구", "constructor", "{}"],
    ["이름만 같고 칸이 다른 도구", "Read", JSON.stringify({ path: PATH })],
    [
      "잘린 인자(JSON 은 성한 채)",
      "Write",
      JSON.stringify({ file_path: PATH, content: "앞 [+120 chars hidden]" }),
    ],
  ])("%s 이면 풀지 않는다", (_why, name, args) => {
    expect(parseToolView(name, args)).toBeUndefined();
  });
});

it.each([
  [PATH, "auth/session.ts"],
  // 러너는 작업 디렉터리 안의 경로를 상대 경로로 보낸다
  ["auth/session.ts", "auth/session.ts"],
  ["README.md", "README.md"],
  ["/session.ts", "session.ts"],
  ["C:\\src\\auth\\session.ts", "auth/session.ts"],
  ["/", "/"],
])("shortPath(%s) → %s", (path, short) => {
  expect(shortPath(path)).toBe(short);
});

it.each([
  ["성공", { ok: true, result: "ok" }, "done", "done"],
  ["실패", { ok: false, result: "거절됨" }, "failed", "failed"],
  ["글 없이 실패만", { ok: false }, "failed", "failed"],
  ["성공 여부 없이 결과만", { result: "" }, "done", "done"],
  ["결과 글 없이 성공만", { ok: true }, "done", "done"],
  ["둘 다 없음", {}, "running", "missing"],
] as const)("toolOutcome — %s", (_why, row, live, ended) => {
  expect(toolOutcome(row, true)).toBe(live);
  expect(toolOutcome(row, false)).toBe(ended);
});

describe("toolLabel", () => {
  const [done, running, failed, missing] = ["done", "running", "failed", "missing"] as const;
  const label = (name: string, args: unknown, outcome: Parameters<typeof toolLabel>[1] = done) => {
    const view = parse(name, args);
    if (!view) throw new Error(`${name} 을 풀지 못했다`);
    return toolLabel(view, outcome);
  };
  const edit = { file_path: PATH, old_string: "a\nb\nc\nd", new_string: "a\nB\nC\nd" };
  const content = Array.from({ length: 48 }, (_, i) => `줄 ${i}`).join("\n") + "\n";

  it.each([
    ["Edit", edit, done, "auth/session.ts 수정 +2 −2"],
    ["Edit", edit, running, "auth/session.ts 수정 중"],
    ["Edit", edit, failed, "auth/session.ts 수정 실패"],
    ["Edit", { ...edit, replace_all: true }, done, "auth/session.ts 수정 · 모두 바꿈"],
    ["Edit", { ...edit, replace_all: true }, running, "auth/session.ts 수정 중"],
    ["Edit", { ...edit, replace_all: true }, failed, "auth/session.ts 수정 실패"],
    ["Write", { file_path: PATH, content }, done, "auth/session.ts 쓰기 · 48줄"],
    ["Write", { file_path: PATH, content }, running, "auth/session.ts 쓰기 중"],
    ["Write", { file_path: PATH, content }, failed, "auth/session.ts 쓰기 실패"],
    ["Write", { file_path: "README.md", content: "줄\n".repeat(12) }, done, "README.md 쓰기 · 12줄"],
    ["Read", { file_path: PATH }, done, "auth/session.ts 읽기"],
    ["Edit", { ...edit, file_path: "auth/session.ts" }, done, "auth/session.ts 수정 +2 −2"],
    ["Edit", { ...edit, file_path: "README.md" }, failed, "README.md 수정 실패"],
    ["Read", { file_path: PATH }, running, "auth/session.ts 읽기 중"],
    ["Read", { file_path: PATH }, failed, "auth/session.ts 읽기 실패"],
    ["Edit", edit, missing, "auth/session.ts 수정 · 결과 없음"],
    ["Edit", { ...edit, replace_all: true }, missing, "auth/session.ts 수정 · 결과 없음"],
    ["Write", { file_path: PATH, content }, missing, "auth/session.ts 쓰기 · 결과 없음"],
    ["Read", { file_path: PATH }, missing, "auth/session.ts 읽기 · 결과 없음"],
    // 명령과 찾기는 상태를 글에 섞지 않는다 — 상태 원이 말한다
    ["Bash", { command: "pnpm test" }, missing, "pnpm test"],
    ["Grep", { pattern: "TODO" }, missing, '"TODO" 찾기'],
    ["Bash", { command: "pnpm test \\\n  --run" }, done, "pnpm test \\ --run"],
    ["Grep", { pattern: "TODO" }, done, '"TODO" 찾기'],
    ["Glob", { pattern: "**/*.ts" }, done, '"**/*.ts" 찾기'],
  ])("%s %j %j", (name, args, outcome, text) => {
    expect(label(name, args, outcome)).toBe(text);
  });

  it("줄을 지우기만 하거나 빈 글에 더한 수정에 없는 줄을 세지 않는다", () => {
    const of = (old_string: string, new_string: string) =>
      label("Edit", { file_path: PATH, old_string, new_string });
    expect(of("const x = 1;", "")).toBe("auth/session.ts 수정 +0 −1");
    expect(of("", "a\nb")).toBe("auth/session.ts 수정 +2 −0");
  });

  // 러너가 작업 디렉터리 밖 경로를 같은 표지로 가린다
  it("가려져 앞뒤가 같아진 수정은 줄 수를 적지 않는다 — 모두 바꾸기는 그대로", () => {
    const same = { old_string: "WORKDIR <작업 디렉터리 밖>", new_string: "WORKDIR <작업 디렉터리 밖>" };
    expect(label("Edit", { file_path: PATH, ...same })).toBe("auth/session.ts 수정");
    expect(label("MultiEdit", { file_path: PATH, edits: [same, same] })).toBe("auth/session.ts 수정");
    expect(label("MultiEdit", { file_path: PATH, edits: [same, { old_string: "a", new_string: "b" }] })).toBe(
      "auth/session.ts 수정 +1 −1",
    );
    expect(label("Edit", { file_path: PATH, ...same, replace_all: true })).toBe(
      "auth/session.ts 수정 · 모두 바꿈",
    );
  });

  it("MultiEdit 의 줄 수는 수정마다 센 것을 더한다", () => {
    const edits = [
      { old_string: "a", new_string: "b\nc" },
      { old_string: "x\ny", new_string: "x" },
    ];
    expect(label("MultiEdit", { file_path: PATH, edits })).toBe("auth/session.ts 수정 +2 −2");
  });

  it("MultiEdit 에 모두 바꾸기가 하나라도 있으면 줄 수를 적지 않는다", () => {
    const edits = [
      { old_string: "a", new_string: "b" },
      { old_string: "x", new_string: "y", replace_all: true },
    ];
    expect(label("MultiEdit", { file_path: PATH, edits })).toBe("auth/session.ts 수정 · 모두 바꿈");
  });
});
