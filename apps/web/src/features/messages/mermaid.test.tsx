import { act, render as renderUi, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithClient } from "../../../test/messages";
import { createMermaidRenderer, isUnsafeMermaid, MERMAID_MAX_CHARS, type MermaidRenderer } from "./mermaid";
import { MermaidBlock } from "./MermaidBlock";
import { MessageBody } from "./MessageBody";

const FLOW = "flowchart TD\n  A[로그인] --> B{세션}";
const SVG = '<svg viewBox="0 0 320 160"><text>로그인</text></svg>';

/** 앱이 쓰는 렌더러(MessageBody 안)가 부르는 패키지 — jsdom 에는 글자를 재는 API 가 없어 실물은 그리지 못한다 */
const pkg = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({ default: pkg }));

type Mermaid = Awaited<ReturnType<Parameters<typeof createMermaidRenderer>[0]>>;
function fakeMermaid(draw: (id: string, source: string) => Promise<{ svg: string }>) {
  const initialize = vi.fn();
  const render = vi.fn(draw);
  const load = vi.fn(() => Promise.resolve({ initialize, render } as unknown as Mermaid));
  return { initialize, render, load };
}

describe("isUnsafeMermaid", () => {
  it.each([
    ["그림 노드", 'flowchart TD\n  A@{ img: "https://x.test/a.png" }'],
    ["그림 노드(대문자·공백)", 'flowchart TD\n  A@{ IMG  : "https://x.test/a.png" }'],
    ["그림 노드(따옴표 키)", 'flowchart TD\n  A@{ "img": "https://x.test/a.png" }'],
    ["그림 노드(YAML 이스케이프)", 'flowchart TD\n  A@{ "\\x69mg": "https://x.test/a.png" }'],
    ["url(", "flowchart TD\n  style A fill:url(https://x.test)"],
    ["url((대문자·공백)", "flowchart TD\n  style A fill:URL (https://x.test)"],
    ["url((CSS 이스케이프)", "flowchart TD\n  style A fill:\\75 rl(https://x.test)"],
    ["image-set(", 'flowchart TD\n  style A background:image-set("https://x.test/a.png" 1x)'],
    ["@import", "flowchart TD\n  classDef x @import 'https://x.test/a.css'"],
    ["@import(대문자·공백)", "flowchart TD\n  classDef x @ IMPORT 'https://x.test/a.css'"],
    ["<img", 'flowchart TD\n  A["<img src=x>"]'],
    ["<img(대문자·공백)", 'flowchart TD\n  A["< IMG src=x>"]'],
    ["<img(엔티티)", 'flowchart TD\n  A["&lt;img src=x&gt;"]'],
    ["<video", 'flowchart TD\n  A["<video src=https://x.test/a.mp4>"]'],
    ["지시문", '%%{init: {"theme": "dark"}}%%\nflowchart TD\n  A'],
    ["지시문(공백)", '%%  { INIT: {"theme": "dark"}}%%\nflowchart TD\n  A'],
    ["머리 설정", "---\nconfig:\n  theme: dark\n---\nflowchart TD\n  A"],
    ["머리 설정(앞 공백)", "\n  ---\nconfig:\n  theme: dark\n  ---\nflowchart TD\n  A"],
    [
      "sequence 의 아이콘 주소",
      'sequenceDiagram\n  participant A\n  properties A: {"icon": "https://x.test/a.png"}',
    ],
    ["sequence 의 문서 읽기", "sequenceDiagram\n  participant A\n  DETAILS A: some-element-id"],
    ["너무 긴 글", "a".repeat(MERMAID_MAX_CHARS + 1)],
  ])("%s → 그리지 않는다", (_, source) => {
    expect(isUnsafeMermaid(source)).toBe(true);
  });

  it.each([
    ["flowchart", FLOW],
    ["sequence", "sequenceDiagram\n  A->>B: 요청\n  B-->>A: 200 OK\n  Note over A,B: 세션"],
    ["라벨의 주소 글", 'flowchart TD\n  A["https://x.test/a.png"] --> B[다음]'],
    ["라벨의 줄바꿈", 'flowchart TD\n  A["첫 줄<br/>둘째 줄\\n셋째"]'],
    ["사다리꼴 모양의 역슬래시", "flowchart TD\n  A[/입력\\] --> B[\\출력/]"],
    ["도형 지정", "flowchart TD\n  A@{ shape: rounded, label: 시작 }"],
    ["주석", "flowchart TD\n  %% 설명\n  A --> B"],
    ["상태 설명", "stateDiagram-v2\n  details : 자세히\n  [*] --> details"],
    ["딱 한도", "a".repeat(MERMAID_MAX_CHARS)],
  ])("%s → 그린다", (_, source) => {
    expect(isUnsafeMermaid(source)).toBe(false);
  });
});

describe("createMermaidRenderer", () => {
  it("두 번 그려도 한 번만 불러오고, 안전한 설정으로 초기화한다", async () => {
    const m = fakeMermaid(() => Promise.resolve({ svg: SVG }));
    const render = createMermaidRenderer(m.load);
    expect(m.load).not.toHaveBeenCalled();
    await expect(render(FLOW, false)).resolves.toBe(SVG);
    await render(FLOW, true);
    expect(m.load).toHaveBeenCalledTimes(1);
    expect(m.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: "strict",
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        suppressErrorRendering: true,
      }),
    );
    expect(m.initialize.mock.calls.map(([c]) => c.theme)).toEqual(["default", "dark"]);
    const ids = m.render.mock.calls.map(([id]) => id);
    expect(new Set(ids).size).toBe(2);
  });

  it("함께 부르면 차례대로 그린다 — 앞 것이 실패해도 뒤 것은 그린다", async () => {
    const log: string[] = [];
    const m = fakeMermaid(async (_, source) => {
      log.push(`시작 ${source}`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`끝 ${source}`);
      if (source === "가") throw new Error("문법 오류");
      return { svg: SVG };
    });
    const render = createMermaidRenderer(m.load);
    const results = await Promise.allSettled([render("가", false), render("나", true)]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(log).toEqual(["시작 가", "끝 가", "시작 나", "끝 나"]);
  });

  it("그릴 때 쓴 자리를 문서에 남기지 않는다 — 실패해도", async () => {
    const before = document.body.childElementCount;
    const m = fakeMermaid(() => Promise.reject(new Error("문법 오류")));
    await expect(createMermaidRenderer(m.load)(FLOW, false)).rejects.toThrow("문법 오류");
    expect(document.body.childElementCount).toBe(before);
  });

  it("위험한 원문이면 불러오지도 않는다", async () => {
    const m = fakeMermaid(() => Promise.resolve({ svg: SVG }));
    await expect(createMermaidRenderer(m.load)('A@{ img: "https://x.test" }', false)).rejects.toThrow();
    expect(m.load).not.toHaveBeenCalled();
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
    pkg.initialize.mockReset();
    pkg.render.mockReset();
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

  it.each<[string, string, () => Promise<Mermaid>]>([
    ["위험한 원문", 'flowchart TD\n  A@{ img: "https://x.test/a.png" }', () => Promise.reject(new Error())],
    ["불러오기 실패", FLOW, () => Promise.reject(new Error("오프라인"))],
    [
      "그리기 예외",
      FLOW,
      () =>
        Promise.resolve({
          initialize: () => {},
          render: () => Promise.reject(new Error("문법 오류")),
        } as unknown as Mermaid),
    ],
    [
      "크기를 모르는 SVG",
      FLOW,
      () =>
        Promise.resolve({
          initialize: () => {},
          render: () => Promise.resolve({ svg: "<svg></svg>" }),
        } as unknown as Mermaid),
    ],
  ])("%s → 코드와 「다이어그램을 그리지 못했습니다」", async (name, code, loader) => {
    const load = vi.fn(loader);
    const { container } = renderUi(block(createMermaidRenderer(load), code));
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(container.querySelector("pre")?.textContent).toBe(code);
    expect(screen.queryByRole("img", { name: "다이어그램" })).toBeNull();
    expect(screen.queryByRole("button", { name: "그림" })).toBeNull();
    expect(screen.getByRole("button", { name: "코드 복사" })).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(name === "위험한 원문" ? 0 : 1);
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
    pkg.render.mockResolvedValue({ svg: SVG });
    const md = `\`\`\`mermaid\n${FLOW}\n\`\`\``;
    const streaming = renderWithClient(<MessageBody bodyMd={md} streaming caret />);
    expect(streaming.container.querySelector("pre")).toHaveTextContent("flowchart TD");
    expect(streaming.container.querySelector('[data-slot="mermaid-block"]')).toBeNull();
    const done = renderWithClient(<MessageBody bodyMd={md} />);
    expect(await screen.findByRole("img", { name: "다이어그램" })).toBeInTheDocument();
    // 폭 상한(styles.css)이 잡는 자리 — 본문 덩어리다
    expect(done.container.querySelector('[data-slot="mermaid-block"]')?.parentElement?.parentElement).toBe(
      done.container.querySelector('[data-slot="message-body"]'),
    );
    expect(pkg.render).toHaveBeenCalledTimes(1);
    expect(streaming.container.querySelector("img")).toBeNull();
  });
});
