import type { RunnerCheck } from "@/desktop/commands";

export type CheckLine = {
  key: "node" | "npm" | "claude" | "config";
  ok: boolean;
  text: string;
  /** 모자랄 때 사람이 터미널에 칠 명령(복사) — 앱은 sudo·로그인을 대신하지 않는다 */
  command?: string;
};

/** Node 하한(데스크톱 계획 Global Constraints) — 앱이 too_old 로 판정한 값과 같다 */
const NODE_MIN = 22;
const NPM_INSTALL = "npm i -g @dodok/runner";

/**
 * 점검 결과를 화면 줄 넷으로(데스크톱 스펙 6.4.1 표). Node 는 찾은 절대 경로와 판을 늘 보인다 — 방법마다 다른 node 가 잡힐 수 있다.
 * 설정 줄은 기존 러너를 덮지 않는 판단의 근거라 다른 서버·읽을 수 없음을 통과로 보지 않는다
 */
export function checkLines(check: RunnerCheck): CheckLine[] {
  return [nodeLine(check.node), npmLine(check.npm), claudeLine(check.claude), configLine(check.config)];
}

function nodeLine(node: RunnerCheck["node"]): CheckLine {
  if (node.status === "ok")
    return { key: "node", ok: true, text: `Node ${node.version ?? ""} — ${node.path ?? ""}` };
  const found =
    node.status === "too_old"
      ? `찾은 것 ${node.version ?? "판 모름"} — ${node.path ?? ""}`
      : "찾지 못했습니다";
  return { key: "node", ok: false, text: `Node ${NODE_MIN} 이상이 필요합니다 — ${found}` };
}

function npmLine(npm: RunnerCheck["npm"]): CheckLine {
  if (npm.status === "ok")
    return {
      key: "npm",
      ok: true,
      text: npm.runnerVersion
        ? `러너 ${npm.runnerVersion} 이 설치돼 있습니다 — ${npm.prefix ?? ""}`
        : `npm 전역 설치 가능 — ${npm.prefix ?? ""}`,
    };
  if (npm.status === "needs_admin")
    return {
      key: "npm",
      ok: false,
      text: `관리자 권한이 필요한 자리입니다 — ${npm.prefix ?? ""}. 터미널에서 설치한 뒤 「다시 점검」을 누르세요`,
      command: NPM_INSTALL,
    };
  return { key: "npm", ok: false, text: "npm 을 찾지 못했습니다 — Node 와 함께 설치하세요" };
}

function claudeLine(claude: RunnerCheck["claude"]): CheckLine {
  if (!claude.loggedIn)
    return {
      key: "claude",
      ok: false,
      text: "Claude 로그인이 필요합니다 — 터미널에서 claude 로 로그인한 뒤 「다시 점검」을 누르세요",
      command: "claude",
    };
  if (claude.status === "installed")
    return { key: "claude", ok: true, text: `claude ${claude.version ?? ""} — ${claude.path ?? ""}` };
  return { key: "claude", ok: true, text: "claude 설치본이 없어 러너에 든 CLI 로 돕니다" };
}

function configLine(config: RunnerCheck["config"]): CheckLine {
  switch (config.state) {
    case "absent":
      return { key: "config", ok: true, text: `새 러너 설정 — ${config.path}` };
    case "same_server":
      return config.tokenStatus === "revoked"
        ? { key: "config", ok: false, text: `${REVOKED_TOKEN} — ${config.path}` }
        : { key: "config", ok: true, text: `이 서버의 러너 — ${config.tokenLabel ?? config.path}` };
    case "other_server":
      return {
        key: "config",
        ok: false,
        text: `다른 서버(${config.serverUrl ?? "주소 모름"})의 러너 — ${config.path}`,
      };
    case "unreadable":
      return {
        key: "config",
        ok: false,
        text: `설정 파일을 읽지 못했습니다 — ${config.reason ?? config.path}`,
      };
  }
}

/**
 * 새로 연결할 수 있는가 — 설정 자리가 비었고 Node·npm 이 통과. claude 로그인은 막지 않는다(러너는 붙고, 로그인 전 런은 러너 상세의
 * 「로그인 필요」가 알린다)
 */
export function canConnect(check: RunnerCheck): boolean {
  return check.config.state === "absent" && toolsReady(check);
}

/** 러너를 설치·설정할 도구(Node·npm)가 갖춰졌는가 */
export function toolsReady(check: RunnerCheck): boolean {
  return check.node.status === "ok" && check.npm.status === "ok";
}

export const REVOKED_TOKEN = "이 컴퓨터의 러너 토큰이 폐기됐거나 이 서버에서 찾을 수 없어요";

/**
 * 이 서버의 설정인데 서버가 그 토큰을 모른다(폐기·토큰 파일 없음) — 그 설정으로는 러너가 붙지 못하니 새 토큰으로 다시 연결한다.
 * 서버가 답하지 않았을 뿐(unknown)이면 토큰이 멀쩡할 수 있어 여기에 들지 않는다
 */
export function tokenRevoked(check: RunnerCheck): boolean {
  return check.config.state === "same_server" && check.config.tokenStatus === "revoked";
}

/**
 * 기본 자리가 다른 서버의 러너일 때 새로 만들 설정 경로(데스크톱 스펙 6.4.3) — 호스트 이름의 소문자·영숫자만. 앱은 HOME 아래
 * `…/config.json` 만 받는다
 */
export function newRunnerConfigPath(hostname: string): string {
  const name = hostname.toLowerCase().replace(/[^a-z0-9]/g, "") || "this-computer";
  return `~/.dodok-runner-${name}/config.json`;
}
