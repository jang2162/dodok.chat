import { act, render as renderUi, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithClient } from "../../../test/messages";
import packageJson from "../../../package.json";
import {
  createMermaidRenderer,
  MERMAID_DRAW_MS,
  MERMAID_MAX_CHARS,
  MERMAID_STUCK_KEY,
  type MermaidRenderer,
} from "./mermaid";
import { MermaidBlock } from "./MermaidBlock";
import { MINDMAP_MAX_LINES } from "./mermaidDraw";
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

  it("10초 안에 끝나지 않으면 틀을 버리고 다음 그림으로 간다", async () => {
    vi.useFakeTimers();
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

describe("멈춤 표시", () => {
  const stored = () => JSON.parse(localStorage.getItem(MERMAID_STUCK_KEY) ?? "null")?.marks ?? [];
  /** 그리다 멈춘 탭을 흉내 낸다 — 끝나지 않는 그리기를 시작만 한다 */
  const startStuck = async (source: string) => {
    const frame = fakeFrame(() => new Promise(() => {}));
    void createMermaidRenderer(openInOrder(frame))(source, false).catch(() => {});
    await vi.waitFor(() => expect(frame.draw).toHaveBeenCalled(), { interval: 1 });
    return frame;
  };
  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("그리다 멈춘 원문은 다음에 틀도 만들지 않고, 다른 원문은 그린다", async () => {
    await startStuck(FLOW);
    const open = openInOrder(fakeFrame());
    const render = createMermaidRenderer(open);
    await expect(render(FLOW, true)).rejects.toThrow("지난번에 그리다 멈췄다");
    expect(open).not.toHaveBeenCalled();
    await expect(render(`${FLOW}  %%`, false)).resolves.toBe(SVG);
  });

  it("틀을 불러오는 동안은 적지 않고, 그리기 직전에 적는다", async () => {
    let ready = (() => {}) as (frame: MermaidFrame) => void;
    const open = vi.fn(() => new Promise<MermaidFrame>((resolve) => (ready = resolve)));
    const result = createMermaidRenderer(open)(FLOW, false);
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    expect(stored()).toEqual([]);
    let atDraw: unknown[] = [];
    ready(
      fakeFrame(() => {
        atDraw = stored();
        return Promise.resolve(SVG);
      }),
    );
    await result;
    expect(atDraw).toHaveLength(1);
  });

  it.each([
    ["다 그리면", () => Promise.resolve(SVG)],
    ["문법 오류여도", () => Promise.reject(new Error("문법 오류"))],
  ])("%s 지운다", async (_, draw) => {
    await createMermaidRenderer(openInOrder(fakeFrame(draw)))(FLOW, false).catch(() => {});
    expect(stored()).toEqual([]);
  });

  it("시간을 넘겨 끝났으면 그림은 보이되 표시는 남긴다 — 같은 스레드라 타이머는 그 뒤에야 돈다", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const slow = (ms: number) =>
      fakeFrame(() => {
        now += ms;
        return Promise.resolve(SVG);
      });
    await createMermaidRenderer(openInOrder(slow(MERMAID_DRAW_MS)))("딱 한도", false);
    expect(stored()).toEqual([]);
    await expect(
      createMermaidRenderer(openInOrder(slow(MERMAID_DRAW_MS + 1)))("한도 넘음", false),
    ).resolves.toBe(SVG);
    expect(stored()).toHaveLength(1);
  });

  it("10초 제한으로 버린 그림도 남긴다", async () => {
    vi.useFakeTimers();
    const result = createMermaidRenderer(openInOrder(fakeFrame(() => new Promise(() => {}))))(FLOW, false);
    result.catch(() => {});
    await vi.advanceTimersByTimeAsync(MERMAID_DRAW_MS);
    await expect(result).rejects.toThrow("너무 오래");
    expect(stored()).toHaveLength(1);
  });

  it("그리던 중에 탭을 떠나면 시간 안이면 지우고, 넘겼으면 남긴다", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    await startStuck("시간 안");
    now = MERMAID_DRAW_MS;
    window.dispatchEvent(new Event("pagehide"));
    expect(stored()).toEqual([]);
    await startStuck("시간 넘김");
    now += MERMAID_DRAW_MS + 1;
    window.dispatchEvent(new Event("pagehide"));
    expect(stored()).toHaveLength(1);
  });

  it("원문은 저장하지 않는다", async () => {
    await startStuck("flowchart TD\n  비밀[대화 내용]");
    const raw = Object.entries(localStorage).flat().join("\n");
    expect(stored()).toHaveLength(1);
    expect(raw).not.toMatch(/비밀|대화 내용|flowchart/);
  });

  it("50개까지, 넘으면 오래된 것부터 버린다", async () => {
    for (let i = 0; i <= 50; i++) await startStuck(`원문 ${i}`);
    expect(stored()).toHaveLength(50);
    const render = createMermaidRenderer(openInOrder(fakeFrame()));
    await expect(render("원문 1", false)).rejects.toThrow("멈췄다");
    await expect(render("원문 0", false)).resolves.toBe(SVG);
  });

  it("Mermaid 판이 다른 표시는 버린다 — 적힌 판은 package.json 과 같다", async () => {
    await startStuck(FLOW);
    const saved = JSON.parse(localStorage.getItem(MERMAID_STUCK_KEY)!);
    expect(saved.version).toBe(packageJson.dependencies.mermaid);
    localStorage.setItem(MERMAID_STUCK_KEY, JSON.stringify({ ...saved, version: "0.0.0" }));
    await expect(createMermaidRenderer(openInOrder(fakeFrame()))(FLOW, false)).resolves.toBe(SVG);
  });

  it.each(["{", "null", "[]", '{"version":1}', '{"version":"11.17.2","marks":{}}'])(
    "저장값이 깨졌으면(%s) 없는 것으로 보고 그린다",
    async (value) => {
      localStorage.setItem(MERMAID_STUCK_KEY, value);
      await expect(createMermaidRenderer(openInOrder(fakeFrame()))(FLOW, false)).resolves.toBe(SVG);
    },
  );

  it("저장소가 던져도 그린다", async () => {
    const fail = () => {
      throw new Error("저장소 없음");
    };
    for (const name of ["getItem", "setItem", "removeItem"] as const)
      vi.spyOn(Storage.prototype, name).mockImplementation(fail);
    await expect(createMermaidRenderer(openInOrder(fakeFrame()))(FLOW, false)).resolves.toBe(SVG);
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
    await expect(opening).rejects.toThrow("Mermaid 를 불러오지 못했다");
    expect(document.querySelector("iframe")).toBeNull();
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
  const FAILED = "다이어그램을 그리지 못했습니다";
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

  it("「코드」·「그림」으로 바꿔 보고, 「코드 복사」는 원문을 복사한다 — 바꿔도 초점이 남는다", async () => {
    const user = userEvent.setup();
    const { container } = renderUi(block(() => Promise.resolve(SVG)));
    await user.click(await screen.findByRole("button", { name: "코드" }));
    expect(screen.queryByRole("img", { name: "다이어그램" })).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe(FLOW);
    const back = screen.getByRole("button", { name: "그림" });
    expect(back).toHaveFocus();
    await user.click(back);
    expect(screen.getByRole("img", { name: "다이어그램" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "코드 복사" }));
    await expect(navigator.clipboard.readText()).resolves.toBe(FLOW);
  });

  it.each<[string, string, () => Promise<MermaidFrame>]>([
    ["너무 긴 원문", "a".repeat(MERMAID_MAX_CHARS + 1), () => Promise.resolve(fakeFrame())],
    ["불러오기 실패", FLOW, () => Promise.reject(new Error("오프라인"))],
    ["그리기 예외", FLOW, () => Promise.resolve(fakeFrame(() => Promise.reject(new Error("문법 오류"))))],
    ["크기를 모르는 SVG", FLOW, () => Promise.resolve(fakeFrame(() => Promise.resolve("<svg></svg>")))],
  ])("%s → 코드와 「다이어그램을 그리지 못했습니다」", async (_, code, open) => {
    const { container } = renderUi(block(createMermaidRenderer(open), code));
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(container.querySelector("pre")?.textContent).toBe(code);
    expect(screen.queryByRole("img", { name: "다이어그램" })).toBeNull();
    expect(screen.queryByRole("button", { name: "그림" })).toBeNull();
    expect(screen.getByRole("button", { name: "코드 복사" })).toBeInTheDocument();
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
