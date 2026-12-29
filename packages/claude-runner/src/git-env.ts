import { ENV_ALLOWLIST } from "./drivers/claude/run";

/**
 * git 에 필요한 환경 변수만 넘긴다 — 로그인, 원격 접속, 프록시와 인증서, 사람의 git 설정. 일부만 받은 저장소는 워크트리를 만들 때도 원격에
 * 닿으므로 접속에 쓰는 것이 빠지면 지금 되던 것이 안 된다
 */
const GIT_ENV: readonly string[] = [
  ...ENV_ALLOWLIST,
  "LOGNAME",
  "LC_CTYPE",
  // ssh — 에이전트와 사람이 정한 명령
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  // 자격 증명 도우미 — 키 보관소에 닿는 자리
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "SSH_ASKPASS_REQUIRE",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "GNUPGHOME",
  "PASSWORD_STORE_DIR",
  // 프록시와 인증서
  "ALL_PROXY",
  "all_proxy",
  "GIT_PROXY_SSL_CAINFO",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "GIT_SSL_CERT",
  "GIT_SSL_KEY",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  // 설정 파일의 자리
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_EXEC_PATH",
  // 자격 증명 도우미와 필터가 보는 자리. 값이 비밀인 것(토큰)은 넘기지 않는다
  "GH_CONFIG_DIR",
  "KRB5CCNAME",
  "AWS_PROFILE",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "GIT_LFS_SKIP_SMUDGE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
];
const pick = (names: readonly string[], base: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(names.flatMap((name) => (base[name] === undefined ? [] : [[name, base[name]]])));

/** 환경 변수로 준 git 설정(`GIT_CONFIG_COUNT` 와 번호마다의 이름과 값) — safe.directory 를 이것으로 주는 곳이 있다 */
const gitConfigEnv = (base: NodeJS.ProcessEnv): Record<string, string> =>
  pick(
    Object.keys(base).filter((k) => /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(k)),
    base,
  );

/** 자격 증명을 묻느라 멈추지 않고, 사유 판정이 읽는 stderr 가 번역되지 않게 */
export const gitEnv = (base: NodeJS.ProcessEnv = process.env): Record<string, string> => ({
  ...pick(GIT_ENV, base),
  ...gitConfigEnv(base),
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
});

/** 읽기만 하는 git — 원격에 닿지 않으므로 접속에 쓰는 것도 넘기지 않는다 */
export const gitReadEnv = (base: NodeJS.ProcessEnv = process.env): Record<string, string> => ({
  ...pick(["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_EXEC_PATH"], base),
  ...gitConfigEnv(base),
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  // 아는 이름이 아니면 어떤 원격에도 닿지 않는다 — 저장소의 protocol.* 설정보다 앞선다
  GIT_ALLOW_PROTOCOL: "none",
  LC_ALL: "C",
});

/** 읽어도 되는 GitHub — github.com 과 사람이 GH_HOST 로 정한 것. 원격 주소는 저장소에서 온 값이라 아무 호스트에나 묻지 않는다 */
export const isTrustedGitHub = (host: string, base: NodeJS.ProcessEnv = process.env): boolean =>
  host === "github.com" || host === base.GH_HOST?.toLowerCase();

/** GitHub CLI — 저장소의 것을 실행하지 않는 프로그램이라 그 로그인에 쓰는 것을 넘긴다. 토큰은 그 호스트의 것만 */
export const ghEnv = (host: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> => ({
  ...pick(
    [
      ...ENV_ALLOWLIST,
      "ALL_PROXY",
      "all_proxy",
      "SSL_CERT_DIR",
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "XDG_DATA_HOME",
      "DBUS_SESSION_BUS_ADDRESS",
      "GH_CONFIG_DIR",
      ...(host === "github.com"
        ? ["GH_TOKEN", "GITHUB_TOKEN"]
        : ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]),
    ],
    base,
  ),
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_PAGER: "cat",
  NO_COLOR: "1",
});
