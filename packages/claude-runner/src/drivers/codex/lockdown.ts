import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { CodexTools } from "./permissions";

// 실행마다 주는 설정(실행 프로그램 스펙 4.4). 사용자의 CODEX_HOME 을 함께 쓰므로 거기 있는 설정, MCP 서버, 허용 규칙과 저장소의 `.codex`
// 가 우리 실행으로 들어온다. 여기서 끄고, 끈 것이 들었는지는 Codex 의 답으로 다시 본다(verifyThread)

/** 채널에 닿지 않거나, 사람 대신 정하거나, 샌드박스 밖에서 도는 기능 */
const FEATURES_OFF = [
  "apps",
  "artifact",
  "auth_elicitation",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "computer_use",
  "daemon_auto_start",
  "daemon_updates",
  "default_mode_request_user_input",
  "defer_async_user_messaging",
  "exec_permission_approvals",
  "external_agent_memory_import",
  "goals",
  "guardian_approval",
  "hooks",
  "image_generation",
  "in_app_browser",
  "in_app_local_automation",
  "in_app_updates",
  "memories",
  "multi_agent",
  "multi_agent_v2",
  "network_proxy",
  "plugin_sharing",
  "plugins",
  "recommended_plugins",
  "remote_plugin",
  "request_permissions_tool",
  "send_message_to_user_async",
  "shell_snapshot",
  "skill_mcp_dependency_install",
  "sleep_tool",
  "statsig_gates",
  "tool_suggest",
  "use_legacy_landlock",
  "workspace_dependencies",
];

type Config = Record<string, unknown>;

/** 비밀이 없는 설정 — 프로세스를 띄우는 인수로도 준다(자가 점검이 스레드 없이 같은 프로필을 쓴다) */
export function lockdownConfig(
  profile?: { name: string; rules: Config },
  /** 명령의 git 이 읽을 설정 파일(reads.ts) */ gitConfig?: string,
): Config {
  return {
    approvals_reviewer: "user",
    web_search: "disabled",
    notify: [],
    project_doc_max_bytes: 0,
    check_for_update_on_startup: false,
    analytics: { enabled: false },
    agents: { enabled: false },
    skills: { include_instructions: false, bundled: { enabled: false } },
    shell_environment_policy: {
      inherit: "core",
      ignore_default_excludes: false,
      ...(gitConfig === undefined ? {} : { set: { GIT_CONFIG_GLOBAL: gitConfig } }),
    },
    ...(profile ? { default_permissions: profile.name, permissions: { [profile.name]: profile.rules } } : {}),
  };
}

const toToml = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(toToml).join(",")}]`
    : typeof v === "object" && v !== null
      ? `{${Object.entries(v)
          .map(([k, x]) => `${JSON.stringify(k)}=${toToml(x)}`)
          .join(",")}}`
      : JSON.stringify(v);

/**
 * `codex app-server` 의 인수. 기능은 그 판이 아는 이름만 준다 — 모르는 이름이 하나라도 있으면 뜨지 않는다. 없는 기능은 켜져 있을 수도 없다
 */
export function appServerArgs(config: Config, known: ReadonlySet<string>, tools: CodexTools): string[] {
  const off = [...FEATURES_OFF, ...(tools.shell ? [] : ["shell_tool"])].filter((f) => known.has(f));
  return [
    "app-server",
    ...off.flatMap((f) => ["--disable", f]),
    // 붙들어 둔 셸에 글을 넣는 것도 묻는다 — 끄면 승인받은 셸로 아무 명령이나 넣는다
    ...(known.has("write_stdin_approval") ? ["--enable", "write_stdin_approval"] : []),
    ...Object.entries(config).flatMap(([k, v]) => ["-c", `${k}=${toToml(v)}`]),
  ];
}

/** `codex features list` 의 한 줄은 `이름  단계  켜짐` 이다. 없어진 것은 뺀다 */
export const parseFeatures = (output: string): Set<string> =>
  new Set(
    output.split("\n").flatMap((line) => {
      const m = /^([a-z0-9_.]+)\s{2,}(\S.*?)\s{2,}(?:true|false)\s*$/.exec(line);
      return m && m[2] !== "removed" ? [m[1]!] : [];
    }),
  );

const record = (v: unknown): Config => (typeof v === "object" && v !== null ? (v as Config) : {});

/**
 * 사용자와 저장소의 것 가운데 이름을 알아야 끌 수 있는 것 — 신뢰한 저장소, MCP 서버, 스킬. `config/read` 의 답에는 사용자의 비밀이 들 수
 * 있어 이름만 꺼내고 어디에도 적지 않는다
 */
export function namedOverrides(o: { configRead: unknown; skillsList: unknown; workdir: string }): {
  config: Config;
  /** 꺼야 하는 것 */
  mcpServers: string[];
  /** 이미 쓰는 이름 전부 */
  takenServers: string[];
} {
  const config = record(record(o.configRead).config);
  const takenServers = Object.keys(record(config.mcp_servers));
  // 저장소의 것은 신뢰를 거둬 통째로 빠진다 — 거기에 `enabled` 만 적으면 연결 방법이 없는 서버가 되어 스레드가 열리지 않는다
  const layers = record(o.configRead).layers;
  const kept = Array.isArray(layers)
    ? new Set(
        layers
          .map(record)
          .filter((l) => record(l.name).type !== "project")
          .flatMap((l) => Object.keys(record(record(l.config).mcp_servers))),
      )
    : new Set(takenServers);
  const mcpServers = takenServers.filter((name) => kept.has(name));
  const projects = [...Object.keys(record(config.projects)), o.workdir];
  const data = record(o.skillsList).data;
  const skills = (Array.isArray(data) ? data : []).flatMap((entry) => {
    const list = record(entry).skills;
    return (Array.isArray(list) ? list : []).flatMap((s) => {
      const path = record(s).path;
      return typeof path === "string" ? [path] : [];
    });
  });
  return {
    mcpServers,
    takenServers,
    config: {
      projects: Object.fromEntries(projects.map((p) => [p, { trust_level: "untrusted" }])),
      skills: {
        include_instructions: false,
        bundled: { enabled: false },
        config: skills.map((path) => ({ path, enabled: false })),
      },
    },
  };
}

/** dodok 도구의 MCP 서버 이름 — 사용자가 같은 이름을 쓰면 두 설정이 섞인다 */
export const dodokServerName = (taken: readonly string[]): string => {
  let name = "dodok";
  while (taken.includes(name)) name += "_run";
  return name;
};

const real = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

/**
 * 스레드를 연 답이 우리가 준 그대로인가. 다르면 무엇이 다른지 돌려주고 실행하지 않는다. 사용자의 `CODEX_HOME/AGENTS.md` 는 끌 길이 없어
 * 받아들인다 — 이 머신 주인의 글이고 권한을 넓히지 못한다
 */
export function verifyThread(
  answer: unknown,
  want: { workdir: string; approvalPolicy: string; profile: string | null; codexHome: string },
): string | undefined {
  const a = record(answer);
  if (a.approvalsReviewer !== "user") return "approvalsReviewer";
  if (a.approvalPolicy !== want.approvalPolicy) return "approvalPolicy";
  if (typeof a.cwd !== "string" || real(a.cwd) !== real(want.workdir)) return "cwd";
  if (want.profile === null) {
    if (record(a.sandbox).type !== "dangerFullAccess") return "sandbox";
  } else if (record(a.activePermissionProfile).id !== want.profile) return "permissions";
  const sources = Array.isArray(a.instructionSources) ? a.instructionSources : [null];
  if (sources.some((s) => typeof s !== "string" || real(dirname(s)) !== real(want.codexHome)))
    return "instructionSources";
  return undefined;
}
