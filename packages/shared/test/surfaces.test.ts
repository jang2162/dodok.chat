import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { OutboundMessage } from "../src/bridge";
import { Message } from "../src/domain";
import { RUNNER_POST_ID_PREFIX, RunnerOutboundPost } from "../src/runner";
import {
  actionFits,
  applySurfaceMessages,
  BUTTON_ID_MESSAGE,
  CATALOG_ID,
  CreateSurfaceMessage,
  type DataModel,
  findButton,
  fitsJson,
  isSafeUrl,
  MessageSurface,
  readComponent,
  readPointer,
  resolveAction,
  resolveValue,
  sameJson,
  type StoredSurfaceComponent,
  SURFACE_LIMITS,
  SURFACE_POLICY_KEY,
  surfaceCatalogJson,
  SurfaceAction,
  SurfaceError,
  type SurfaceState,
  SurfaceUpdateMessage,
  utf8Bytes,
  validateSurface,
} from "../src/surfaces";
import agentToRenderer from "./fixtures/a2ui-1.0/agent_to_renderer.json";
import agentToRendererList from "./fixtures/a2ui-1.0/agent_to_renderer_list.json";
import catalogDefinition from "./fixtures/a2ui-1.0/catalog_definition.json";
import commonTypes from "./fixtures/a2ui-1.0/common_types.json";
import rendererToAgent from "./fixtures/a2ui-1.0/renderer_to_agent.json";

// shared 는 Node 타입이 없다 — node:fs 대신 Vite 의 `?raw` 로 읽는다(agent-guide-examples.test.ts 와 같다)
const REPO_ROOT = decodeURIComponent(
  (import.meta as ImportMeta & { url: string }).url.replace(/^file:\/\//, ""),
).replace(/packages\/shared\/test\/[^/]+$/, "");
const DESIGN = `${REPO_ROOT}docs/superpowers/specs/2026-12-29-a2ui-design.md`;
const { default: design } = (await import(/* @vite-ignore */ `${DESIGN}?raw`)) as { default: string };

/** 설계의 예시 — 펜스에 적은 이름으로 고른다 */
const examples = (name: string): unknown[] =>
  [...design.matchAll(/^```json (\S+)\n([\s\S]*?)^```$/gm)]
    .filter((m) => m[1] === name)
    .map((m) => JSON.parse(m[2] ?? "") as unknown);

const ajv = new Ajv2020({ strict: false, validateFormats: false });
for (const schema of [commonTypes, agentToRenderer, agentToRendererList, rendererToAgent, catalogDefinition])
  ajv.addSchema(schema);
const official = (schema: { $id: string }, value: unknown) => {
  const check = ajv.getSchema(schema.$id);
  if (!check) throw new Error(schema.$id);
  return check(value) ? null : check.errors;
};

const text = (id: string, value: unknown = id): StoredSurfaceComponent => ({
  id,
  component: "Text",
  text: value,
});
const column = (id: string, children: unknown): StoredSurfaceComponent => ({
  id,
  component: "Column",
  children,
});
const button = (id: string, action: unknown = { event: { name: "go" } }): StoredSurfaceComponent[] => [
  { id, component: "Button", child: `${id}_child`, action },
  text(`${id}_child`),
];
const list = (component: string, items: unknown) => [
  column("root", ["list"]),
  { id: "list", component, items },
];

const check = (components: StoredSurfaceComponent[], dataModel: DataModel = {}) =>
  validateSurface({ components, dataModel });
const state = (components: StoredSurfaceComponent[], dataModel: DataModel = {}): SurfaceState => ({
  surfaceId: "srf_1",
  components,
  dataModel,
});
const data = (path: string, value: unknown): SurfaceUpdateMessage =>
  SurfaceUpdateMessage.parse({ version: "1.0", updateDataModel: { surfaceId: "srf_1", path, value } });
const parts = (...components: StoredSurfaceComponent[]): SurfaceUpdateMessage =>
  SurfaceUpdateMessage.parse({ version: "1.0", updateComponents: { surfaceId: "srf_1", components } });
const dataAfter = (before: DataModel, ...messages: SurfaceUpdateMessage[]) =>
  applySurfaceMessages(state([text("root")], before), messages).surface?.dataModel;

describe("설계의 예시", () => {
  const [created] = examples("a2ui-agent") as [
    { version: string; createSurface: SurfaceState & { metadata?: unknown; catalogId: string } },
  ];
  const [updates] = examples("a2ui-agent-list") as [unknown[]];
  const [action] = examples("a2ui-renderer");

  it("공식 스키마를 통과한다", () => {
    expect(official(agentToRenderer, created)).toBeNull();
    expect(official(agentToRendererList, updates)).toBeNull();
    expect(official(rendererToAgent, action)).toBeNull();
    // 대조가 정말 도는지 — 규격에 없는 칸은 걸린다
    expect(official(agentToRenderer, { ...created, extra: 1 })).not.toBeNull();
  });

  it("카드와 수정이 우리 스키마도 통과하고, 고치면 4/8 이다", () => {
    const { metadata: _, ...createSurface } = created.createSurface;
    const card = CreateSurfaceMessage.parse({ version: created.version, createSurface }).createSurface;
    expect(card.catalogId).toBe(CATALOG_ID);
    validateSurface(card);
    const messages = updates.map((m) => SurfaceUpdateMessage.parse(m));
    const { surface, componentsChanged } = applySurfaceMessages(card, messages);
    expect(componentsChanged).toBe(false);
    expect(surface?.dataModel).toMatchObject({ done: 4, total: 8, steps: [{}, { state: "done" }, {}] });
    // 받은 카드는 그대로다
    expect(card.dataModel).toMatchObject({ done: 3, steps: [{}, { state: "running" }, {}] });
  });

  it("카탈로그 JSON 이 공식 정의를 통과한다", () => {
    expect(official(catalogDefinition, surfaceCatalogJson())).toBeNull();
  });
});

describe("상한 — 경계는 되고 하나 넘으면 거절한다", () => {
  const N = SURFACE_LIMITS;
  it("부품 100개", () => {
    const many = (n: number) => {
      const ids = Array.from({ length: n - 1 }, (_, i) => `t${i}`);
      return [column("root", ids), ...ids.map((id) => text(id))];
    };
    check(many(N.components));
    expect(() => check(many(N.components + 1))).toThrow("부품은 100개까지입니다");
  });

  it("깊이 10", () => {
    const deep = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        i === n - 1 ? text(i === 0 ? "root" : `c${i}`) : column(i === 0 ? "root" : `c${i}`, [`c${i + 1}`]),
      );
    check(deep(N.depth));
    expect(() => check(deep(N.depth + 1))).toThrow("부품은 10단계까지 겹칠 수 있습니다");
  });

  it("부품과 데이터를 합쳐 32KB — 글자 수가 아니라 바이트로 잰다", () => {
    const size = (dataModel: DataModel) => utf8Bytes(JSON.stringify([[text("root")], dataModel]));
    const fill = N.bytes - size({ a: "" });
    check([text("root")], { a: "x".repeat(fill) });
    expect(() => check([text("root")], { a: "x".repeat(fill + 1) })).toThrow("카드가 너무 큽니다");
    expect(() => check([text("root")], { a: "가".repeat(Math.ceil(fill / 2)) })).toThrow(
      "카드가 너무 큽니다",
    );
  });

  it.each(["Checklist", "KeyValue"])("%s 항목 50개 — 데이터에서 온 것도 센다", (component) => {
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ label: `${i}`, state: "done", value: i }));
    check(list(component, items(N.items)));
    check(list(component, { "@path": "/a" }), { a: items(N.items) });
    expect(() => check(list(component, items(N.items + 1)))).toThrow("50개까지");
    expect(() => check(list(component, { "@path": "/a" }), { a: items(N.items + 1) })).toThrow("50개까지");
  });

  it("한 번에 고치는 메시지 20개", () => {
    const updates = (n: number) => Array.from({ length: n }, (_, i) => data(`/k${i}`, i));
    expect(Object.keys(dataAfter({}, ...updates(N.updates)) ?? {})).toHaveLength(N.updates);
    expect(() => dataAfter({}, ...updates(N.updates + 1))).toThrow("한 번에 20개까지");
    expect(() => dataAfter({})).toThrow("고칠 것이 없습니다");
  });

  it("Express 글 16KB", () => {
    const send = (code: string) =>
      OutboundMessage.shape.surface.safeParse({ format: "express", code }).success;
    expect(send("x".repeat(N.expressBytes))).toBe(true);
    expect(send("x".repeat(N.expressBytes + 1))).toBe(false);
    expect(send("가".repeat(N.expressBytes / 3 + 1))).toBe(false);
  });

  it("부품 id 200자, 데이터의 중첩 50단계", () => {
    const id = (n: number) => "a".repeat(n);
    check([column("root", [id(200)]), text(id(200))]);
    expect(() => check([column("root", [id(201)]), text(id(201))])).toThrow(SurfaceError);
    const nest = (n: number): unknown => (n === 0 ? 1 : [nest(n - 1)]);
    check([text("root")], { a: nest(N.nesting - 1) });
    expect(() => check([text("root")], { a: nest(N.nesting) })).toThrow("너무 깊습니다");
  });
});

describe("같은 데이터를 여러 번 가리켜 부풀리기", () => {
  const big = { "@path": "/big" };
  const model = { big: "가".repeat(5000) };
  it("버튼이 보내는 값은 8KB까지 — context 와 userMessage 를 합쳐서", () => {
    const send = (context: object, userMessage?: unknown) => [
      column("root", ["b"]),
      ...button("b", { event: { name: "x", context, ...(userMessage ? { userMessage } : {}) } }),
    ];
    const at = (n: number) => ({ v: "x".repeat(n) });
    const path = { v: { "@path": "/v" } };
    // `["",{"v":"…"}]` 에서 값이 아닌 글자는 13바이트
    const room = SURFACE_LIMITS.actionBytes - 13;
    check(send(path), at(room));
    expect(() => check(send(path), at(room + 1))).toThrow("`b` 가 보내는 값이 너무 큽니다(최대 8KB)");
    expect(() => check(send({}, { "@path": "/v" }), at(SURFACE_LIMITS.actionBytes))).toThrow(
      "보내는 값이 너무 큽니다",
    );
  });
  it("경로 500개가 12KB 를 가리켜도 곧바로 거절한다", () => {
    const context = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, big]));
    const card = [column("root", ["b"]), ...button("b", { event: { name: "x", context } })];
    expect(() => check(card, { big: "x".repeat(12_000) })).toThrow("너무 여러 번 가리킵니다");
  });
  it("Text 의 글과 Checklist·KeyValue 의 항목도 펼친 크기로 본다", () => {
    const ids = ["a", "b", "c"];
    expect(() => check([column("root", ids), ...ids.map((id) => text(id, big))], model)).toThrow(
      "너무 여러 번",
    );
    check([column("root", ["a", "b"]), text("a", big), text("b", big)], model);
    const items = [1, 2, 3].map(() => ({ label: big, state: "done", value: big }));
    for (const name of ["Checklist", "KeyValue"])
      expect(() => check(list(name, items), model)).toThrow("너무 여러 번");
  });
  it("fitsJson 은 JSON 의 크기를 정확히 세고, 깊은 값은 거절한다", () => {
    for (const v of [{ a: [1, "가\n", null, true], 'b"': {} }, [], "x", 12.5, [[["y"]]]]) {
      const size = utf8Bytes(JSON.stringify(v));
      expect(fitsJson(v, size - 1)).toBe(false);
      expect(fitsJson(v, size)).toBe(true);
    }
    let deep: unknown = 1;
    for (let i = 0; i < 5000; i++) deep = [deep];
    expect(fitsJson(deep, 1e9)).toBe(false);
  });
  it("누를 때도 같은 상한을 쓰고, 웹이 보낸 값의 크기를 막는다", () => {
    expect(actionFits({ kind: "event", name: "x", context: { v: "x".repeat(9000) } })).toBe(false);
    expect(actionFits({ kind: "event", name: "x", context: { v: 1 } })).toBe(true);
    const id = "01a00000-0000-7000-8000-000000000001";
    const press = {
      messageId: id,
      surfaceId: "srf_1",
      sourceComponentId: "b",
      componentsRevision: 1,
      inputs: {},
      seenContext: { a: 1 },
      seenTexts: ["확인"],
    };
    expect(SurfaceAction.parse(press)).toEqual(press);
    for (const key of ["inputs", "seenContext"]) {
      expect(SurfaceAction.safeParse({ ...press, [key]: { v: "x".repeat(9000) } }).success).toBe(false);
      expect(SurfaceAction.safeParse({ ...press, [key]: [1] }).success).toBe(false);
      expect(SurfaceAction.safeParse({ ...press, [key]: undefined }).success).toBe(false);
    }
  });
});

describe("validateSurface", () => {
  it.each<[string, StoredSurfaceComponent[], string]>([
    ["root 없음", [text("a")], "`root` 가 없습니다"],
    ["없는 id", [column("root", ["zz"])], "`root` 가 가리키는 `zz` 가 없습니다"],
    ["자기 자신", [column("root", ["root"])], "자기 자신을 담고 있습니다"],
    ["순환", [column("root", ["a"]), column("a", ["b"]), column("b", ["a"])], "자기 자신을 담고 있습니다"],
    ["두 자리", [column("root", ["a", "a"]), text("a")], "두 자리에 넣었습니다"],
    ["닿지 않음", [text("root"), text("a")], "`a` 를 `root` 안에 넣지 않았습니다"],
    ["같은 id 둘", [column("root", ["a"]), text("a"), text("a")], "`a` 가 두 번 나옵니다"],
    ["없는 부품", [{ id: "root", component: "Colum" }], "`Colum` 은 없는 부품입니다"],
    ["물려받은 이름", [{ id: "root", component: "constructor" }], "없는 부품입니다"],
    [
      "목록 템플릿",
      [column("root", { componentId: "a", path: "/a" }), text("a")],
      "목록 템플릿은 쓸 수 없습니다",
    ],
    ["모르는 속성", [{ ...text("root"), size: 3 }], "올바르지 않습니다"],
    ["틀린 variant", [{ ...text("root"), variant: "huge" }], "variant"],
    [
      "버튼 안의 버튼",
      [{ id: "root", component: "Button", child: "b", action: { event: { name: "x" } } }, ...button("b")],
      "child 는 Text 여야 합니다",
    ],
    ["items 없음", list("Checklist", undefined), "items 가 없습니다"],
    ["items 가 글", list("KeyValue", "a"), "배열이어야 합니다"],
    ["모르는 state", list("Checklist", [{ label: "a", state: "ok" }]), "pending, running, done, failed"],
    ["함수 호출", [text("root", { "@call": "formatDate", args: {} })], "올바르지 않습니다"],
  ])("%s", (_, components, message) => {
    expect(() => check(components)).toThrow(SurfaceError);
    expect(() => check(components)).toThrow(message);
  });

  it.each(["stop-deploy", "Stop", "constructor", "1a", "가", "a".repeat(41)])("버튼 id %s 는 거절", (id) => {
    expect(() => check([column("root", [id]), ...button(id)])).toThrow(SurfaceError);
  });
  it("버튼 id 는 40자까지, 다른 부품의 id 는 대문자와 한글도 된다", () => {
    const id = "a".repeat(40);
    check([column("root", [id, "제목", "Foo"]), ...button(id), text("제목"), text("Foo")]);
    expect(() => check([column("root", ["Stop"]), ...button("Stop")])).toThrow(BUTTON_ID_MESSAGE);
  });

  it("데이터에서 온 값도 본다 — 아직 없는 값은 괜찮다", () => {
    const bar = [{ id: "root", component: "Progress", label: "a", value: { "@path": "/v" }, max: 8 }];
    check(bar);
    check(bar, { v: 3 });
    expect(() => check(bar, { v: "3" })).toThrow("숫자여야 합니다");
    const link = [
      column("root", ["b"]),
      ...button("b", { functionCall: { "@call": "openUrl", args: { url: { "@path": "/u" } } } }),
    ];
    check(link);
    check(link, { u: "https://a.b" });
    expect(() => check(link, { u: "javascript:alert(1)" })).toThrow("https://");
  });

  it("데이터나 버튼의 context 에 위험한 이름이 있으면 거절한다", () => {
    const context = JSON.parse('{"__proto__":1}') as object;
    expect(() => check([column("root", ["b"]), ...button("b", { event: { name: "x", context } })])).toThrow(
      "__proto__",
    );
    for (const key of ["__proto__", "constructor", "prototype"])
      expect(() => check([text("root")], JSON.parse(`{"a":[{"${key}":1}]}`) as DataModel)).toThrow(key);
  });
});

describe("applySurfaceMessages", () => {
  it.each(["/__proto__/x", "/constructor/prototype/x", "/a/prototype"])(
    "%s 에 쓰면 거절하고 프로토타입은 그대로다",
    (path) => {
      expect(() => dataAfter({ a: {} }, data(path, "hacked"))).toThrow("쓸 수 없는 경로");
      expect(({} as Record<string, unknown>).x).toBeUndefined();
      expect(Object.hasOwn(Object.prototype, "x")).toBe(false);
    },
  );

  it("null 은 지운다 — 배열에서는 뒤가 당겨진다", () => {
    expect(dataAfter({ a: 1, b: 2 }, data("/a", null))).toEqual({ b: 2 });
    expect(dataAfter({ a: [1, 2, 3] }, data("/a/1", null))).toEqual({ a: [1, 3] });
    expect(dataAfter({ a: 1 }, data("/none/deep", null))).toEqual({ a: 1 });
    expect(dataAfter({ a: 1 }, data("/", null))).toEqual({});
  });

  it("배열 칸을 고치고 끝에 더한다. 건너뛰거나 번호가 아니면 거절", () => {
    expect(dataAfter({ a: [{ s: 1 }] }, data("/a/0/s", 2), data("/a/1", 3))).toEqual({ a: [{ s: 2 }, 3] });
    expect(() => dataAfter({ a: [1] }, data("/a/5", 1))).toThrow("항목이 1개뿐입니다");
    expect(() => dataAfter({ a: [1] }, data("/a/x", 1))).toThrow("배열 번호여야 합니다");
    expect(() => dataAfter({ a: [1] }, data("/a/length", 0))).toThrow("배열 번호여야 합니다");
  });

  it("없는 경로를 만든다. 값 하나인 곳의 안쪽은 거절", () => {
    expect(dataAfter({}, data("/a/b/0/c", 1))).toEqual({ a: { b: [{ c: 1 }] } });
    expect(dataAfter({}, data("/a~1b/c~0d", 1))).toEqual({ "a/b": { "c~d": 1 } });
    expect(() => dataAfter({ a: 1 }, data("/a/b", 1))).toThrow("값 하나입니다");
  });

  it("전체를 바꾼다. 객체가 아니면 거절", () => {
    expect(dataAfter({ a: 1 }, data("/", { b: 2 }))).toEqual({ b: 2 });
    expect(() => dataAfter({}, data("/", [1]))).toThrow("객체여야 합니다");
  });

  it("뒤 메시지가 앞 메시지의 객체를 고치지 않는다", () => {
    const first = data("/a", { n: 1 });
    expect(dataAfter({}, first, data("/a/n", 2))).toEqual({ a: { n: 2 } });
    expect(first).toMatchObject({ updateDataModel: { value: { n: 1 } } });
  });

  const card = state([column("root", ["b", "t"]), ...button("b"), text("t")]);

  it("부품은 통째로 바뀌고, 같은 것으로 다시 쓰면 바뀐 것이 아니다", () => {
    const renamed = applySurfaceMessages(card, [parts(text("b_child", "다시"))]);
    expect(renamed.componentsChanged).toBe(true);
    expect(renamed.surface?.components).toContainEqual(text("b_child", "다시"));
    // 키 순서가 달라도 같다
    expect(
      applySurfaceMessages(card, [parts({ text: "t", component: "Text", id: "t" })]).componentsChanged,
    ).toBe(false);
  });

  it("root 에서 빼면 그 부품과 자식을 버리고, 새 부품을 넣지 않으면 거절한다", () => {
    const { surface } = applySurfaceMessages(card, [parts(column("root", ["t"]))]);
    expect(surface?.components.map((c) => c.id)).toEqual(["root", "t"]);
    expect(() => applySurfaceMessages(card, [parts(text("new"))])).toThrow(
      "`new` 를 `root` 안에 넣지 않았습니다",
    );
  });

  it("하나라도 틀리면 받은 카드가 그대로다", () => {
    const before = JSON.stringify(card);
    expect(() => applySurfaceMessages(card, [data("/a", 1), parts(column("root", ["zz"]))])).toThrow("zz");
    expect(JSON.stringify(card)).toBe(before);
  });

  it("다른 카드를 가리키면 거절, deleteSurface 는 카드를 없앤다", () => {
    const remove = (surfaceId: string) =>
      SurfaceUpdateMessage.parse({ version: "1.0", deleteSurface: { surfaceId } });
    expect(applySurfaceMessages(card, [remove("srf_1")]).surface).toBeNull();
    expect(() => applySurfaceMessages(card, [remove("srf_2")])).toThrow("고치려는 카드가 아닙니다");
    expect(() => applySurfaceMessages(card, [remove("srf_1"), data("/a", 1)])).toThrow("뒤에는");
  });
});

describe("값 계산", () => {
  it("readPointer 는 자기 속성만 읽는다", () => {
    const d = { a: { "b/c": [10, 20] }, n: null };
    expect(readPointer(d, "/a/b~1c/1")).toBe(20);
    expect(readPointer(d, "a//b~1c/0/")).toBe(10);
    expect(readPointer(d, "/")).toBe(d);
    for (const path of [
      "/x",
      "/a/x/y",
      "/n/x",
      "/toString",
      "/a/b~1c/length",
      "/a/constructor",
      "/__proto__",
    ])
      expect(readPointer(d, path)).toBeUndefined();
  });

  it("데이터에서 읽은 값은 다시 풀지 않는다", () => {
    const d = { evil: { "@path": "/secret" }, secret: "s" };
    expect(resolveValue([{ label: { "@path": "/evil" } }], d)).toEqual([{ label: { "@path": "/secret" } }]);
  });

  it("동작 — 이벤트의 context, 링크의 주소", () => {
    const event = {
      event: {
        name: "pay",
        userMessage: { "@path": "/m" },
        context: { n: { "@path": "/n" }, none: { "@path": "/zz" }, fixed: 1 },
      },
    };
    expect(resolveAction(event, { n: 30000, m: "3만 원" })).toEqual({
      kind: "event",
      name: "pay",
      userMessage: "3만 원",
      context: { n: 30000, none: null, fixed: 1 },
    });
    const link = (url: unknown) =>
      resolveAction({ functionCall: { "@call": "openUrl", args: { url: { "@path": "/u" } } } }, { u: url });
    expect(link("https://a.b")).toEqual({ kind: "link", url: "https://a.b" });
    expect(link("javascript:alert(1)")).toEqual({ kind: "link" });
    expect(link(undefined)).toEqual({ kind: "link" });
    expect(isSafeUrl("artifact://a.pdf")).toBe(true);
  });

  it("sameJson 은 키 순서를 보지 않는다", () => {
    expect(sameJson({ a: 1, b: [1, { c: null }] }, { b: [1, { c: null }], a: 1 })).toBe(true);
    for (const [a, b] of [
      [{ a: 1 }, { a: 1, b: 2 }],
      [
        [1, 2],
        [2, 1],
      ],
      [[], {}],
      [null, {}],
      [{ a: 1 }, { b: 1 }],
      [1, "1"],
    ])
      expect(sameJson(a, b)).toBe(false);
  });

  it("findButton 은 화면에 있는 버튼만", () => {
    const card = [column("root", ["b"]), ...button("b"), ...button("hidden")];
    expect(findButton({ components: card }, "b")?.child).toBe("b_child");
    for (const id of ["hidden", "b_child", "zz", "root"])
      expect(findButton({ components: card }, id)).toBeUndefined();
  });
});

describe("메시지 계약", () => {
  const ID = "01a00000-0000-7000-8000-000000000001";
  const outbound = {
    outboundId: `${RUNNER_POST_ID_PREFIX}1`,
    conversationId: ID,
    agentId: "main",
    sessionKey: "k",
    text: "배포를 시작했습니다",
    ts: "2026-12-29T00:00:00Z",
    surface: { format: "express", code: 'root = Text("a")' },
  };
  it.each([
    ["OutboundMessage", OutboundMessage],
    ["RunnerOutboundPost", RunnerOutboundPost],
  ])("%s — 정책 기본값, components 와 함께면 거절, 본문이 비면 거절", (_, schema) => {
    expect(schema.parse(outbound).surface).toEqual({
      ...outbound.surface,
      ttlMs: 1_800_000,
      reusable: false,
    });
    expect(schema.safeParse({ ...outbound, components: { blocks: [] } }).success).toBe(false);
    expect(schema.safeParse({ ...outbound, text: " \n" }).success).toBe(false);
    expect(schema.safeParse({ ...outbound, surface: undefined, text: "" }).success).toBe(true);
  });
  it("러너의 post 는 여전히 접두사를 본다", () => {
    expect(RunnerOutboundPost.safeParse({ ...outbound, outboundId: "x" }).success).toBe(false);
  });

  it("읽기는 느슨하다 — 상한을 넘거나 모르는 부품이 있어도 메시지를 읽고, 그 부품만 못 그린다", () => {
    const components = [
      column(
        "root",
        Array.from({ length: 300 }, (_, i) => `t${i}`),
      ),
      { id: "x", component: "Hologram", beam: 3 },
      { ...text("t"), variant: "huge", later: 1 },
    ];
    const surface: MessageSurface = {
      message: {
        version: "1.0",
        createSurface: {
          surfaceId: "srf_1",
          catalogId: CATALOG_ID,
          metadata: { extensions: { [SURFACE_POLICY_KEY]: { ttlMs: 1, reusable: false } } },
          dataModel: {},
          components,
        },
      },
      revision: 1,
      componentsRevision: 1,
      expiresAt: "2026-12-29T00:00:00Z",
      consumed: [],
    };
    const message = {
      id: ID,
      channelId: ID,
      conversationId: ID,
      seq: 1,
      kind: "normal",
      authorType: "agent",
      bodyMd: "a",
      mentions: { users: [], agents: [] },
      createdAt: "2026-12-29T00:00:00Z",
    };
    expect(Message.parse({ ...message, surface }).surface).toEqual(surface);
    expect(components.map((c) => readComponent(c)?.component)).toEqual(["Column", undefined, "Text"]);
    expect(readComponent(components[2] as StoredSurfaceComponent)).toEqual({
      ...text("t"),
      variant: undefined,
    });
  });
});
