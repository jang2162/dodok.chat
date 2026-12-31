import { describe, expect, it } from "vitest";
import {
  applySurfaceMessages,
  type Attachment,
  type DataModel,
  type StoredSurfaceComponent,
  SurfaceError,
  SurfaceUpdateMessage,
  surfaceAttachments,
  tableView,
  validateSurface,
} from "../src";

type Spec = { columns?: unknown; rows?: unknown; total?: unknown; label?: unknown };
const table = (over: Spec = {}): StoredSurfaceComponent => ({
  id: "root",
  component: "Table",
  label: "표",
  columns: ["서버", "시간", "기록"],
  rows: { "@path": "/rows" },
  ...over,
});
const ROWS = [
  ["서울", 42.5, { text: "#1", url: "https://ci.example.com/1" }],
  ["도쿄", "", { state: "failed", text: "시간 초과" }],
];
const check = (c: StoredSurfaceComponent, dataModel: DataModel = {}) =>
  validateSurface({ components: [c], dataModel });

describe("Table", () => {
  it("칸의 네 모양과 빈칸, 합계를 받는다. 아직 줄이 없어도 된다", () => {
    check(table({ total: ["합계", { sum: true }, ""] }), { rows: ROWS });
    check(table());
    check(table({ rows: [] }));
  });

  it("열 8개, 행 100개, 칸 500자까지", () => {
    const columns = (n: number) => Array.from({ length: n }, (_, i) => `열${i}`);
    check(table({ columns: columns(8), rows: Array(100).fill(Array(8).fill(1)) }));
    expect(() => check(table({ columns: columns(9), rows: [] }))).toThrow("columns");
    expect(() => check(table({ columns: [], rows: [] }))).toThrow("columns");
    expect(() => check(table({ columns: ["a"], rows: Array(101).fill([1]) }))).toThrow("100개까지");
    check(table({ columns: ["a"], rows: [["가".repeat(500)]] }));
    expect(() => check(table({ columns: ["a"], rows: [["가".repeat(501)]] }))).toThrow("500자까지");
  });

  it.each<[string, Spec, string]>([
    ["줄이 객체", { rows: [{ a: 1 }] }, "1번째 줄은 배열이어야 합니다"],
    ["줄 전체가 글", { rows: "a" }, "rows 는 배열이어야 합니다"],
    [
      "칸이 모자람",
      {
        rows: [
          ["a", 1, 2],
          ["b", 1],
        ],
      },
      "2번째 줄은 칸이 2개입니다. 열은 3개입니다",
    ],
    ["칸이 남음", { rows: [["a", 1, 2, 3]] }, "칸이 4개입니다"],
    ["합계의 칸 수", { rows: [], total: ["합계"] }, "total 은 칸이 1개입니다"],
    ["http 링크", { rows: [["a", 1, { text: "x", url: "http://a.b" }]] }, "https://"],
    ["첨부 링크", { rows: [["a", 1, { text: "x", url: "artifact://a" }]] }, "https://"],
    ["모르는 상태", { rows: [["a", 1, { state: "ok" }]] }, "pending, running, done, failed"],
    ["모르는 칸", { rows: [["a", 1, { value: 1 }]] }, "1번째 줄 3번째 칸"],
    ["칸이 배열", { rows: [["a", 1, [1]]] }, "1번째 줄 3번째 칸"],
    ["줄에 쓴 sum", { rows: [["a", { sum: true }, 1]] }, "1번째 줄 2번째 칸"],
    ["글이 있는 열의 합", { rows: [["a", "b", 1]], total: ["", { sum: true }, ""] }, "숫자가 아닌 값"],
    ["rows 가 없음", { rows: undefined }, "rows 가 없습니다"],
  ])("%s 은 거절하고 자리를 적는다", (_, over, message) => {
    expect(() => check(table(over))).toThrow(SurfaceError);
    expect(() => check(table(over))).toThrow(message);
  });

  it("수정에서 칸을 null 로 비우면 뒤가 당겨지므로 거절하고, 다음 번호로 줄을 더한다", () => {
    const state = { surfaceId: "srf_1", components: [table()], dataModel: { rows: ROWS } };
    const at = (path: string, value: unknown) =>
      applySurfaceMessages(state, [
        SurfaceUpdateMessage.parse({
          version: "1.0",
          updateDataModel: { surfaceId: "srf_1", path, value },
        }),
      ]).surface?.dataModel.rows;
    expect(() => at("/rows/0/1", null)).toThrow('빈칸은 "" 로 쓰세요');
    expect(at("/rows/0/1", "")).toHaveLength(2);
    expect(at("/rows/2", ["부산", 1, ""])).toHaveLength(3);
    expect(at("/rows/0", null)).toEqual([ROWS[1]]);
  });

  it("tableView 는 숫자만 있는 열을 가리고 합을 더한다 — 이진 소수의 꼬리가 남지 않는다", () => {
    const view = (rows: unknown, total?: unknown) =>
      tableView({ ...table({ rows, total }), component: "Table" } as never, {});
    const v = view(
      [
        ["a", 0.1, 3],
        ["b", 0.2, ""],
        ["c", "", "x"],
      ],
      ["합계", { sum: true }, ""],
    );
    expect(v.numeric).toEqual([false, true, false]);
    expect(v.total?.[1]).toEqual({ kind: "number", value: 0.3 });
    expect(v.rows[1]?.[2]).toEqual({ kind: "blank" });
    // 빈칸뿐인 열은 숫자 열이 아니다
    expect(view([["", "", ""]]).numeric).toEqual([false, false, false]);
  });

  it("저장된 표가 깨져 있어도 읽는다", () => {
    const v = tableView({ ...table({ rows: [["a"], 3, ["b", { x: 1 }, null, 9]] }) } as never, {});
    expect(v.rows.map((r) => r.map((c) => c.kind))).toEqual([
      ["text", "blank", "blank"],
      ["text", "text", "blank"],
    ]);
  });
});

describe("Image 와 File", () => {
  const image = (url: unknown, description: unknown = "그림") => ({
    id: "root",
    component: "Image",
    url,
    description,
  });
  const file = (url: unknown) => ({ id: "root", component: "File", url });
  it("이미지는 https 와 첨부, 파일은 첨부만", () => {
    check(image("https://a.b/c.png"));
    check(image("artifact://c.png"));
    check(file("artifact://c.pdf"));
    // 아직 없는 값은 괜찮다
    check(image({ "@path": "/later" }));
    for (const url of ["http://a.b/c.png", "data:image/png;base64,AA", "javascript:alert(1)", "//a.b/c.png"])
      expect(() => check(image(url)), url).toThrow("https:// 나 artifact:// 로 시작해야 합니다");
    expect(() => check(file("https://a.b/c.pdf"))).toThrow("artifact:// 로 시작해야 합니다");
    expect(() => check(file({ "@path": "/u" }), { u: "https://a.b" })).toThrow("artifact://");
  });
  it("설명이 없거나 비면 거절한다", () => {
    expect(() => check({ id: "root", component: "Image", url: "artifact://a" })).toThrow("description");
    expect(() => check(image("artifact://a", " "))).toThrow("description 이 비었습니다");
  });

  const attachment = (n: number, name: string): Attachment => {
    const id = `01a00000-0000-7000-8000-00000000000${n}`;
    return { id, kind: "file", url: `artifact://${id}`, name, mime: "text/plain", size: 1 };
  };
  it("카드가 가리킨 첨부를 이름이나 id 로 푼다. 없는 이름과 남의 id 는 missing 이다", () => {
    const [a, b] = [attachment(1, "비용 표.csv"), attachment(2, "b.txt")];
    const refs = (...urls: string[]) =>
      surfaceAttachments(
        {
          components: [
            { id: "root", component: "Column", children: urls.map((_, i) => `f${i}`) },
            ...urls.map((url, i) => ({ id: `f${i}`, component: "File", url })),
          ],
          dataModel: {},
        },
        [a, b],
      );
    expect(refs("artifact://비용 표.csv", `artifact://${b.id}`)).toEqual({
      used: new Set([a.id, b.id]),
      missing: [],
    });
    expect(refs("artifact://c.txt", `artifact://${attachment(3, "c").id}`).missing).toHaveLength(2);
    expect(refs("artifact://%EB%B9%84%EC%9A%A9%20%ED%91%9C.csv").used).toEqual(new Set([a.id]));
  });
});
