import { describe, expect, it } from "vitest";
import {
  asksSecret,
  type DataModel,
  initialValue,
  inputProblem,
  inputsOf,
  inputsSentBy,
  inputText,
  looksSecret,
  resolveAction,
  sentFields,
  type StoredSurfaceComponent,
  type SurfaceInput,
  validateSurface,
  withInputs,
} from "../src/surfaces";

const path = (p: string) => ({ "@path": p });
const required = (p: string) => ({ condition: { "@call": "required", args: { value: path(p) } } });
const length = (p: string, args: object, message?: string) => ({
  condition: { "@call": "length", args: { value: path(p), ...args } },
  ...(message === undefined ? {} : { message }),
});
const numeric = (p: string, args: object) => ({
  condition: { "@call": "numeric", args: { value: path(p), ...args } },
  message: "Numeric check failed",
});
const text = (over: object = {}) => ({
  id: "memo",
  component: "TextField",
  label: "메모",
  value: path("/f/memo"),
  ...over,
});
const room = (over: object = {}) => ({
  id: "room",
  component: "ChoicePicker",
  label: "회의실",
  options: [
    { label: "A룸", value: "a" },
    { label: "B룸", value: "b" },
    { label: "C룸", value: "c" },
  ],
  value: path("/f/room"),
  ...over,
});
const when = (over: object = {}) => ({
  id: "when",
  component: "DateTimeInput",
  label: "시작",
  value: path("/f/when"),
  enableDate: true,
  enableTime: true,
  ...over,
});
const agree = (over: object = {}) => ({
  id: "agree",
  component: "CheckBox",
  label: "동의",
  value: path("/f/agree"),
  ...over,
});
const send = (context: object = { form: path("/f") }, over: object = {}) => [
  {
    id: "send",
    component: "Button",
    child: "send_text",
    action: { event: { name: "go", context } },
    ...over,
  },
  { id: "send_text", component: "Text", text: "보내기" },
];
/** 받은 부품을 한 줄로 세운 카드 */
const card = (inputs: StoredSurfaceComponent[], buttons = send(), dataModel: DataModel = {}) => ({
  dataModel,
  components: [
    {
      id: "root",
      component: "Column",
      children: [...inputs, ...buttons].filter((c) => !c.id.endsWith("_text")).map((c) => c.id),
    },
    ...inputs,
    ...buttons,
  ] as StoredSurfaceComponent[],
});
const problem = (c: object, v: unknown, data: DataModel = {}) => inputProblem(c as SurfaceInput, v, data);

describe("받을 수 있는 폼", () => {
  it("네 부품과 부모 경로 하나로 보내는 버튼을 받는다", () => {
    const s = card([
      text({ "@checks": [length("/f/memo", { max: 200 })] }),
      room({ "@checks": [required("/f/room")] }),
      when(),
      agree(),
    ]);
    expect(() => validateSurface(s)).not.toThrow();
    expect(inputsOf(s.components).map((c) => c.id)).toEqual(["memo", "room", "when", "agree"]);
  });

  it.each<[string, () => ReturnType<typeof card>, string]>([
    [
      "보내는 버튼이 없는 칸",
      () => card([text()], send({ room: path("/f/room") })),
      "`$/f/memo` 를 넣으세요",
    ],
    ["글자 그대로의 값", () => card([text({ value: "처음" })]), "`$/경로` 여야"],
    ["같은 경로", () => card([text(), room({ value: path("/f/memo") })]), "겹칩니다"],
    ["서로를 품는 경로", () => card([text({ value: path("/f") }), room()]), "겹칩니다"],
    ["데이터 전체", () => card([text({ value: path("/") })], send({ all: path("/") })), "$/이름"],
    ["값 하나 아래의 경로", () => card([text()], send(), { f: "글" }), "값 하나입니다"],
    ["비밀번호 칸", () => card([text({ variant: "obscured" })]), "variant"],
    ["같은 선택지", () => card([room({ options: [1, 2].map(() => ({ label: "A", value: "a" })) })]), "두 번"],
    ["선택지에 없는 처음 값", () => card([room()], send(), { f: { room: ["z"] } }), "처음 값"],
    ["없는 날짜", () => card([when()], send(), { f: { when: "2027-02-30T10:00" } }), "처음 값"],
    ["긴 처음 값", () => card([text()], send(), { f: { memo: "가".repeat(201) } }), "200자"],
    ["상한도 하한도 없는 length", () => card([text({ "@checks": [length("/f/memo", {})] })]), "숫자를 먼저"],
    ["객체인 하한", () => card([text({ "@checks": [length("/f/memo", { min: { min: 2 } })] })]), "min"],
    ["다른 칸을 보는 검사", () => card([text({ "@checks": [required("/f/room")] })]), "그 칸의 값만"],
    ["뒤집힌 범위", () => card([text({ "@checks": [length("/f/memo", { min: 5, max: 2 })] })]), "하한이"],
    ["칸보다 긴 length", () => card([text({ "@checks": [length("/f/memo", { max: 500 })] })]), "200 까지"],
    ["선택에 쓴 numeric", () => card([room({ "@checks": [numeric("/f/room", { min: 1 })] })]), "쓸 수 없"],
    ["`?` 를 빠뜨린 검사", () => card([text({ checks: [] })]), "checks"],
    [
      "너무 많은 칸",
      () => card(Array.from({ length: 21 }, (_, i) => text({ id: `t${i}`, value: path(`/f/t${i}`) }))),
      "20개",
    ],
  ])("%s 은 거절한다", (_name, make, message) => {
    expect(() => validateSurface(make())).toThrow(message);
  });

  it("그 버튼이 가리키는 칸만 보낸다 — 버튼의 글과 userMessage 도 본다", () => {
    const buttons = [
      ...send(
        { room: path("/f/room/0") },
        {
          action: {
            event: { name: "go", context: { room: path("/f/room/0") }, userMessage: path("/f/memo") },
          },
        },
      ),
      { id: "pay", component: "Button", child: "pay_text", action: { event: { name: "pay" } } },
      { id: "pay_text", component: "Text", text: path("/f/when") },
      { id: "cancel", component: "Button", child: "cancel_text", action: { event: { name: "no" } } },
      { id: "cancel_text", component: "Text", text: "취소" },
    ];
    const { components } = card([text(), room(), when()], buttons as never);
    const ids = (button: string) => inputsSentBy(components, button).map((c) => c.id);
    expect([ids("send"), ids("pay"), ids("cancel")]).toEqual([["memo", "room"], ["when"], []]);
  });
});

describe("값의 검사", () => {
  it("처음에는 문구 없이 앱의 글을 쓰고, 모델이 쓴 문구가 있으면 그것을 보인다", () => {
    const c = text({ "@checks": [{ ...required("/f/memo"), message: "Required check failed" }] });
    expect(problem(c, " ")).toBe("입력하세요.");
    expect(problem(text({ "@checks": [{ ...required("/f/memo"), message: "이유를 적으세요" }] }), "")).toBe(
      "이유를 적으세요",
    );
    expect(problem(c, "글")).toBeUndefined();
  });

  it.each<[string, object, unknown, string | undefined]>([
    ["빈 선택", room({ "@checks": [required("/f/room")] }), [], "선택하세요."],
    ["끈 체크", agree({ "@checks": [required("/f/agree")] }), false, "체크하세요."],
    ["비운 값은 length 를 지난다", text({ "@checks": [length("/f/memo", { min: 2 })] }), "", undefined],
    [
      "짧은 글",
      text({ "@checks": [length("/f/memo", { min: 2, max: 5 })] }),
      "가",
      "2자에서 5자까지 입력하세요.",
    ],
    ["이모지는 한 글자", text({ "@checks": [length("/f/memo", { max: 1 })] }), "🎉", undefined],
    [
      "많이 고름",
      room({ variant: "multipleSelection", "@checks": [length("/f/room", { max: 1 })] }),
      ["a", "b"],
      "1개까지 선택하세요.",
    ],
    [
      "범위 밖의 수",
      text({ "@checks": [numeric("/f/memo", { min: 1, max: 12 })] }),
      "20",
      "1에서 12 사이의 숫자를 입력하세요.",
    ],
    ["수가 아닌 글", text({ variant: "number" }), "1e5", "숫자를 입력하세요."],
    ["긴 글", text(), "가".repeat(201), "200자까지 입력하세요."],
    ["없는 선택지", room(), ["z"], "사용할 수 없는 값입니다."],
    ["하나만 고르는 칸에 둘", room(), ["a", "b"], "사용할 수 없는 값입니다."],
    ["다른 종류", text(), 3, "사용할 수 없는 값입니다."],
    ["시간대가 없는 시각", when(), "2027-01-05T14:00", "사용할 수 없는 값입니다."],
    ["없는 날", when(), "2027-02-30T14:00+09:00", "사용할 수 없는 값입니다."],
    ["맞는 시각", when(), "2027-01-05T14:00+09:00", undefined],
    ["날짜만", when({ enableTime: false }), "2027-01-05", undefined],
    ["시각만", when({ enableDate: false }), "14:00", undefined],
    [
      "이른 날",
      when({ enableTime: false, min: "2027-01-10" }),
      "2027-01-05",
      "2027년 1월 10일 (일) 이후로 선택하세요.",
    ],
    // 14:00+09:00 은 05:00Z 라 06:00Z 보다 이르다
    [
      "시간대가 다른 이른 시각",
      when({ min: "2027-01-05T06:00Z" }),
      "2027-01-05T14:00+09:00",
      "2027년 1월 5일 (화) 06:00 이후로 선택하세요.",
    ],
  ])("%s", (_name, c, v, expected) => {
    expect(problem(c, v)).toBe(expected);
  });

  it("거절하는 글에 사람이 쓴 값이 없다", () => {
    for (const [c, v] of [
      [room(), ["my-secret"]],
      [text({ variant: "number" }), "my-secret"],
      [when(), "my-secret"],
    ] as const)
      expect(problem(c, v)).not.toContain("my-secret");
  });
});

describe("보내는 값", () => {
  it("칸의 값을 얹어 동작을 계산하고, 카드의 데이터는 그대로다", () => {
    const s = card([room(), text()], send({ form: path("/f"), first: path("/f/room/0") }), { price: 3 });
    const data = withInputs(s, { room: ["b"], memo: "창가", unknown: "x" });
    const [button] = s.components.filter((c) => c.id === "send") as never as { action: never }[];
    expect(resolveAction(button!.action, data)).toMatchObject({
      context: { form: { room: ["b"], memo: "창가" }, first: "b" },
    });
    expect(s.dataModel).toEqual({ price: 3 });
  });

  it("보낸 순간의 이름과 글을 남긴다", () => {
    const { components } = card([when(), room({ variant: "multipleSelection" }), agree(), text()]);
    expect(
      sentFields(
        inputsOf(components),
        { when: "2027-01-05T14:00+09:00", room: ["a", "c"], agree: true, memo: "" },
        {},
      ),
    ).toEqual([
      { id: "when", label: "시작", text: "2027년 1월 5일 (화) 14:00", value: "2027-01-05T14:00+09:00" },
      { id: "room", label: "회의실", text: "A룸, C룸", value: ["a", "c"] },
      { id: "agree", label: "동의", text: "예", value: true },
      { id: "memo", label: "메모", text: "" },
    ]);
    expect(inputText(room() as never, ["gone"], {})).toBe("gone");
  });

  it("모델이 적기 쉬운 처음 값을 칸의 모양으로 읽는다", () => {
    const first = (c: object, v: unknown) =>
      initialValue(c as SurfaceInput, { f: { room: v, memo: v, agree: v } });
    expect(first(room(), "")).toEqual([]);
    expect(first(room(), "a")).toEqual(["a"]);
    expect(first(text({ variant: "number" }), 6)).toBe("6");
    expect(first(agree(), undefined)).toBe(false);
  });
});

describe("비밀 값", () => {
  it("칸의 이름으로 알아낸다 — 멀쩡한 말과 나눈다", () => {
    const asks = (label: string, placeholder?: string) =>
      asksSecret(text({ label, ...(placeholder ? { placeholder } : {}) }) as SurfaceInput, {});
    for (const label of [
      "비밀번호",
      "배포 토큰",
      "API 키",
      "API key",
      "인증번호",
      "GitHub token",
      "OTP",
      "카드 번호",
    ])
      expect(asks(label), label).toBe(true);
    for (const label of ["메모", "암호화 방식", "Tokenizer", "회의실", "secretary"])
      expect(asks(label), label).toBe(false);
    expect(asks("값", "password 를 적으세요")).toBe(true);
    expect(asksSecret(agree({ label: "비밀번호를 바꿨습니다" }) as SurfaceInput, {})).toBe(false);
  });

  it("널리 쓰는 비밀의 꼴을 알아낸다", () => {
    for (const v of [
      `sk-${"a1".repeat(12)}`,
      `ghp_${"a".repeat(36)}`,
      `AKIA${"A1".repeat(8)}`,
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      `키는 xoxb-${"1".repeat(12)} 입니다`,
    ])
      expect(looksSecret(v), v).toBe(true);
    for (const v of ["ask-me-later-about-this-thing", "1월 계획 회의", "sk-short", ["sk-"]])
      expect(looksSecret(v)).toBe(false);
  });
});
