import { keysOf } from "../hangul";

export const APP_COMMAND_NAMES = [
  "invite",
  "todo",
  "new",
  "rename",
  "close",
  "topic",
  "model",
  "stop",
] as const;
export type AppCommandName = (typeof APP_COMMAND_NAMES)[number];

export const isAppCommandName = (name: string): name is AppCommandName =>
  (APP_COMMAND_NAMES as readonly string[]).includes(name);

export type AppCommand = {
  name: AppCommandName;
  /** 이름 뒤에 쓰는 것 */
  hint?: string;
  description: string;
  /** 한글로 찾는 말 */
  words: readonly string[];
  /** 뒤에 아무것도 없이 실행된다 — 이름을 끝까지 치고 Enter 면 바로 실행한다 */
  bare: boolean;
};

/**
 * dodok 명령(dodok 명령 설계 5.1) — 화면에 이미 있는 일만 둔다. 이름은 에이전트에게 넘기는 내장 명령과 겹치지 않게 고른다
 * (catalog.test 가 막는다. `model` 만 예외 — 러너는 받지 않고, 받는 OpenClaw 와의 DM 에는 내지 않는다)
 */
export const APP_COMMANDS: readonly AppCommand[] = [
  {
    name: "invite",
    hint: "이름",
    description: "사람이나 에이전트 초대",
    words: ["초대", "멤버", "에이전트"],
    bare: false,
  },
  {
    name: "todo",
    hint: "제목",
    description: "현황에 항목 추가",
    words: ["현황", "항목", "추가", "할일"],
    bare: false,
  },
  { name: "new", hint: "[첫 메시지]", description: "새 세션 열기", words: ["새", "세션"], bare: true },
  {
    name: "rename",
    hint: "제목",
    description: "이 세션의 이름 바꾸기",
    words: ["이름", "제목", "세션"],
    bare: false,
  },
  { name: "close", description: "이 세션 닫기", words: ["닫기", "세션"], bare: true },
  { name: "topic", hint: "주제", description: "채널 주제 변경", words: ["주제", "채널"], bare: false },
  { name: "model", description: "모델과 추론 강도 변경", words: ["모델", "추론", "강도"], bare: true },
  { name: "stop", description: "이 세션의 실행 모두 중지", words: ["중지", "멈춤", "실행"], bare: true },
];

/** 그 자리에서 고를 수 있는 명령 한 줄. `off` 가 있으면 보이기만 하고 고를 수 없다 */
export type AppCommandRow = AppCommand & { off?: string };

const JAMO = "ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔㅁㄴㅇㄹㅎㅗㅓㅏㅣㅋㅌㅊㅍㅠㅜㅡ";
const QWERTY = "qwertyuiopasdfghjklzxcvbnm";

/** 한글 자판으로 잘못 친 영어 — 「ㅑㅜㅍ」 → 「inv」. 한글이 없으면 그대로 */
const typedInHangul = (q: string): string =>
  keysOf(q)
    .map((k) => QWERTY[JAMO.indexOf(k)] ?? k)
    .join("");

const jamo = (s: string): string => keysOf(s.normalize("NFC").toLowerCase()).join("");

/** 앞부분 일치. 한글은 낱자까지 본다 — 조합 중(「초ㄷ」)에도 목록이 깜박이지 않게 */
export const startsLike = (text: string, query: string): boolean => jamo(text).startsWith(jamo(query));

/** 이름의 앞부분이나 한글로 찾기 */
export function matchAppCommands(rows: readonly AppCommandRow[], query: string): AppCommandRow[] {
  const q = query.normalize("NFC").toLowerCase();
  const by = (hit: (c: AppCommandRow) => boolean) => rows.filter(hit);
  let found = by((c) => c.name.startsWith(q) || c.words.some((w) => startsLike(w, q)));
  // 한글로 맞는 것이 있으면 한글을 친 것이다 — 「새」 는 「to」 가 아니다
  if (found.length === 0) found = by((c) => c.name.startsWith(typedInHangul(q)));
  return [...found.filter((c) => !c.off), ...found.filter((c) => c.off)];
}
