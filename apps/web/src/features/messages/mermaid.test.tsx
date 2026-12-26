import { act, render as renderUi, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithClient } from "../../../test/messages";
import packageJson from "../../../package.json";
import {
  createMermaidRenderer,
  MERMAID_DRAW_MS,
  MERMAID_MAX_CHARS,
  MermaidError,
  type MermaidRenderer,
} from "./mermaid";
import { MermaidBlock } from "./MermaidBlock";
import { MINDMAP_MAX_LINES } from "./mermaidDraw";
import { BEAT_MS, FROZEN_MS, LIVE_MS } from "./mermaidStuck";
import { type MermaidFrame, openMermaidFrame } from "./mermaidFrame";
import { MessageBody } from "./MessageBody";

const FLOW = "flowchart TD\n  A[로그인] --> B{세션}";
const SVG = '<svg viewBox="0 0 320 160"><text>로그인</text></svg>';

// jsdom 은 틀 안의 스크립트를 돌리지 않고 글자를 재지도 못한다. 틀의 CSP 가 요청을 막는지는 빌드본에서 브라우저로 잰다
const pkg = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn(), parse: vi.fn() }));
vi.mock("mermaid", () => ({ default: pkg }));
vi.mock("./mermaidFrame", async (original) => {
  const real = await original<typeof import("./mermaidFrame")>();
  return { ...real, openMermaidFrame: vi.fn(real.openMermaidFrame) };
});

/** 틀 하나의 흉내 — `smash` 는 틀이 딴 문서로 바뀐 것 */
function fakeFrame(draw: MermaidFrame["draw"] = () => Promise.resolve(SVG)) {
  let smash = () => {};
  const broken = new Promise<never>((_, reject) => {
    smash = () => reject(new Error("그리는 틀이 바뀌었다"));
  });
  broken.catch(() => {});
  return { draw: vi.fn(draw), broken, remove: vi.fn(), smash: () => smash() };
}
/** 부를 때마다 다음 틀을 내준다 */
const openInOrder = (...frames: MermaidFrame[]) => {
  const open = vi.fn<() => Promise<MermaidFrame>>();
  for (const frame of frames) open.mockResolvedValueOnce(frame);
  return open;
};

beforeEach(() => localStorage.clear());

describe("createMermaidRenderer", () => {
  afterEach(() => void vi.useRealTimers());

  it("처음 그릴 때 틀을 하나 만들어 다시 쓴다", async () => {
    const frame = fakeFrame();
    const open = openInOrder(frame);
    const render = createMermaidRenderer(open);
    expect(open).not.toHaveBeenCalled();
    await expect(render(FLOW, false)).resolves.toBe(SVG);
    await render(FLOW, true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(frame.draw.mock.calls).toEqual([
      [FLOW, false],
      [FLOW, true],
    ]);
    expect(frame.remove).not.toHaveBeenCalled();
  });

  it.each([
    ["머리 설정", "---\ntitle: 제목\n---\nflowchart TD\n  A"],
    ["init", '%%{init: {"theme": "forest"}}%%\nflowchart TD\n  A'],
    ["그림 노드", 'flowchart TD\n  A@{ img: "https://x.test/a.png" }'],
    ["딱 한도", "a".repeat(MERMAID_MAX_CHARS)],
  ])("원문은 거르지 않고 그대로 틀에 넘긴다: %s", async (_, source) => {
    const frame = fakeFrame();
    await createMermaidRenderer(openInOrder(frame))(source, false);
    expect(frame.draw).toHaveBeenCalledWith(source, false);
  });

  it("한도를 한 자라도 넘으면 틀도 만들지 않는다", async () => {
    expect(MERMAID_MAX_CHARS).toBe(8_000);
    const open = openInOrder(fakeFrame());
    await expect(createMermaidRenderer(open)("a".repeat(MERMAID_MAX_CHARS + 1), false)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  });

  it("펜스 끝의 줄바꿈은 길이에 세지 않는다", async () => {
    const frame = fakeFrame();
    const source = "a".repeat(MERMAID_MAX_CHARS);
    await createMermaidRenderer(openInOrder(frame))(`${source}\n`, false);
    expect(frame.draw).toHaveBeenCalledWith(source, false);
  });

  it("함께 부르면 차례대로 그린다", async () => {
    const log: string[] = [];
    const frame = fakeFrame(async (source) => {
      log.push(`시작 ${source}`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`끝 ${source}`);
      return SVG;
    });
    const render = createMermaidRenderer(openInOrder(frame));
    await Promise.all([render("가", false), render("나", true)]);
    expect(log).toEqual(["시작 가", "끝 가", "시작 나", "끝 나"]);
  });

  it("그리지 못하면 그 틀을 버리고 다음 그림은 새 틀에서 그린다", async () => {
    const bad = fakeFrame(() => Promise.reject(new Error("문법 오류")));
    const open = openInOrder(bad, fakeFrame());
    const render = createMermaidRenderer(open);
    const [first, second] = await Promise.allSettled([render("가", false), render("나", false)]);
    expect(first).toMatchObject({ status: "rejected", reason: { message: "문법 오류" } });
    expect(second).toEqual({ status: "fulfilled", value: SVG });
    expect(bad.remove).toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("틀을 불러오지 못해도 다음 그림이 다시 불러온다", async () => {
    const open = vi.fn<() => Promise<MermaidFrame>>();
    open.mockRejectedValueOnce(new Error("오프라인")).mockResolvedValueOnce(fakeFrame());
    const render = createMermaidRenderer(open);
    await expect(render("가", false)).rejects.toThrow("오프라인");
    await expect(render("나", false)).resolves.toBe(SVG);
  });

  it("30초 안에 끝나지 않으면 틀을 버리고 다음 그림으로 간다", async () => {
    vi.useFakeTimers();
    expect(MERMAID_DRAW_MS).toBe(30_000);
    const stuck = fakeFrame(() => new Promise(() => {}));
    const render = createMermaidRenderer(openInOrder(stuck, fakeFrame()));
    const settled = vi.fn();
    const first = render("가", false).catch(settled);
    const second = render("나", false);
    await vi.advanceTimersByTimeAsync(MERMAID_DRAW_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(settled).toHaveBeenCalled();
    expect(stuck.remove).toHaveBeenCalled();
    await expect(second).resolves.toBe(SVG);
  });

  it("틀을 불러오는 시간은 그리는 시간에 세지 않는다", async () => {
    vi.useFakeTimers();
    const open = () =>
      new Promise<MermaidFrame>((resolve) => setTimeout(() => resolve(fakeFrame()), MERMAID_DRAW_MS * 2));
    const result = createMermaidRenderer(open)(FLOW, false);
    await vi.advanceTimersByTimeAsync(MERMAID_DRAW_MS * 2);
    await expect(result).resolves.toBe(SVG);
  });

  it("그리는 도중 틀이 깨지면 기다리지 않고 다음 그림을 새 틀에서 그린다", async () => {
    const frame = fakeFrame(() => new Promise(() => {}));
    const render = createMermaidRenderer(openInOrder(frame, fakeFrame()));
    const first = render("가", false);
    const second = render("나", false);
    await waitFor(() => expect(frame.draw).toHaveBeenCalled());
    frame.smash();
    await expect(first).rejects.toThrow("그리는 틀이 바뀌었다");
    await expect(second).resolves.toBe(SVG);
    expect(frame.remove).toHaveBeenCalled();
  });

  it("쉬는 동안 깨진 틀은 다음 그림이 잡지 않는다", async () => {
    const frame = fakeFrame();
    const next = fakeFrame();
    const render = createMermaidRenderer(openInOrder(frame, next));
    await render("가", false);
    frame.smash();
    await waitFor(() => expect(frame.remove).toHaveBeenCalled());
    await expect(render("나", false)).resolves.toBe(SVG);
    expect(next.draw).toHaveBeenCalledWith("나", false);
  });
});

describe("거절의 종류", () => {
  const typeError = Object.assign(new Error("모듈을 받지 못함"), { name: "TypeError" });
  it.each<[string, string, () => Promise<MermaidFrame>]>([
    ["load", "틀을 열지 못함", () => Promise.reject(new Error("오프라인"))],
    ["load", "종류 조각을 받지 못함", () => Promise.resolve(fakeFrame(() => Promise.reject(typeError)))],
    ["draw", "문법 오류", () => Promise.resolve(fakeFrame(() => Promise.reject(new Error("Parse error"))))],
    ["draw", "오류가 아닌 값", () => Promise.resolve(fakeFrame(() => Promise.reject()))],
  ])("%s — %s", async (kind, _, open) => {
    await expect(createMermaidRenderer(open)(FLOW, false)).rejects.toMatchObject({ kind });
  });

  it("draw — 너무 긴 원문과 깨진 틀", async () => {
    const frame = fakeFrame(() => new Promise(() => {}));
    const render = createMermaidRenderer(openInOrder(frame));
    await expect(render("a".repeat(MERMAID_MAX_CHARS + 1), false)).rejects.toMatchObject({ kind: "draw" });
    const broken = render(FLOW, false);
    await waitFor(() => expect(frame.draw).toHaveBeenCalled());
    frame.smash();
    await expect(broken).rejects.toMatchObject({ kind: "draw" });
  });
});

describe("멈춤 표시", () => {
  const PREFIX = `dodok.mermaidStuck.${packageJson.dependencies.mermaid}.`;
  const keys = () => Object.keys(localStorage).filter((k) => k.startsWith("dodok.mermaidStuck"));
  /** 시험이 끝날 때까지 끝나지 않는 그리기 */
  const paused: ((svg: string) => void)[] = [];
  const pause = () => new Promise<string>((resolve) => paused.push(resolve));
  /** 화면이 막힌 시간 — 시계만 가고 타이머는 돌지 않는다 */
  let skew = 0;
  const block = (ms: number) => {
    skew += ms;
    vi.setSystemTime(Date.now() + ms);
  };
  const flush = () => vi.advanceTimersByTimeAsync(0);
  let visibility: DocumentVisibilityState = "visible";
  const show = (next: DocumentVisibilityState) => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  /** 다른 탭 — 저장소만 함께 쓴다. 알림(storage)은 남의 탭이 바꾼 것만 온다 */
  const other = {
    write: (key: string, at = Date.now()) => {
      localStorage.setItem(key, `${at}:다른탭`);
      window.dispatchEvent(new StorageEvent("storage", { key }));
    },
    erase: (key: string) => {
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent("storage", { key }));
    },
  };
  /** 그 원문의 열쇠 — 한 번 그리며 무엇을 적는지 본다 */
  const keyOf = async (source: string) => {
    let key = "";
    const spy = fakeFrame(() => {
      key = keys().find((k) => !before.includes(k))!;
      return Promise.resolve(SVG);
    });
    const before = keys();
    await createMermaidRenderer(openInOrder(spy))(source, false);
    return key;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    skew = 0;
    visibility = "visible";
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + skew);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  });
  afterEach(async () => {
    window.dispatchEvent(new Event("pageshow")); // 떠난 것으로 끝난 시험이 다음 시험까지 적지 않게 두지 않도록
    while (paused.length > 0) {
      paused.pop()!(SVG);
      await flush();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("그리기 직전에 판과 해시의 열쇠로 적고, 틀을 불러오는 동안은 적지 않는다 — 원문은 저장하지 않는다", async () => {
    let ready = (() => {}) as (frame: MermaidFrame) => void;
    const open = vi.fn(() => new Promise<MermaidFrame>((resolve) => (ready = resolve)));
    const source = "flowchart TD\n  비밀[대화 내용]";
    const result = createMermaidRenderer(open)(source, false);
    await flush();
    expect(open).toHaveBeenCalled();
    expect(keys()).toEqual([]);
    let raw: [string, string][] = [];
    ready(
      fakeFrame(() => {
        raw = Object.entries(localStorage) as [string, string][];
        return Promise.resolve(SVG);
      }),
    );
    await result;
    expect(raw).toHaveLength(1);
    expect(raw[0]![0].startsWith(PREFIX)).toBe(true);
    expect(raw[0]![0].slice(PREFIX.length)).toMatch(new RegExp(`^[0-9a-z]+:${source.length}$`));
    expect(raw[0]![1].startsWith(String(Date.now()))).toBe(true);
    expect(raw.flat().join()).not.toMatch(/비밀|대화 내용|flowchart/);
    expect(keys()).toEqual([]);
  });

  it("그리는 동안 1초마다 살아 있다고 고쳐 적는다", async () => {
    void createMermaidRenderer(openInOrder(fakeFrame(pause)))(FLOW, false).catch(() => {});
    await flush();
    const at = () => Number.parseInt(localStorage.getItem(keys()[0]!)!);
    const start = at();
    await vi.advanceTimersByTimeAsync(BEAT_MS * 5);
    expect(BEAT_MS).toBe(1_000);
    expect(at() - start).toBe(5_000);
  });

  it.each([
    ["다 그리면", () => Promise.resolve(SVG)],
    ["문법 오류여도", () => Promise.reject(new Error("문법 오류"))],
  ])("%s 지운다", async (_, draw) => {
    await createMermaidRenderer(openInOrder(fakeFrame(draw)))(FLOW, false).catch(() => {});
    expect(keys()).toEqual([]);
  });

  it("화면이 산 채 30초를 넘긴 것은 느린 망이다 — 「load」로 거절하고 표시가 없다", async () => {
    const result = createMermaidRenderer(openInOrder(fakeFrame(pause)))(FLOW, false);
    const rejected = expect(result).rejects.toMatchObject({ kind: "load" });
    await vi.advanceTimersByTimeAsync(MERMAID_DRAW_MS - 1);
    expect(keys()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(keys()).toEqual([]);
  });

  it("10초 넘게 막혔다 끝났으면 그림은 보이되 표시는 남는다 — 딱 10초는 아니다", async () => {
    expect(FROZEN_MS).toBe(10_000);
    const slow = (ms: number) =>
      openInOrder(
        fakeFrame(() => {
          block(ms);
          return Promise.resolve(SVG);
        }),
      );
    await createMermaidRenderer(slow(FROZEN_MS))("딱 한도", false);
    expect(keys()).toEqual([]);
    await expect(createMermaidRenderer(slow(FROZEN_MS + 1))("한도 넘음", false)).resolves.toBe(SVG);
    expect(keys()).toHaveLength(1);
  });

  it("막혔다 풀린 뒤에도 끝나지 않아 버린 그림은 「stuck」 — 표시는 막히기 전 시각 그대로 낡는다", async () => {
    const result = createMermaidRenderer(openInOrder(fakeFrame(pause)))(FLOW, false);
    const rejected = expect(result).rejects.toMatchObject({ kind: "stuck" });
    await vi.advanceTimersByTimeAsync(BEAT_MS * 2);
    const before = localStorage.getItem(keys()[0]!);
    block(FROZEN_MS + 1);
    await vi.advanceTimersByTimeAsync(MERMAID_DRAW_MS);
    await rejected;
    expect(localStorage.getItem(keys()[0]!)).toBe(before);
  });

  it("가려진 동안의 틈은 세지 않는다 — 다시 보인 뒤의 알림이 타이머보다 늦게 와도", async () => {
    const frame = fakeFrame(pause);
    void createMermaidRenderer(openInOrder(frame))(FLOW, false).catch(() => {});
    await flush();
    show("hidden");
    block(60_000);
    visibility = "visible"; // 타이머가 visibilitychange 보다 먼저 돈다
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    show("visible");
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    window.dispatchEvent(new Event("pagehide"));
    expect(keys()).toEqual([]);
  });

  it("보이는 채 막혔으면, 막힌 동안 탭을 옮겼어도 멈춤이다", async () => {
    void createMermaidRenderer(openInOrder(fakeFrame(pause)))(FLOW, false).catch(() => {});
    await flush();
    block(FROZEN_MS + 1);
    show("hidden");
    window.dispatchEvent(new Event("pagehide"));
    expect(keys()).toHaveLength(1);
  });

  it("그리던 중에 떠나면 지우고, 떠난 뒤에는 적지 않는다 — 돌아오면 다시 적는다", async () => {
    const render = createMermaidRenderer(
      openInOrder(
        fakeFrame((source) =>
          source === "첫째" ? new Promise((r) => setTimeout(() => r(SVG), 500)) : pause(),
        ),
      ),
    );
    void render("첫째", false);
    void render("둘째", false).catch(() => {});
    await flush();
    expect(keys()).toHaveLength(1);
    window.dispatchEvent(new Event("pagehide"));
    expect(keys()).toEqual([]);
    await vi.advanceTimersByTimeAsync(BEAT_MS * 2);
    expect(keys()).toEqual([]);
    block(60_000); // 뒤로 가기로 돌아온 화면 — 얼어 있던 시간은 멈춤이 아니다
    window.dispatchEvent(new Event("pageshow"));
    expect(keys()).toHaveLength(1);
    window.dispatchEvent(new Event("pagehide"));
    expect(keys()).toEqual([]);
  });

  it("다른 탭이 그리는 중인 원문은 지워지기를 기다렸다가 그린다 — 뒤의 그림은 막지 않는다", async () => {
    const key = await keyOf(FLOW);
    other.write(key);
    const frame = fakeFrame();
    const render = createMermaidRenderer(openInOrder(frame));
    const waited = render(FLOW, false);
    await expect(render("다른 원문", false)).resolves.toBe(SVG);
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(BEAT_MS);
      other.write(key);
    }
    expect(frame.draw.mock.calls).toEqual([["다른 원문", false]]);
    other.erase(key);
    await expect(waited).resolves.toBe(SVG);
    expect(frame.draw).toHaveBeenCalledWith(FLOW, false);
  });

  it("지웠다는 알림이 오지 않아도 1초 안에 알아차린다", async () => {
    const key = await keyOf(FLOW);
    other.write(key);
    const waited = createMermaidRenderer(openInOrder(fakeFrame()))(FLOW, false);
    await flush();
    localStorage.removeItem(key);
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    await expect(waited).resolves.toBe(SVG);
  });

  it("기다리던 표시가 낡으면(15초) 틀도 만들지 않고 「stuck」으로 막는다", async () => {
    expect(LIVE_MS).toBe(15_000);
    other.write(await keyOf(FLOW));
    const open = openInOrder(fakeFrame());
    const settled = vi.fn();
    const waited = createMermaidRenderer(open)(FLOW, true).catch(settled);
    await vi.advanceTimersByTimeAsync(LIVE_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waited;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: "stuck" }));
    expect(settled.mock.calls[0]![0]).toBeInstanceOf(MermaidError);
    expect(open).not.toHaveBeenCalled();
  });

  it("「다이어그램 표시」는 낡은 표시를 넘겨 그리고, 끝나면 표시가 풀린다", async () => {
    const key = await keyOf(FLOW);
    other.write(key, Date.now() - LIVE_MS);
    const render = createMermaidRenderer(openInOrder(fakeFrame()));
    await expect(render(FLOW, false)).rejects.toMatchObject({ kind: "stuck" });
    await expect(render(FLOW, false, true)).resolves.toBe(SVG);
    expect(keys()).toEqual([]);
    await expect(render(FLOW, true)).resolves.toBe(SVG);
  });

  it("「다이어그램 표시」가 또 멈추면 다시 막힌다", async () => {
    const key = await keyOf(FLOW);
    other.write(key, Date.now() - LIVE_MS);
    const render = createMermaidRenderer(
      openInOrder(
        fakeFrame(() => {
          block(FROZEN_MS + 1);
          return Promise.resolve(SVG);
        }),
      ),
    );
    await expect(render(FLOW, false, true)).resolves.toBe(SVG);
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    await expect(render(FLOW, false)).rejects.toMatchObject({ kind: "stuck" });
  });

  it("「다이어그램 표시」도 다른 탭이 그리는 중이면 기다리고, 그 탭이 멈추면 막는다", async () => {
    const key = await keyOf(FLOW);
    other.write(key, Date.now() - LIVE_MS);
    const frame = fakeFrame();
    const render = createMermaidRenderer(openInOrder(frame));
    const blocker = render("앞 그림", false);
    const pressed = render(FLOW, false, true);
    const rejected = expect(pressed).rejects.toMatchObject({ kind: "stuck" });
    other.write(key); // 차례가 오기 전에 다른 탭이 먼저 눌렀다
    await blocker;
    await vi.advanceTimersByTimeAsync(LIVE_MS);
    await rejected;
    expect(frame.draw).toHaveBeenCalledTimes(1);
  });

  it("남의 열쇠를 지우거나 되살리지 않는다", async () => {
    const mine = await keyOf(FLOW);
    const theirs = await keyOf("남의 원문");
    other.write(theirs);
    let end = (() => {}) as (svg: string) => void;
    const result = createMermaidRenderer(openInOrder(fakeFrame(() => new Promise((r) => (end = r)))))(
      FLOW,
      false,
    );
    await flush();
    expect(keys().sort()).toEqual([mine, theirs].sort());
    other.erase(theirs);
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    expect(keys()).toEqual([mine]);
    // 같은 원문을 함께 시작한 탭이 뒤에 적었다 — 그 탭의 것이 된 표시는 고쳐 적지도 지우지도 않는다
    other.write(mine);
    const value = localStorage.getItem(mine);
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    expect(localStorage.getItem(mine)).toBe(value);
    end(SVG);
    await result;
    expect(localStorage.getItem(mine)).toBe(value);
  });

  it("멈췄다 풀린 탭은 그사이 남이 지운 표시를 되살리지 않는다", async () => {
    void createMermaidRenderer(openInOrder(fakeFrame(pause)))(FLOW, false).catch(() => {});
    await flush();
    block(FROZEN_MS + 1);
    other.erase(keys()[0]!);
    await vi.advanceTimersByTimeAsync(BEAT_MS * 3);
    expect(keys()).toEqual([]);
  });

  it("적을 때 판이 다른 열쇠와 50개를 넘은 오래된 열쇠를 치운다 — 다른 저장값은 두고", async () => {
    const now = Date.now();
    for (let i = 0; i < 60; i++) localStorage.setItem(`${PREFIX}${i}:1`, `${now - 100_000 + i}:x`);
    localStorage.setItem("dodok.mermaidStuck.0.0.0.abc:1", `${now}:x`);
    localStorage.setItem("dodok.theme", "dark");
    void createMermaidRenderer(openInOrder(fakeFrame(pause)))(FLOW, false).catch(() => {});
    await flush();
    const left = keys();
    expect(left).toHaveLength(50);
    expect(left).not.toContain("dodok.mermaidStuck.0.0.0.abc:1");
    expect(left).not.toContain(`${PREFIX}10:1`);
    expect(left).toContain(`${PREFIX}11:1`);
    expect(localStorage.getItem("dodok.theme")).toBe("dark");
  });

  it.each(["", "x", "{", "null", "NaN:a"])("깨진 값(%j)은 없는 것으로 보고 그린다", async (value) => {
    localStorage.setItem(await keyOf(FLOW), value);
    await expect(createMermaidRenderer(openInOrder(fakeFrame()))(FLOW, false)).resolves.toBe(SVG);
    expect(keys()).toEqual([]);
  });

  it("시계를 되돌려 미래가 된 표시를 끝없이 기다리지 않는다", async () => {
    other.write(await keyOf(FLOW), Date.now() + 86_400_000);
    await expect(createMermaidRenderer(openInOrder(fakeFrame()))(FLOW, false)).rejects.toMatchObject({
      kind: "stuck",
    });
  });

  it("저장소를 못 써도 그린다", async () => {
    const fail = () => {
      throw new Error("저장소 없음");
    };
    for (const name of ["getItem", "setItem", "removeItem", "key"] as const)
      vi.spyOn(Storage.prototype, name).mockImplementation(fail);
    const render = createMermaidRenderer(openInOrder(fakeFrame()));
    await expect(render(FLOW, false)).resolves.toBe(SVG);
    await expect(render(FLOW, false, true)).resolves.toBe(SVG);
  });
});

describe("openMermaidFrame", () => {
  it("틀의 CSP 와 sandbox — 조각을 받지 못하면 틀을 걷는다", async () => {
    const opening = openMermaidFrame();
    const frame = document.querySelector("iframe")!;
    const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
    // 정확히 이 문자열이어야 한다: 출처를 하나라도 더하면 에이전트 글이 그리로 요청을 낼 수 있다
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")).toBe(
      `default-src 'none'; script-src 'self' ${location.origin}; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`,
    );
    // CSP 는 그 뒤에 오는 것에만 걸린다
    expect(doc.querySelector("meta[http-equiv] ~ script[type=module]")).not.toBeNull();
    expect(doc.scripts).toHaveLength(1);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(frame).not.toBeVisible();
    await expect(opening).rejects.toThrow("Mermaid를 불러오지 못했습니다");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("틀이 딴 문서로 바뀌면(다시 load) `broken` 이 거절된다", async () => {
    const opening = openMermaidFrame();
    const frame = document.querySelector("iframe")!;
    frame.contentWindow!.dodokMermaidDraw = () => Promise.resolve(SVG);
    const { broken, remove } = await opening;
    const smashed = vi.fn();
    broken.catch(smashed);
    await Promise.resolve();
    expect(smashed).not.toHaveBeenCalled();
    frame.dispatchEvent(new Event("load"));
    await expect(broken).rejects.toThrow("그리는 틀이 바뀌었다");
    remove();
  });
});

describe("dodokMermaidDraw (틀 안)", () => {
  const draw = window.dodokMermaidDraw!;
  beforeEach(() => {
    pkg.render.mockResolvedValue({ svg: SVG });
    pkg.parse.mockResolvedValue({ diagramType: "mindmap" });
  });
  afterEach(() => void Object.values(pkg).forEach((f) => f.mockReset()));
  const lines = (count: number, first = "mindmap") =>
    [first, ...Array.from({ length: count - 1 }, (_, i) => `  ${i}`)].join("\n\n");

  it("안전한 설정으로 그리고, 원문이 HTML 라벨을 켜지 못하게 한다", async () => {
    await expect(draw(FLOW, false)).resolves.toBe(SVG);
    await draw(FLOW, true);
    expect(pkg.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: "strict",
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        suppressErrorRendering: true,
        secure: expect.arrayContaining(["secure", "securityLevel", "maxTextSize", "maxEdges", "htmlLabels"]),
      }),
    );
    expect(pkg.initialize.mock.calls.map(([c]) => c.theme)).toEqual(["default", "dark"]);
    expect(new Set(pkg.render.mock.calls.map(([id]) => id)).size).toBe(2);
  });

  it("그릴 때 쓴 자리를 문서에 남기지 않는다 — 실패해도", async () => {
    const before = document.body.childElementCount;
    pkg.render.mockRejectedValue(new Error("문법 오류"));
    await expect(draw(FLOW, false)).rejects.toThrow("문법 오류");
    expect(document.body.childElementCount).toBe(before);
  });

  it("mindmap 은 빈 줄을 뺀 100줄까지 — 종류는 Mermaid 가 정한다", async () => {
    expect(MINDMAP_MAX_LINES).toBe(100);
    await expect(draw(lines(100), false)).resolves.toBe(SVG);
    await expect(draw(lines(101), false)).rejects.toThrow("너무 긴 mindmap");
    await expect(draw(lines(101, '%%{init: {"theme": "dark"}}%% mindmap'), false)).rejects.toThrow();
    expect(pkg.render).toHaveBeenCalledTimes(1);
    pkg.parse.mockResolvedValue({ diagramType: "flowchart-v2" });
    await expect(draw(lines(101, "flowchart TD\n  mindmap"), false)).resolves.toBe(SVG);
  });
});

describe("MermaidBlock", () => {
  const FAILED = "다이어그램을 표시하지 못했습니다";
  const STUCK = "이전에 이 다이어그램을 표시하다가 화면이 멈췄습니다";
  const UNLOADED = "다이어그램을 불러오지 못했습니다";
  const revoke = vi.fn();
  let urls = 0;
  beforeEach(() => {
    urls = 0;
    // jsdom 에는 blob 주소가 없다
    URL.createObjectURL = vi.fn(() => `blob:test/${++urls}`);
    URL.revokeObjectURL = revoke;
  });
  afterEach(() => {
    delete (URL as Partial<typeof URL>).createObjectURL;
    delete (URL as Partial<typeof URL>).revokeObjectURL;
    vi.restoreAllMocks();
    revoke.mockReset();
  });
  const block = (render: MermaidRenderer, code = FLOW) => (
    <MermaidBlock code={code} language="mermaid" isIncomplete={false} render={render} />
  );

  it("그린 SVG 는 문서에 넣지 않고 blob 주소의 그림으로 보인다 — 크기는 viewBox, 사라지면 주소를 거둔다", async () => {
    const { container, unmount } = renderUi(block(() => Promise.resolve(SVG)));
    expect(container.querySelector("pre")).toHaveTextContent("flowchart TD");
    const img = await screen.findByRole("img", { name: "다이어그램" });
    expect(img).toHaveAttribute("src", "blob:test/1");
    expect(img).toHaveAttribute("width", "320");
    expect(img).toHaveAttribute("height", "160");
    expect(container.querySelector("svg text")).toBeNull();
    expect(container.querySelector("pre")).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe("image/svg+xml");
    unmount();
    expect(revoke).toHaveBeenCalledWith("blob:test/1");
  });

  it("「코드」·「다이어그램」으로 바꿔 보고, 「코드 복사」는 원문을 복사한다 — 바꿔도 초점이 남는다", async () => {
    const user = userEvent.setup();
    const { container } = renderUi(block(() => Promise.resolve(SVG)));
    await user.click(await screen.findByRole("button", { name: "코드" }));
    expect(screen.queryByRole("img", { name: "다이어그램" })).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe(FLOW);
    const back = screen.getByRole("button", { name: "다이어그램" });
    expect(back).toHaveFocus();
    await user.click(back);
    expect(screen.getByRole("img", { name: "다이어그램" })).toBeInTheDocument();
    const copy = screen.getByRole("button", { name: "코드 복사" });
    expect(copy).not.toHaveAttribute("title");
    await user.hover(copy);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("코드 복사");
    await user.click(copy);
    await expect(navigator.clipboard.readText()).resolves.toBe(FLOW);
  });

  it.each<[string, string, () => Promise<MermaidFrame>]>([
    ["너무 긴 원문", "a".repeat(MERMAID_MAX_CHARS + 1), () => Promise.resolve(fakeFrame())],
    ["그리기 예외", FLOW, () => Promise.resolve(fakeFrame(() => Promise.reject(new Error("문법 오류"))))],
    ["크기를 모르는 SVG", FLOW, () => Promise.resolve(fakeFrame(() => Promise.resolve("<svg></svg>")))],
  ])("%s → 코드와 「다이어그램을 표시하지 못했습니다」", async (_, code, open) => {
    const { container } = renderUi(block(createMermaidRenderer(open), code));
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(container.querySelector("pre")?.textContent).toBe(code);
    expect(screen.queryByRole("img", { name: "다이어그램" })).toBeNull();
    // 다시 그려도 같은 원문이다 — 다시 그리는 단추도 없다
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["코드 복사"]);
  });

  const fail = (kind: "stuck" | "load") => Promise.reject(new MermaidError(kind, "실패"));
  it.each([
    ["stuck", STUCK, "다이어그램 표시", true],
    ["load", UNLOADED, "다시 시도", false],
  ] as const)("%s → 「%s」와 「%s」 — 누르면 그 그림만 다시 그린다", async (kind, text, name, anyway) => {
    const user = userEvent.setup();
    let end = (() => {}) as (svg: string) => void;
    const render = vi
      .fn<MermaidRenderer>(() => new Promise((r) => (end = r)))
      .mockImplementationOnce(() => fail(kind))
      .mockImplementationOnce(() => fail(kind));
    const { container } = renderUi(
      <>
        {block(render)}
        {block(render, "옆 그림")}
      </>,
    );
    const buttons = await screen.findAllByRole("button", { name });
    expect(buttons).toHaveLength(2);
    expect(screen.getAllByText(text)).toHaveLength(2);
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe(FLOW);
    expect(buttons[0]!.className).toContain("[@media(hover:none)]:h-11");
    await user.click(buttons[0]!);
    expect(render.mock.calls.slice(2)).toEqual([[FLOW, false, anyway]]);
    // 그리는 동안 단추는 초점을 쥔 채 잠긴다 — 두 번 눌러도 한 번이다
    expect(buttons[0]).toHaveFocus();
    expect(buttons[0]).toHaveAttribute("aria-disabled", "true");
    await user.click(buttons[0]!);
    expect(render).toHaveBeenCalledTimes(3);
    act(() => end(SVG));
    expect(await screen.findByRole("img", { name: "다이어그램" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "코드" })).toHaveFocus();
  });

  it("다시 그려도 못 그리면 단추가 초점을 쥔 채 다시 눌린다. 문법 오류로 바뀌면 초점은 블록 안에 남는다", async () => {
    const user = userEvent.setup();
    const render = vi
      .fn<MermaidRenderer>(() => Promise.reject(new MermaidError("draw", "문법 오류")))
      .mockImplementationOnce(() => fail("load"))
      .mockImplementationOnce(() => fail("load"));
    renderUi(block(render));
    const button = await screen.findByRole("button", { name: "다시 시도" });
    await user.click(button);
    await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled", "true"));
    expect(button).toHaveFocus();
    await user.click(button);
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
    expect(screen.getByRole("button", { name: "코드 복사" })).toHaveFocus();
  });

  it("다시 그리는 동안 다른 데로 옮긴 초점은 빼앗지 않는다", async () => {
    const user = userEvent.setup();
    let end = (() => {}) as (svg: string) => void;
    const render = vi
      .fn<MermaidRenderer>(() => new Promise((r) => (end = r)))
      .mockImplementationOnce(() => fail("load"));
    renderUi(block(render));
    await user.click(await screen.findByRole("button", { name: "다시 시도" }));
    const copy = screen.getByRole("button", { name: "코드 복사" });
    act(() => copy.focus());
    act(() => end(SVG));
    await screen.findByRole("img", { name: "다이어그램" });
    expect(copy).toHaveFocus();
  });

  it("다시 그리는 동안 글이 바뀌면 늦게 온 옛 그림이 새 그림을 밀어내지 않는다", async () => {
    const user = userEvent.setup();
    let end = (() => {}) as (svg: string) => void;
    const render = vi
      .fn<MermaidRenderer>(() => Promise.resolve(SVG))
      .mockImplementationOnce(() => fail("load"))
      .mockImplementationOnce(() => new Promise((r) => (end = r)));
    const { rerender } = renderUi(block(render));
    await user.click(await screen.findByRole("button", { name: "다시 시도" }));
    rerender(block(render, "flowchart TD\n  C[고친 글]"));
    const shown = (await screen.findByRole("img", { name: "다이어그램" })).getAttribute("src");
    await act(async () => end(SVG));
    expect(screen.getByRole("img", { name: "다이어그램" })).toHaveAttribute("src", shown);
  });

  it("고친 글에는 새 그림이 나올 때까지 옛 그림이 아니라 새 코드를 보인다", async () => {
    const edited = "flowchart TD\n  C[고친 글]";
    const render: MermaidRenderer = (source) =>
      source === FLOW ? Promise.resolve(SVG) : new Promise(() => {});
    const { container, rerender } = renderUi(block(render));
    await screen.findByRole("img", { name: "다이어그램" });
    rerender(block(render, edited));
    expect(screen.queryByRole("img", { name: "다이어그램" })).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe(edited);
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it("브라우저가 그림을 읽지 못해도 코드로 돌아간다", async () => {
    const { container } = renderUi(block(() => Promise.resolve(SVG)));
    const img = await screen.findByRole("img", { name: "다이어그램" });
    act(() => void img.dispatchEvent(new Event("error")));
    expect(screen.getByText(FAILED)).toBeInTheDocument();
    expect(container.querySelector("pre")?.textContent).toBe(FLOW);
  });

  it("어두운 화면으로 바뀌면 다시 그린다", async () => {
    let dark = false;
    const listeners = new Set<() => void>();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          get matches() {
            return dark;
          },
          media: query,
          addEventListener: (_: string, l: () => void) => listeners.add(l),
          removeEventListener: (_: string, l: () => void) => listeners.delete(l),
        }) as unknown as MediaQueryList,
    );
    const render = vi.fn<MermaidRenderer>(() => Promise.resolve(SVG));
    const { unmount } = renderUi(block(render));
    await screen.findByRole("img", { name: "다이어그램" });
    expect(render.mock.calls).toEqual([[FLOW, false]]);
    dark = true;
    act(() => listeners.forEach((l) => l()));
    await waitFor(() =>
      expect(render.mock.calls).toEqual([
        [FLOW, false],
        [FLOW, true],
      ]),
    );
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "다이어그램" })).toHaveAttribute("src", "blob:test/2"),
    );
    unmount();
    expect(listeners.size).toBe(0);
  });

  it("가상 목록이 지웠다 다시 그린 블록은 처음부터 그림이다 — 높이가 튀지 않는다", async () => {
    const render = vi.fn<MermaidRenderer>(() => Promise.resolve(SVG));
    const first = renderUi(block(render));
    await screen.findByRole("img", { name: "다이어그램" });
    first.unmount();
    renderUi(block(render));
    expect(screen.getByRole("img", { name: "다이어그램" })).toBeInTheDocument();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("확정된 본문의 mermaid 펜스는 그림, 스트리밍 본문은 코드로만 — 불러오지 않는다", async () => {
    const frame = fakeFrame();
    vi.mocked(openMermaidFrame).mockClear().mockResolvedValueOnce(frame);
    const md = `\`\`\`mermaid\n${FLOW}\n\`\`\``;
    const streaming = renderWithClient(<MessageBody bodyMd={md} streaming caret />);
    expect(streaming.container.querySelector("pre")).toHaveTextContent("flowchart TD");
    expect(streaming.container.querySelector('[data-slot="mermaid-block"]')).toBeNull();
    expect(openMermaidFrame).not.toHaveBeenCalled();
    const done = renderWithClient(<MessageBody bodyMd={md} />);
    expect(await screen.findByRole("img", { name: "다이어그램" })).toBeInTheDocument();
    // 폭 상한(styles.css)이 잡는 자리 — 본문 덩어리다
    expect(done.container.querySelector('[data-slot="mermaid-block"]')?.parentElement?.parentElement).toBe(
      done.container.querySelector('[data-slot="message-body"]'),
    );
    expect(frame.draw).toHaveBeenCalledTimes(1);
    expect(streaming.container.querySelector("img")).toBeNull();
  });
});
