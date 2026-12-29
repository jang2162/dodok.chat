import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { RunnerPermissionMode } from "@dodok/shared";

// 권한 모드를 Codex 의 말로 옮긴다(실행 프로그램 스펙 4.1·4.2). 모든 모드에서 샌드박스는 읽기 전용이다 — 쓰기를 여는 프로필을 주면 셸
// 명령까지 묻지 않고 파일을 고친다. 편집은 Codex 가 파일 변경으로 따로 묻고, 그 답을 approvals.ts 가 정한다

export type CodexMode = {
  /** null 이면 샌드박스가 없다(bypassPermissions) */
  sandbox: "read" | null;
  approvalPolicy: "never" | "on-request";
  /** 작업 디렉터리 안의 파일 변경을 묻지 않고 허용한다 */
  autoEdit: boolean;
  /** 실제로 적용한 모드 — 옮길 수 없으면 더 좁은 것 */
  effective: RunnerPermissionMode;
};

const READ_ONLY: CodexMode = {
  sandbox: "read",
  approvalPolicy: "never",
  autoEdit: false,
  effective: "plan",
};

export function codexMode(mode: RunnerPermissionMode): CodexMode {
  switch (mode) {
    case "plan":
      return READ_ONLY;
    case "dontAsk":
      return { ...READ_ONLY, effective: "dontAsk" };
    case "default":
      return { sandbox: "read", approvalPolicy: "on-request", autoEdit: false, effective: "default" };
    // Codex 의 자동 검토는 사람 대신 모델이 승인한다. 같은 것인지 확인하지 못해 한 단계 좁힌다
    case "auto":
    case "acceptEdits":
      return { sandbox: "read", approvalPolicy: "on-request", autoEdit: true, effective: "acceptEdits" };
    case "bypassPermissions":
      return { sandbox: null, approvalPolicy: "never", autoEdit: true, effective: "bypassPermissions" };
    default:
      return READ_ONLY;
  }
}

/** 명령이 읽을 수 있는 설치 폴더 — 설정과 자료(etc, var)는 뺀다 */
const TOOL_PREFIXES = ["/opt/homebrew", "/usr/local"];
const TOOL_DIRS = ["bin", "sbin", "lib", "libexec", "opt", "Cellar", "Frameworks", "include", "share"];

/**
 * 워크트리면 저장소의 `.git`(작업 디렉터리 밖에 있다) — 읽지 못하면 `git status` 도 승인을 받아야 한다. `.git` 파일은 저장소가 정하는
 * 글이라 아무 데나 가리킬 수 있다. 가리킨 쪽이 이 워크트리를 되가리킬 때만 연다
 */
export function worktreeGitDir(workdir: string): string | undefined {
  try {
    const marker = join(workdir, ".git");
    const target = /^gitdir: (.+)$/m.exec(readFileSync(marker, "utf8"))?.[1];
    if (target === undefined) return undefined;
    const own = realpathSync.native(resolve(workdir, target));
    const back = readFileSync(join(own, "gitdir"), "utf8").trim();
    if (realpathSync.native(isAbsolute(back) ? back : resolve(own, back)) !== realpathSync.native(marker))
      return undefined;
    const common = realpathSync.native(resolve(own, readFileSync(join(own, "commondir"), "utf8").trim()));
    return dirname(dirname(own)) === common ? common : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 읽기 전용 프로필의 파일 규칙. 적지 않은 자리는 막힌다(0.180.0 에서 잰 것):
 * - `deny` 가 하나도 없으면 승인한 명령은 샌드박스 밖에서 돈다. 사용자가 터미널에서 「항상 허용」 한 명령도 묻지 않고 밖에서 돈다
 * - `deny` 가 하나라도 있으면 둘 다 샌드박스 안에 남는다. 승인하면 파일은 어디든 열리지만 네트워크는 막힌다
 * 그래서 저장된 허용이 있거나 물을 일이 없는 모드면 `confine` 으로 가둔다. `:root` 는 어느 쪽에서도 `deny` 로 적지 않는다 — 승인한
 * 명령까지 막힌다
 */
export function readProfile(
  workdir: string,
  o: {
    allowOutside: boolean;
    confine: boolean;
    /** 도구가 돌려면 읽어야 하는 것(reads.ts) */ reads?: readonly string[];
  },
): Record<string, unknown> {
  const git = worktreeGitDir(workdir);
  const temp = o.confine ? "deny" : "read";
  return {
    filesystem: {
      ":minimal": "read",
      // 적지 않으면 쓸 수 있다. `:tmpdir` 는 이 실행에만 준 빈 폴더다. `/tmp` 는 다른 앱이 둔 것까지 읽힌다 — 읽기를 막는 말은 모두
      // `deny` 로 쳐서 승인한 명령까지 가둔다
      ":tmpdir": temp,
      ":slash_tmp": temp,
      ":workspace_roots": { ".": "read" },
      ...(o.allowOutside
        ? { ":root": "read" }
        : Object.fromEntries([
            ...TOOL_PREFIXES.flatMap((p) => TOOL_DIRS.map((d) => [`${p}/${d}`, "read"])),
            ...[...(git === undefined ? [] : [git]), ...(o.reads ?? [])].map((p) => [p, "read"]),
          ])),
    },
    network: { enabled: false },
  };
}

export type CodexTools = { shell: boolean; edit: boolean; disabledDodokTools: string[] };

/**
 * 「금지 도구」 는 Claude Code 의 이름이다 — Codex 의 말로 옮긴다. 옮길 수 없는 이름은 조용히 풀지 않고 돌려준다(실행을 거절한다).
 * 웹과 서브에이전트는 늘 꺼져 있다
 */
export function codexTools(
  disallowed: readonly string[],
  sandboxed: boolean,
): CodexTools | { unknown: string } {
  const tools: CodexTools = { shell: true, edit: true, disabledDodokTools: [] };
  for (const name of disallowed) {
    if (name === "Bash" || name === "BashOutput" || name === "KillShell") tools.shell = false;
    else if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(name)) {
      // 샌드박스가 없으면 파일 변경을 묻지 않아 막을 자리가 없다
      if (!sandboxed) return { unknown: name };
      tools.edit = false;
    } else if (name.startsWith("mcp__dodok__")) tools.disabledDodokTools.push(name.slice(12));
    else if (!["WebFetch", "WebSearch", "Task", "Agent", "Skill"].includes(name)) return { unknown: name };
  }
  return tools;
}
