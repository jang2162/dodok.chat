import { RUNNER_PROGRAM_NAME, type RunnerProgram } from "../domain";

// 러너가 실행을 거절하거나 프로그램이 실패한 까닭. 러너는 run.error 의 message 로 보내고, 서버는 여기 있는 글일 때만 채널 카드에 싣는다 —
// 옛 서버는 모르는 오류 코드의 run.error 를 버려 실행이 끝나지 않으므로 코드를 새로 만들지 않는다

const TEXT = {
  sandbox: (p: string) => `이 컴퓨터에서 ${p}의 샌드박스를 쓸 수 없어 실행하지 않았습니다`,
  leak: (p: string) => `${p}의 샌드박스가 막아야 할 것을 막지 못해 실행하지 않았습니다`,
  untested: (p: string, version: string) =>
    `${p} ${version}은(는) 저장된 허용 규칙을 막는지 확인하지 않은 버전이라 실행하지 않았습니다. 이 컴퓨터의 Codex 폴더(.codex/rules)에서 허용 규칙을 지우거나, 러너 설정의 programs.codex.configDir로 전용 로그인을 쓰세요`,
  /** version 은 지금 버전과 쓸 수 있는 버전들을 빈칸으로 이은 것 */
  untestedVersion: (p: string, version: string) => {
    const [now, ...usable] = version.split(" ");
    return `${p} ${now}은(는) 저장소의 코드가 저절로 실행되지 않는지 확인하지 않은 버전이라 실행하지 않았습니다. 쓸 수 있는 버전은 ${usable.join(", ")}입니다. 러너를 업데이트하거나, 러너 머신에서 \`opencode upgrade ${usable.at(-1)}\`을 실행하세요`;
  },
  answered: (p: string) => `러너가 아닌 다른 곳에서 ${p}의 승인 요청에 답해 실행을 중지했습니다`,
  updated: (p: string) => `실행을 준비하는 동안 ${p}가 업데이트되어 실행하지 않았습니다. 다시 실행하세요`,
  rulesSaved: (p: string) =>
    `실행을 준비하는 동안 이 컴퓨터의 ${p}에 허용 규칙이 저장되어 실행하지 않았습니다. 다시 실행하세요`,
  unavailable: (p: string) =>
    `${p}를 쓸 수 있는지 확인하지 못해 실행하지 않았습니다. 러너 상세에서 상태를 확인하세요`,
  settings: (p: string) => `${p}가 권한 설정을 그대로 적용하지 않아 실행하지 않았습니다`,
  tool: (p: string) => `금지 도구에 ${p}에 적용할 수 없는 것이 있어 실행하지 않았습니다`,
  usageLimit: (p: string) => `${p}의 사용 한도에 도달했습니다`,
  model: (p: string) => `${p}에서 이 모델을 쓸 수 없습니다. 다른 모델을 선택하세요`,
  keptModel: (p: string) =>
    `이 대화에서 사용하던 모델을 ${p}에서 더 이상 사용할 수 없어 실행하지 않았습니다. 다른 모델을 선택한 뒤 다시 실행하세요`,
  context: (p: string) => `대화가 ${p} 모델의 컨텍스트 한도를 넘었습니다. 새 세션에서 이어 가세요`,
  compaction: (p: string) =>
    `대화가 길어져 요약해야 하는데 ${p}의 모델이 요약을 만들지 못해 답하지 못했습니다. 다른 모델을 선택하거나 새 세션에서 이어 가세요`,
  overloaded: (p: string) => `${p}의 서버가 바빠 답하지 못했습니다. 잠시 뒤 다시 실행하세요`,
  command: (p: string) =>
    `${p}에서는 슬래시 명령을 쓸 수 없어 실행하지 않았습니다. 이 세션의 프로그램을 Claude Code로 변경한 뒤 다시 보내세요`,
  exited: (p: string) => `${p}가 실행 도중 종료되었습니다`,
} as const;
export type RunnerFailure = keyof typeof TEXT;

export const runnerFailureText = (kind: RunnerFailure, program: RunnerProgram, version = ""): string =>
  TEXT[kind](RUNNER_PROGRAM_NAME[program], version);

/** 프로그램이 낸 오류 글을 그대로 옮길 때의 머리. 러너가 경로와 주소를 가린 뒤 붙인다 */
const detailHead = (program: RunnerProgram): string =>
  `${RUNNER_PROGRAM_NAME[program]}가 오류로 끝났습니다: `;
export const RUNNER_FAILURE_DETAIL_MAX = 300;
export const runnerFailureDetail = (program: RunnerProgram, detail: string): string =>
  detailHead(program) + detail.replace(/\s+/g, " ").trim().slice(0, RUNNER_FAILURE_DETAIL_MAX);

/**
 * 러너가 보내는 글. 0.12.0 까지의 서버는 자기가 모르는 글이면 카드를 띄우지 않으므로, 그 뒤에 더한 까닭은 아는 머리를 붙여 보낸다 — 옛 서버는
 * 프로그램이 낸 글로 보이고, 지금 서버는 머리를 떼고 보인다. TEXT 에 새로 더하면 여기에도 더한다
 */
const WRAPPED: ReadonlySet<RunnerFailure> = new Set([
  "untestedVersion",
  "answered",
  "compaction",
  "keptModel",
]);
export const runnerFailureMessage = (kind: RunnerFailure, program: RunnerProgram, version = ""): string => {
  const text = runnerFailureText(kind, program, version);
  return WRAPPED.has(kind) ? runnerFailureDetail(program, text) : text;
};

const VERSION = /\b\d+\.\d+\.\d+\b/;

/**
 * 러너가 보낸 오류 글을 카드에 실을 글로 — 여기서 만든 글이 아니면 undefined. 프로그램이 낸 글은 링크나 멘션으로 풀리지 않게 코드로 싼다
 */
export function readRunnerFailure(message: string, program: RunnerProgram): string | undefined {
  const head = detailHead(program);
  const body = message.startsWith(head) ? message.slice(head.length) : message;
  const version = VERSION.exec(body)?.[0] ?? "";
  // 쓸 수 있는 버전의 목록은 러너가 안다 — 글에서 되읽는다
  const all = [...new Set(body.match(new RegExp(VERSION, "g")) ?? [])].join(" ");
  if (
    (Object.keys(TEXT) as RunnerFailure[]).some((k) =>
      [version, all].some((v) => runnerFailureText(k, program, v) === body),
    )
  )
    return body;
  if (!message.startsWith(head)) return undefined;
  const detail = body
    .replace(/[`\s]+/g, " ")
    .trim()
    .slice(0, RUNNER_FAILURE_DETAIL_MAX);
  return detail === "" ? undefined : `${head}\`${detail}\``;
}
