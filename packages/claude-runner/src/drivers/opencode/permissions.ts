import type { RunnerPermissionMode } from "@dodok/shared";

// 권한 모드를 OpenCode 의 규칙으로 옮긴다(실행 프로그램 스펙 4.1·15장). 규칙은 뒤의 것이 이긴다. 먼저 모두 막고 아는 것만 연다 — 새 판이
// 도구를 더해도 저절로 열리지 않는다. 읽기도 `allow` 가 아니라 `ask` 다: OpenCode 는 폴더 안의 링크가 밖을 가리키는지 보지 않아,
// approvals.ts 가 링크를 풀어 보고 대신 답한다

export type Effect = "allow" | "ask" | "deny";
export type Rule = { action: string; resource: string; effect: Effect };

/** 우리만 쓰는 이름 — 끊긴 세션은 사람의 OpenCode 서비스가 이어서 실행하는데, 그쪽 설정에 없는 이름이면 이어 가지 못한다 */
export const AGENT = "dodok-runner";
export const HELPER = "dodok-runner-helper";
/** OpenCode 가 처음부터 갖고 있는 것 — 서브에이전트로 쓰면 위의 이유로 사람의 권한으로 이어서 실행된다 */
export const BUILTIN_AGENTS = ["build", "plan", "general", "explore"];

export const DODOK_SERVER = "dodok";

export type OpenCodeMode = {
  shell: Effect;
  edit: Effect;
  read: Effect;
  /** 작업 디렉터리 안의 파일 변경을 묻지 않고 허용한다 */
  autoEdit: boolean;
  /** 실제로 적용한 모드 — 옮길 수 없으면 더 좁은 것 */
  effective: RunnerPermissionMode;
};

const READ_ONLY: OpenCodeMode = {
  shell: "deny",
  edit: "deny",
  read: "ask",
  autoEdit: false,
  effective: "plan",
};

export function openCodeMode(mode: RunnerPermissionMode): OpenCodeMode {
  switch (mode) {
    case "plan":
      return READ_ONLY;
    case "dontAsk":
      return { ...READ_ONLY, effective: "dontAsk" };
    case "default":
      return { shell: "ask", edit: "ask", read: "ask", autoEdit: false, effective: "default" };
    // 같은 기능이 없다
    case "auto":
    case "acceptEdits":
      return { shell: "ask", edit: "ask", read: "ask", autoEdit: true, effective: "acceptEdits" };
    case "bypassPermissions":
      return { shell: "allow", edit: "allow", read: "allow", autoEdit: true, effective: "bypassPermissions" };
    default:
      return READ_ONLY;
  }
}

/** 막을 동작의 이름. 웹과 스킬은 늘 막혀 있어 적을 것이 없다 */
const TOOL_ACTIONS: Record<string, string[]> = {
  Bash: ["shell"],
  BashOutput: ["shell"],
  KillShell: ["shell"],
  Edit: ["edit"],
  Write: ["edit"],
  MultiEdit: ["edit"],
  NotebookEdit: ["edit"],
  Read: ["read"],
  Glob: ["glob"],
  Grep: ["grep"],
  Task: ["subagent"],
  Agent: ["subagent"],
  WebFetch: [],
  WebSearch: [],
  Skill: [],
};

/** 「금지 도구」 는 Claude Code 의 이름이다. 옮길 수 없는 이름은 조용히 풀지 않고 돌려준다(실행을 거절한다) */
export function deniedActions(disallowed: readonly string[]): { actions: string[] } | { unknown: string } {
  const actions = new Set<string>();
  for (const name of disallowed) {
    if (/^mcp__dodok__[\w-]+$/.test(name)) actions.add(`${DODOK_SERVER}_${name.slice(12)}`);
    else if (Object.hasOwn(TOOL_ACTIONS, name)) for (const action of TOOL_ACTIONS[name]!) actions.add(action);
    else return { unknown: name };
  }
  return { actions: [...actions] };
}

const rule = (action: string, effect: Effect, resource = "*"): Rule => ({ action, resource, effect });

export function openCodeRules(o: {
  mode: OpenCodeMode;
  denied: readonly string[];
  allowOutside: boolean;
  /** 이 세션의 첨부 폴더 — 읽기는 approvals.ts 가 링크를 풀어 본다 */
  files?: string;
}): Rule[] {
  const { mode } = o;
  // 셸은 밖을 만지는 명령도 카드로 묻는다. 읽기만 하는 모드에서는 물을 것이 없다
  const outside: Effect =
    mode.shell === "allow" ? "allow" : o.allowOutside || mode.shell === "ask" ? "ask" : "deny";
  return [
    rule("*", "deny"),
    ...["read", "glob", "grep"].map((action) => rule(action, mode.read)),
    rule("external_directory", outside),
    ...(o.files === undefined ? [] : [rule("external_directory", "allow", `${o.files}/*`)]),
    rule("edit", mode.edit),
    rule("shell", mode.shell),
    rule("subagent", "allow", HELPER),
    // 쓰기는 서버의 확인 카드가 묻는다
    rule(`${DODOK_SERVER}_*`, "allow"),
    ...o.denied.map((action) => rule(action, "deny")),
  ];
}
