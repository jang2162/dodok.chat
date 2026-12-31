import { join } from "node:path";
import {
  SURFACE_COMPONENT_NAMES,
  SURFACE_CREATE_EXAMPLE,
  SURFACE_FORM_EXAMPLE,
  SURFACE_CHART_EXAMPLE,
  SURFACE_MEDIA_EXAMPLE,
  inputsSentBy,
  SURFACE_LIMITS,
  SURFACE_UPDATE_EXAMPLE,
  SurfaceError,
  applySurfaceMessages,
  findButton,
  resolveAction,
  type SurfaceState,
} from "@dodok/shared";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compileCreate, compileUpdate } from "../src/modules/surfaces/express";

const ID = "srf_0198f2c4";
const design = readFileSync(
  new URL("../../../docs/superpowers/specs/2026-12-29-a2ui-design.md", import.meta.url),
  "utf8",
);
/** 설계의 예시 — 펜스에 적은 이름으로 고른다 */
const examples = (name: string): string[] =>
  [...design.matchAll(/^```\w+ (\S+)\n([\s\S]*?)^```$/gm)]
    .filter((m) => m[1] === name)
    .map((m) => m[2] ?? "");

const [deploy = "", booking = ""] = examples("express-create");
const card = (): SurfaceState => compileCreate(deploy, ID);
const update = (code: string, from: SurfaceState = card()) =>
  applySurfaceMessages(from, compileUpdate(code, ID));

/** 칸 `a` 를 보내는 카드의 나머지 줄 */
const ASK = 'root = Column([a, go])\ngo = Button(Text("보내기"), action=Event("go", {a: $/a}))';

describe("설계의 예시 — 변환기를 올려 문법이 바뀌면 여기서 걸린다", () => {
  it("5.2 의 배포 카드가 적힌 JSON 이 된다(정책은 뒤에 붙인다)", () => {
    const { createSurface } = JSON.parse(examples("a2ui-agent")[0] ?? "") as {
      createSurface: Record<string, unknown>;
    };
    const { metadata, ...want } = createSurface;
    expect(metadata).toBeDefined();
    expect(compileCreate(deploy, ID)).toEqual(want);
  });
  it("5.3 의 수정이 적힌 JSON 이 되고, 적용하면 4/8 이다", () => {
    const code = examples("express-update")[0] ?? "";
    expect(compileUpdate(code, ID)).toEqual(JSON.parse(examples("a2ui-agent-list")[0] ?? ""));
    const { surface, componentsChanged } = update(code);
    expect(surface?.dataModel).toMatchObject({ done: 4, steps: [{}, { state: "done" }, {}] });
    expect(componentsChanged).toBe(false);
  });
  it("5.6 의 예약 폼이 카드가 되고, 검사의 문구가 남는다", () => {
    const { components } = compileCreate(booking, ID);
    expect(components.find((c) => c.id === "room")?.["@checks"]).toMatchObject([
      { condition: { "@call": "required" }, message: "회의실을 선택하세요" },
    ]);
  });
});

it("카탈로그의 부품을 모두 변환한다", () => {
  const { components } = compileCreate(
    `
    root = Column([head, card, line, bar, list, pairs, hosts, chart, report, trend, name, ok, pick, when, send])
    name = TextField("이름", $/name, placeholder="홍길동", variant="longText", checks=[?required(), ?length(1, 50)])
    ok = CheckBox("동의", $/ok, checks=[?required()])
    pick = ChoicePicker("선택", ["A", "B"], $/pick, variant="multipleSelection")
    when = DateTimeInput("날짜", $/when, enableDate=true, min="2027-01-01", max="2027-12-31")
    send = Button(Text("보내기"), action=Event("go", {name: $/name, ok: $/ok, pick: $/pick, when: $/when}))
    head = Row([Text("제목", variant="caption"), go], justify="spaceBetween", align="center")
    go = Button(Text("열기"), variant="primary", action=openUrl("https://dodok.chat"))
    card = Card(Text("안"))
    line = Divider(axis="horizontal")
    bar = Progress(label="배포", value=1, max=2)
    list = Checklist([{label: "빌드", state: "done"}])
    pairs = KeyValue([{label: "버전", value: $/version}, {label: "횟수", value: 3}])
    hosts = Table("배포", ["서버", "시간"], [["서울", 1.5], ["도쿄", ""]], total=["합계", {sum: true}])
    chart = Image("artifact://a.png", "그림")
    report = File("artifact://a.pdf")
    trend = Chart("비용", "line", ["날짜", "비용"], [["2026-12-31", 1.5]], target={label: "예산", value: 2})
    $/version = "1.2"`,
    ID,
  );
  expect(new Set(components.map((c) => c.component))).toEqual(new Set(SURFACE_COMPONENT_NAMES));
  expect(components.find((c) => c.id === "go")?.action).toEqual({
    functionCall: { "@call": "openUrl", args: { url: "https://dodok.chat" } },
  });
});

it.each([
  ["태그 없음", 'root = Text("a")'],
  ["태그 있음", '<a2ui>\nroot = Text("a")\n</a2ui>'],
  ["코드 펜스", '```\nroot = Text("a")\n```'],
  ["주석과 글자 안의 태그", 'root = Text("a") // </a2ui> ((('],
])("%s", (_, code) => {
  expect(compileCreate(code, ID).components).toEqual([{ id: "root", component: "Text", text: "a" }]);
});

describe("새 카드로 받지 않는 것", () => {
  it.each([
    ["다른 카드 ID", 'surface("main")\nroot = Text("a")', "카드 ID 는 서버가 정합니다"],
    ["카드 둘", 'surface("a")\nroot = Text("a")\nsurface("b")\nroot = Text("b")', "카드 하나만"],
    ["카드와 수정", `root = Text("a")\nsurface("${ID}", update=true)\n$/a = 1`, "카드 하나만"],
    [
      "없는 부품",
      "root = Column([a])\na = Colum([])",
      "2번째 줄: `Colum` 은 없는 부품입니다. 쓸 수 있는 부품: Text, Column",
    ],
    ["없는 함수", 'root = Text(formatDate("x"))', "`formatDate` 은 없는 부품입니다"],
    [
      "없는 속성",
      'root = Text("a", size=3)',
      "`Text` 에 없는 속성입니다: size. 쓸 수 있는 속성: text, variant",
    ],
    ["빠진 속성", 'root = Progress(label="a")', "`Progress` 에 빠진 속성이 있습니다: value"],
    [
      "목록 템플릿",
      'root = Column({componentId: "b", path: "/a"})\nb = Text("x")',
      "목록 템플릿은 쓸 수 없습니다",
    ],
    ["sendDataModel", `surface("${ID}", sendDataModel=true)\nroot = Text("a")`, "sendDataModel"],
    ["확장", `surface("${ID}", extensions={x: 1})\nroot = Text("a")`, "쓸 수 없는 내용"],
    ["root 없음", 'a = Text("x")', "`root` 가 없습니다"],
    ["빈 글", " ", "`root` 가 없습니다"],
    ["카드 없애기", `deleteSurface("${ID}")`, "`root` 가 없습니다"],
    ["없는 id", "root = Column([zz])", "`zz` 가 없습니다"],
    [
      "안에 바로 쓴 버튼",
      'root = Column([Button(Text("a"), action=Event("x"))])',
      "소문자 변수에 할당하세요",
    ],
    [
      "id 로 이름 붙인 버튼",
      'root = Column([Button(Text("a"), id="go", action=Event("x"))])',
      "소문자 변수에 할당하세요",
    ],
    [
      "대문자 버튼",
      'root = Column([Go])\nGo = Button(Text("a"), action=Event("x"))',
      "소문자 변수에 할당하세요",
    ],
    ["안에 바로 쓴 입력 칸", 'root = Column([TextField("a", $/a)])', "변수에 할당하세요"],
    ["비밀번호 칸", 'root = Column([a])\na = TextField("a", $/a, variant="obscured")', "obscured"],
    [
      "`?` 를 빠뜨린 검사",
      `${ASK}\na = TextField("이름", $/a, checks=[required("필수")])`,
      "검사는 `?` 를 붙여 쓰세요",
    ],
    [
      "문구를 앞에 쓴 검사",
      `${ASK}\na = TextField("이름", $/a, checks=[?length("2~5자", 2, 5)])`,
      '?length(2, 5, "문구")',
    ],
    ["객체로 쓴 하한", `${ASK}\na = TextField("이름", $/a, checks=[?length({min: 2, max: 5})])`, "min"],
    [
      "이름 붙인 검사 인자",
      `${ASK}\na = TextField("이름", $/a, checks=[?length(min=2, max=5)])`,
      "검사의 인자는 이름 없이",
    ],
    ["보내지 않는 칸", 'root = Column([a])\na = TextField("이름", $/a)', "보내는 버튼이 없습니다"],
    ["문법", 'root = Column([a)\na = Text("x")', "1번째 줄의 문법이 틀렸습니다"],
    [
      "위험한 주소",
      'root = Column([b])\nb = Button(Text("a"), action=openUrl("javascript:alert(1)"))',
      "https://",
    ],
    ["위험한 이름", 'root = Text("a")\n$/a = {__proto__: 1}', "__proto__"],
  ])("%s", (_, code, message) => {
    expect(() => compileCreate(code, ID)).toThrow(SurfaceError);
    expect(() => compileCreate(code, ID)).toThrow(message);
  });
});

describe("변환기가 오류 없이 버리는 줄도 거절한다", () => {
  it.each([
    ["머리말", '여기 카드입니다\nroot = Text("a")', "할당이 아닌 글"],
    ["= 빠뜨림", 'root = Text("a")\n$/done 4', "할당이 아닌 글"],
    ["닫지 않은 글자", 'root = Column([a])\na = Text("x")\nb = Text("열린\n$/x = 1', "문법이 틀렸습니다"],
    ["할당하지 않은 부품", 'root = Text("a")\nText("b")', "할당이 아닌 글"],
    ["닫은 태그 뒤의 글", 'root = Text("a")\n</a2ui>\n$/x = 1', "처음과 끝에만"],
    ["범위를 넘는 숫자", 'root = Text("a")\n$/x = 1e999', "숫자가 너무 큽니다"],
    ["깊은 중첩", `root = Text("a")\n$/x = ${"[".repeat(2000)}${"]".repeat(2000)}`, "괄호가 너무 깊습니다"],
  ])("%s", (_, code, message) => {
    expect(() => compileCreate(code, ID)).toThrow(message);
  });
});

describe("큰 글과 부풀리는 글", () => {
  it("16KB 를 넘으면 변환하지 않는다", () => {
    const pad = (n: number) => `root = Text("a")\n#${"x".repeat(n)}`;
    const room = SURFACE_LIMITS.expressBytes - pad(0).length;
    expect(compileCreate(pad(room), ID).components).toHaveLength(1);
    expect(() => compileCreate(pad(room + 1), ID)).toThrow("16KB까지");
  });

  it.each(["(", "[", "{a:", "Column([", "Text(", "a=", '"', "$/", "?a(", "a ", '"""', "/*", "a=[{b:("])(
    "`%s` 로 채운 16KB 가 SurfaceError 로 끝난다",
    (s) => {
      const code = s.repeat(Math.floor(SURFACE_LIMITS.expressBytes / s.length));
      expect(() => compileCreate(code, ID)).toThrow(SurfaceError);
      expect(() => compileCreate(`root = ${code}`.slice(0, SURFACE_LIMITS.expressBytes), ID)).toThrow(
        SurfaceError,
      );
    },
  );

  // 막지 않으면 이 시험은 실패하는 대신 메모리를 다 쓰고 죽는다
  it.each([
    ["배열", (a: string) => `[${a}, ${a}]`],
    ["객체", (a: string) => `{x: ${a}, y: ${a}}`],
    ["동작", (a: string) => `Event("e", {x: ${a}, y: ${a}})`],
  ])("변수를 두 배씩 겹친 글은 펼치기 전에 거절한다 — %s", (_, twice) => {
    const lines = Array.from({ length: 40 }, (_, i) => `v${i} = ${twice(`v${i + 1}`)}`);
    const code = [...lines, "v40 = 1", "$/a = v0", 'root = Text("a")'].join("\n");
    expect(() => compileCreate(code, ID)).toThrow("카드가 너무 큽니다");
    expect(() => compileUpdate(code.replace(/root.*/, ""), ID)).toThrow("카드가 너무 큽니다");
  });

  it("긴 글자를 여러 번 쓰거나 먼 배열 칸을 채우는 글도 거절한다", () => {
    const repeat = `s = "${"x".repeat(8000)}"\n$/a = [${"s,".repeat(3000)}]\nroot = Text("a")`;
    expect(() => compileCreate(repeat, ID)).toThrow("카드가 너무 큽니다");
    const far = Array.from({ length: 500 }, (_, i) => `$/a${i}/9999 = 1`).join("\n");
    expect(() => compileCreate(`${far}\nroot = Text("a")`, ID)).toThrow("카드가 너무 큽니다");
  });

  it("변수를 돌려 가리키거나 길게 이으면 거절한다", () => {
    expect(() => compileCreate('a = [b]\nb = [a]\n$/x = a\nroot = Text("a")', ID)).toThrow(SurfaceError);
    const chain = Array.from({ length: 900 }, (_, i) => `v${i}=[v${i + 1}]`).join("\n");
    expect(() => compileCreate(`${chain}\nv900=1\n$/a=v0\nroot=Text("a")`, ID)).toThrow(SurfaceError);
  });

  it("보통의 변수는 그대로 쓴다", () => {
    const { components, dataModel } = compileCreate(
      'total = 8\nitems = [bar]\nroot = Column(items)\nbar = Progress(label="a", value=$/n, max=total)\n$/n = total',
      ID,
    );
    expect(components.find((c) => c.id === "bar")).toMatchObject({ max: 8 });
    expect(dataModel).toEqual({ n: 8 });
  });
});

describe("고치기", () => {
  it("부품을 바꾸면 그 변수만 다시 쓴다", () => {
    const { surface, componentsChanged } = update('stop = Button(Text("다시"), action=Event("retry"))');
    expect(componentsChanged).toBe(true);
    expect(surface?.components).toHaveLength(5);
    expect(surface?.components.find((c) => c.id === "stop")).toEqual({
      id: "stop",
      component: "Button",
      child: "stop_child",
      action: { event: { name: "retry" } },
    });
  });

  it("root 를 바꾸려면 surface(…, update=true) — 뺀 부품은 사라진다", () => {
    const code = "root = Column([bar, steps])";
    expect(() => update(code)).toThrow(`surface("${ID}", update=true)`);
    const { surface } = update(`surface("${ID}", update=true)\n${code}\n$/done = 8`);
    expect(surface?.components.map((c) => c.id)).toEqual(["root", "bar", "steps"]);
    expect(surface?.dataModel.done).toBe(8);
  });

  it("카드를 없앤다. 다른 카드를 가리키면 거절", () => {
    expect(update(`deleteSurface("${ID}")`).surface).toBeNull();
    expect(() => update('deleteSurface("srf_other")')).toThrow("고치려는 카드가 아닙니다");
    expect(() => update('surface("srf_other", update=true)\n$/done = 1')).toThrow("고치려는 카드가 아닙니다");
  });

  it.each([
    ["빈 글", "", "`root` 가 없습니다"],
    ["위험한 경로", "$/__proto__/x = 1", "쓸 수 없는 경로"],
    ["배열을 건너뜀", '$/steps/9/state = "done"', "항목이 3개뿐입니다"],
    ["모르는 상태", '$/steps/1/state = "ok"', "pending, running, done, failed"],
    ["둘째 줄이 틀림", "$/done = 4\n$/steps/x = 1", "배열 번호여야 합니다"],
    [
      "안에 바로 쓴 버튼",
      `surface("${ID}", update=true)\nroot = Column([bar, steps, Button(Text("a"), action=Event("x"))])`,
      "소문자 변수에",
    ],
    ["함수 부르기", 'openUrl("https://dodok.chat")', "할당이 아닌 글"],
  ])("거절: %s", (_, code, message) => {
    expect(() => update(code)).toThrow(SurfaceError);
    expect(() => update(code)).toThrow(message);
  });

  it("null 은 값을 지운다", () => {
    expect(update("$/total = null").surface?.dataModel).not.toHaveProperty("total");
  });
});

it("도구 설명의 예시를 그대로 쓰면 카드가 되고 고쳐진다", () => {
  const card = compileCreate(SURFACE_CREATE_EXAMPLE, "srf_x");
  const { surface } = applySurfaceMessages(
    { surfaceId: "srf_x", components: card.components, dataModel: card.dataModel },
    compileUpdate(SURFACE_UPDATE_EXAMPLE, "srf_x"),
  );
  expect(surface?.dataModel).toMatchObject({ done: 4, steps: [{ state: "done" }, { state: "done" }] });
  const stop = findButton(surface!, "stop")!;
  expect(resolveAction(stop.action, surface!.dataModel)).toMatchObject({ context: { version: "1.4.2" } });
});

it("에이전트 안내의 예시를 그대로 쓰면 카드가 되고 고쳐진다", () => {
  const guide = readFileSync(join(import.meta.dirname, "../../../docs/guides/agent-guide.md"), "utf8");
  const examples = (kind: string) =>
    [...guide.matchAll(new RegExp(`^\`\`\`text a2ui-express-${kind}\\n([\\s\\S]*?)^\`\`\`$`, "gm"))].map(
      (m) => m[1]!,
    );
  const [create, ...others] = examples("create");
  const updates = examples("update");
  const forms = examples("form");
  expect([others.length, updates.length, forms.length]).toEqual([0, 1, 1]);
  expect(forms[0]!.trim()).toBe(SURFACE_FORM_EXAMPLE);
  expect(compileCreate(forms[0]!, "srf_x").components.length).toBeGreaterThan(5);
  const media = examples("media").map((code) =>
    compileCreate(code, "srf_x").components.map((c) => c.component),
  );
  expect(media).toEqual([expect.arrayContaining(["Table", "Chart", "Image", "File"])]);
  const card = compileCreate(create!, "srf_x");
  const { surface } = applySurfaceMessages(
    { surfaceId: "srf_x", components: card.components, dataModel: card.dataModel },
    compileUpdate(updates[0]!, "srf_x"),
  );
  expect(surface?.dataModel).toMatchObject({ done: 8, steps: [{ state: "done" }, { state: "done" }] });
});

describe("입력 폼", () => {
  it("대문자 변수의 칸과 글만 적은 선택지를 받고, 검사를 상한까지 옮긴다", () => {
    const { components } = compileCreate(
      `root = Column([teamRoom, people, go])
teamRoom = ChoicePicker("회의실", ["A룸", "B룸"], $/f/room, checks=[?required()])
people = TextField("인원", $/f/people, variant="number", checks=[?required(), ?numeric(1, 12), ?length(_, 3, "세 자리까지")])
go = Button(Text("예약"), action=Event("book", {form: $/f}))`,
      ID,
    );
    const at = (id: string) => components.find((c) => c.id === id);
    expect(at("teamRoom")).toMatchObject({
      options: [
        { label: "A룸", value: "A룸" },
        { label: "B룸", value: "B룸" },
      ],
    });
    expect(at("people")?.["@checks"]).toMatchObject([
      { condition: { "@call": "required" } },
      { condition: { "@call": "numeric", args: { min: 1, max: 12 } } },
      { condition: { "@call": "length", args: { max: 3 } }, message: "세 자리까지" },
    ]);
  });

  it("도구 설명의 폼 예시를 그대로 쓰면 카드가 된다", () => {
    const { components } = compileCreate(SURFACE_FORM_EXAMPLE, ID);
    expect(inputsSentBy(components, "send").map((c) => c.id)).toEqual(["when", "room", "people", "memo"]);
  });
});

describe("표와 첨부", () => {
  it("도구 설명의 예시를 그대로 쓰면 카드가 되고, 다음 번호로 줄이 늘어난다", () => {
    const card = compileCreate(SURFACE_MEDIA_EXAMPLE, "srf_x");
    const { surface } = applySurfaceMessages(
      { surfaceId: "srf_x", components: card.components, dataModel: card.dataModel },
      compileUpdate(
        `$/rows/1/1 = {state: "done"}\n$/rows/2 = ["도쿄 2", {state: "pending"}, "", ""]`,
        "srf_x",
      ),
    );
    expect(surface?.dataModel.rows).toMatchObject([
      { 0: "서울 1" },
      { 1: { state: "done" } },
      { 0: "도쿄 2" },
    ]);
  });

  it("도구 설명의 차트 예시를 그대로 쓰면 카드가 된다", () => {
    const { components } = compileCreate(SURFACE_CHART_EXAMPLE, ID);
    expect(components).toMatchObject([{ component: "Chart", type: "bar", target: { value: 15 } }]);
  });

  it("한글이 든 100행 8열이 Express 글과 카드의 상한 안이다", () => {
    const row = [
      "배포 서버 이미지 만들기",
      "완료",
      "2027-01-04 10:12",
      "맥북매니저",
      "3분 12초",
      "1.4.2",
      "main",
      "확인할 것 없음",
    ];
    const rows = Array(100).fill(JSON.stringify(row)).join(",\n");
    const code = `$/r = [${rows}]\nroot = Table("기록", ${JSON.stringify(row)}, $/r)`;
    expect(compileCreate(code, ID).dataModel.r).toHaveLength(100);
  });
});
