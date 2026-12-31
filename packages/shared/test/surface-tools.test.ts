import { describe, expect, it, vi } from "vitest";
import {
  AGENT_SURFACE_TOOLS,
  AGENT_TOOL_DESCRIPTION_MAX,
  INPUT_COMPONENT_NAMES,
  MEDIA_COMPONENT_NAMES,
  surfaceToolsFor,
  callSurfaceTool,
  controlToolJsonSchema,
  mapExpressStrings,
  SURFACE_COMPONENT_NAMES,
  SurfaceFailures,
  type ShowUiAck,
  type UpdateUiAck,
} from "../src";

const refused = (code: "VALIDATION" | "RATE_LIMITED" | "NOT_FOUND", message = "2번째 줄이 틀렸습니다") => ({
  ok: false as const,
  code,
  message,
});
function harness(ack: () => ShowUiAck | UpdateUiAck) {
  const failures = new SurfaceFailures();
  const send = vi.fn(async (_input: unknown) => ack() as never);
  const wait = vi.fn(async () => {});
  const call = (args: unknown = { text: "a", ui: "b" }, runId = "r1", stopped = false) =>
    callSurfaceTool({
      tool: "show_ui",
      args,
      runId,
      failures,
      show: send,
      update: send,
      upload: vi.fn(),
      wait,
      stopped: () => stopped,
    });
  return { call, send, wait };
}

describe("카드 도구의 정의", () => {
  it("부품을 모두 적고, 매 실행에 싣는 글이 길어지지 않는다", () => {
    const sizeOf = (tools: ReturnType<typeof surfaceToolsFor>) =>
      tools.map((t) => t.description + JSON.stringify(controlToolJsonSchema(t as never))).join("").length;
    const [plain, forms] = [surfaceToolsFor({ forms: false }), surfaceToolsFor({ forms: true })];
    const all = surfaceToolsFor({ forms: true, media: true, charts: true });
    for (const name of SURFACE_COMPONENT_NAMES) expect(all[0]?.description).toContain(`${name}(`);
    expect(sizeOf(all)).toBeLessThan(7200);
    // Claude Code 는 이보다 긴 설명을 자른다(러너와 플러그인이 이 값으로 올려 둔다)
    for (const t of all) expect(t.description.length).toBeLessThan(AGENT_TOOL_DESCRIPTION_MAX);
    expect(sizeOf(plain)).toBeLessThan(3600);
    expect(sizeOf(forms)).toBeLessThan(5200);
  });

  it("서버가 폼을 알리지 않으면 1단계의 설명 그대로다", () => {
    const plain = surfaceToolsFor({ forms: false });
    expect(plain).toEqual(AGENT_SURFACE_TOOLS);
    for (const name of INPUT_COMPONENT_NAMES) expect(JSON.stringify(plain)).not.toContain(name);
  });

  it("표와 첨부는 서버가 알릴 때만 싣는다 — 파일 인자도 함께", () => {
    const shape = (o: Parameters<typeof surfaceToolsFor>[0]) =>
      JSON.stringify(surfaceToolsFor(o).map((t) => [t.description, controlToolJsonSchema(t as never)]));
    const without = shape({ forms: true });
    for (const word of [...MEDIA_COMPONENT_NAMES.map((n) => `${n}(`), "files"]) {
      expect(without).not.toContain(word);
      expect(shape({ forms: false, media: true, charts: true })).toContain(word);
    }
  });
});

describe("callSurfaceTool", () => {
  it("성공하면 카드와 메시지의 id 를 돌려준다", async () => {
    const h = harness(() => ({ ok: true, messageId: "m", surfaceId: "srf_1" }));
    expect(await h.call()).toEqual({ text: '{"messageId":"m","surfaceId":"srf_1"}', isError: false });
    expect(h.send).toHaveBeenCalledWith({ text: "a", ui: "b", ttlMs: 1_800_000, reusable: false }, []);
  });

  it("파일은 한 번만 올린다 — 너무 잦아 다시 보내도 같은 첨부로 간다", async () => {
    let n = 0;
    const show = vi.fn(async (_input: object, _ids: readonly string[]) =>
      ++n < 3 ? refused("RATE_LIMITED") : ({ ok: true, messageId: "m" } as const),
    );
    const upload = vi.fn(async () => ({ ok: true as const, attachmentIds: ["a1"] }));
    const call = (over: object = {}) =>
      callSurfaceTool({
        tool: "show_ui",
        args: { text: "a", ui: "b", files: ["out/cost.png"] },
        runId: "r1",
        failures: new SurfaceFailures(),
        show,
        update: vi.fn(),
        upload,
        wait: async () => {},
        stopped: () => false,
        ...over,
      });
    expect((await call()).isError).toBe(false);
    expect(upload.mock.calls).toEqual([[["out/cost.png"]]]);
    expect(show.mock.calls.map(([input, ids]) => ["files" in input, ids])).toEqual(
      Array(3).fill([false, ["a1"]]),
    );
    // 하나라도 못 올리면 카드를 보내지 않고, 멈춘 실행은 올리지도 않는다
    show.mockClear();
    const no = async () => refused("VALIDATION", "- cost.png: 파일을 찾을 수 없음");
    expect((await call({ upload: no })).text).toBe("VALIDATION: - cost.png: 파일을 찾을 수 없음");
    upload.mockClear();
    expect((await call({ stopped: () => true })).code).toBe("EXPIRED");
    expect([show.mock.calls, upload.mock.calls]).toEqual([[], []]);
  });

  it("틀리면 고칠 곳을 그대로 주고, 세 번째에는 보통 글로 답하게 하고, 그 뒤로는 보내지 않는다", async () => {
    const h = harness(() => refused("VALIDATION"));
    const texts = [];
    for (let i = 0; i < 5; i++) texts.push((await h.call()).text);
    expect(texts.slice(0, 2)).toEqual(Array(2).fill("VALIDATION: 2번째 줄이 틀렸습니다"));
    expect(texts[2]).toMatch(/2번째 줄이 틀렸습니다\. .*보통 글로 답하세요$/);
    expect(texts[4]).toMatch(/보통 글로 답하세요$/);
    expect(h.send).toHaveBeenCalledTimes(3);
    // 다음 실행에서는 다시 보낼 수 있다
    await h.call(undefined, "r2");
    expect(h.send).toHaveBeenCalledTimes(4);
  });

  it("빈 글처럼 보내기 전에 틀린 것도 세고, 성공하면 처음부터 센다", async () => {
    let ok = false;
    const h = harness(() => (ok ? { ok: true, messageId: "m" } : refused("VALIDATION")));
    expect((await h.call({ text: " ", ui: "b" })).text).toMatch(/^VALIDATION: text: /);
    await h.call();
    ok = true;
    await h.call();
    ok = false;
    expect((await h.call()).text).not.toContain("보통 글로");
  });

  it("너무 잦다는 거절은 기다렸다 다시 보내고, 다른 거절은 세지 않는다", async () => {
    let n = 0;
    const h = harness(() => (++n < 3 ? refused("RATE_LIMITED") : { ok: true, messageId: "m" }));
    expect((await h.call()).isError).toBe(false);
    expect(h.wait.mock.calls).toEqual([[1000], [1000]]);
    const gone = harness(() => refused("NOT_FOUND", "카드가 없습니다"));
    for (let i = 0; i < 4; i++) expect((await gone.call()).text).toBe("NOT_FOUND: 카드가 없습니다");
  });

  it("멈춘 실행은 보내지 않는다", async () => {
    const h = harness(() => ({ ok: true, messageId: "m" }));
    expect(await h.call(undefined, "r1", true)).toMatchObject({ isError: true, code: "EXPIRED" });
    expect(h.send).not.toHaveBeenCalled();
  });
});

it("mapExpressStrings 는 따옴표 안에만 걸고 주석은 비운다", () => {
  const code = `$/a = "x" // /Users/me\n# /etc\nb = Text(r"y", $/a/b)\nc = """z\nw"""`;
  expect(mapExpressStrings(code, (s) => s.toUpperCase())).toBe(
    `$/a = "X" ${" ".repeat(12)}\n${" ".repeat(6)}\nb = Text(R"Y", $/a/b)\nc = """Z\nW"""`,
  );
});
