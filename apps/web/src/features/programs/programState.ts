import {
  RUNNER_NO_DRIVER_REASON,
  RUNNER_PROGRAM_NAME,
  RunnerProgram,
  type RunnerProgramStatus,
  type SessionProgram,
} from "@dodok/shared";
import { PROGRAM_META } from "@/features/runners/programMeta";

/** 프로그램을 지금 고를 수 있는가. ok 가 아니면 창에 까닭과 할 일을 보인다 */
export type ProgramState =
  | "ok"
  | "missing"
  | "login"
  | "off"
  | "runner-outdated"
  | "outdated"
  | "unusable"
  | "disconnected";

export type ProgramRow = { program: RunnerProgram; state: ProgramState; status?: SessionProgram };

function stateOf(status: SessionProgram | undefined): ProgramState {
  // 러너는 켠 프로그램만 알린다
  if (!status) return "off";
  if (!status.available) {
    if (status.reason === RUNNER_NO_DRIVER_REASON) return "runner-outdated";
    return status.issue ?? "unusable";
  }
  return status.auth === "missing" ? "login" : "ok";
}

/** 창의 프로그램 줄 — 아직 만들지 않은 프로그램은 뺀다. 러너가 끊겼으면 지금 프로그램만 고를 수 있다 */
export function programRows(programs: readonly SessionProgram[], current: RunnerProgram): ProgramRow[] {
  return RunnerProgram.options
    .filter((program) => PROGRAM_META[program].driver || program === current)
    .map((program) => {
      if (programs.length === 0) return { program, state: program === current ? "ok" : "disconnected" };
      const status = programs.find((p) => p.program === program);
      return { program, state: stateOf(status), ...(status ? { status } : {}) };
    });
}

/** 러너의 프로그램 상태를 창이 받는 모양으로 — 세션이 없는 자리(에이전트 만들기와 설정)라 기억하는 값이 없다 */
export const asSessionPrograms = (programs: readonly RunnerProgramStatus[]): SessionProgram[] =>
  programs.map((p) => ({
    program: p.program,
    available: p.available,
    ...(p.reason === undefined ? {} : { reason: p.reason }),
    ...(p.issue === undefined ? {} : { issue: p.issue }),
    auth: p.auth,
    ...(p.login === undefined ? {} : { login: p.login }),
    ceiling: p.ceiling.maxPermissionMode,
    models: p.modelCatalog ?? p.models ?? [],
    model: null,
    effort: null,
  }));

const LOGIN: Partial<Record<RunnerProgram, { command: string; home: string }>> = {
  claude: { command: "claude auth login", home: "CLAUDE_CONFIG_DIR" },
  codex: { command: "codex login", home: "CODEX_HOME" },
};

export type BlockCopy = {
  /** 프로그램 이름 아래의 짧은 상태 */
  chip: string;
  title: string;
  /** 할 일 */
  body: string;
  command?: string;
  /** 러너가 알린 까닭 — 할 일을 고르는 데 필요할 때만 */
  detail?: string;
};

/** 고를 수 없는 까닭과 할 일. 러너가 보낸 글은 할 일을 대신하지 않고 덧붙이기만 한다 */
export function blockCopy(row: ProgramRow): BlockCopy | undefined {
  const name = RUNNER_PROGRAM_NAME[row.program];
  const detail = row.status?.reason === undefined ? {} : { detail: row.status.reason };
  switch (row.state) {
    case "ok":
      return undefined;
    case "missing":
      return {
        chip: "설치되지 않음",
        title: "이 러너에 설치되어 있지 않습니다",
        body: `러너 머신에 ${name}를 설치한 뒤 새로고침하세요.`,
      };
    case "login": {
      const how = LOGIN[row.program];
      const base = { chip: "로그인 필요", title: "로그인이 필요합니다" };
      if (!how) return { ...base, body: `러너 머신에서 ${name}에 로그인한 뒤 새로고침하세요.` };
      const run = "러너 머신에서 아래 명령을 실행한 뒤 새로고침하세요.";
      if (row.status?.login !== "dedicated") return { ...base, body: run, command: how.command };
      return {
        ...base,
        body: `${run} 폴더는 러너 설정의 programs.${row.program}.configDir입니다.`,
        command: `${how.home}=<폴더> ${how.command}`,
      };
    }
    case "off":
      return {
        chip: "꺼짐",
        title: "이 러너에서 꺼져 있습니다",
        body: "러너의 실행 설정에서 켜면 사용할 수 있습니다.",
      };
    case "runner-outdated":
      return {
        chip: "업데이트 필요",
        title: "러너가 이 프로그램을 지원하지 않습니다",
        body: "러너를 업데이트하면 사용할 수 있습니다.",
      };
    case "outdated":
      return {
        chip: "업데이트 필요",
        title: `${name}를 업데이트해야 합니다`,
        body: `러너 머신에서 ${name}를 업데이트한 뒤 새로고침하세요.`,
        ...detail,
      };
    case "unusable":
      return {
        chip: "사용할 수 없음",
        title: "이 러너에서 사용할 수 없습니다",
        body: "러너 머신에서 아래 문제를 해결한 뒤 새로고침하세요.",
        ...detail,
      };
    case "disconnected":
      return {
        chip: "확인할 수 없음",
        title: "러너가 연결되어 있지 않습니다",
        body: "러너가 연결되면 선택할 수 있습니다.",
      };
  }
}
