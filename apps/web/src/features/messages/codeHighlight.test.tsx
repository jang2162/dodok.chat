import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithClient } from "../../../test/messages";
import { createCodeHighlighter, type HighlightEngine, resolveLanguage } from "./codeHighlight";
import { InlineCodeWorker } from "./inlineCodeWorker";
import { MessageBody } from "./MessageBody";

vi.stubGlobal("Worker", InlineCodeWorker);

/**
 * 코드 블록의 토큰 글자 조각 — Streamdown 은 토큰마다 <span> 을 그리고 색을 `--sdm-c`(밝음)·`--shiki-dark`(어두움)
 * 변수로 싣는다. 하이라이트가 없으면 `--sdm-c: inherit` 한 조각이 줄 전체다
 */
function tokenSpans(block: Element) {
  return Array.from(block.querySelectorAll<HTMLElement>("pre code > span > span"));
}
/** 테마 색이 입혀진 토큰(`#` 으로 시작하는 색) — 하이라이트되지 않은 블록은 0 */
function coloredTokens(block: Element) {
  return tokenSpans(block).filter((s) => s.style.getPropertyValue("--sdm-c").startsWith("#"));
}
const blocks = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-streamdown="code-block"]'));

// 맨 앞에 둔다 — 앞에서 코드 블록을 하나라도 그렸으면 이 시험은 늘 통과한다
it("페이지에서 처음 그린 코드 블록도 칠하는 동안 틀이 그대로다", async () => {
  // MarkdownView 가 미리 청한 Streamdown 의 코드 본체가 다 올 때까지
  const dist = realpathSync("node_modules/streamdown/dist");
  const body = readdirSync(dist).find((name) => name.startsWith("highlighted-body"))!;
  await import(/* @vite-ignore */ pathToFileURL(join(dist, body)).href);
  await new Promise((next) => setTimeout(next));

  const { container } = renderWithClient(<MessageBody bodyMd={"```ts\nconst a = 1;\n```"} />);
  const pre = container.querySelector("pre");
  await waitFor(() => expect(coloredTokens(container).length).toBeGreaterThan(1));
  expect(container.querySelector("pre")).toBe(pre);
});

describe("코드 하이라이트 — 확정 메시지", () => {
  it("ts 코드 블록은 지연 로딩 뒤 밝음·어두움 두 테마 색으로 칠해진다", async () => {
    const { container } = renderWithClient(<MessageBody bodyMd={"```ts\nconst a: number = 1;\n```"} />);
    const [block] = blocks(container);
    await waitFor(() => expect(coloredTokens(block!).length).toBeGreaterThan(1));
    for (const s of coloredTokens(block!)) {
      expect(s.style.getPropertyValue("--shiki-dark")).toMatch(/^#/);
    }
    // 바탕은 앱의 코드 블록 틀 그대로 — 테마 바탕을 싣지 않는다
    const pre = block!.querySelector("pre")!;
    expect(pre.style.getPropertyValue("--sdm-bg")).toBe("transparent");
    expect(pre.style.getPropertyValue("--shiki-dark-bg")).toBe("");
    // 글자는 그대로다
    expect(block!.querySelector("pre")).toHaveTextContent("const a: number = 1;");
  });

  it("별칭(bash·py·yml·rs·js)도 칠해진다", async () => {
    const md = ["bash", "py", "yml", "rs", "js"].map((l) => `\`\`\`${l}\nx = "y" # 1\n\`\`\``).join("\n\n");
    const { container } = renderWithClient(<MessageBody bodyMd={md} />);
    await waitFor(() => {
      for (const b of blocks(container)) expect(coloredTokens(b).length).toBeGreaterThan(0);
    });
  });

  it("모르는 언어·언어 없음은 지금 모양 그대로 — 같은 메시지의 ts 블록이 칠해진 뒤에도", async () => {
    const { container } = renderWithClient(
      <MessageBody bodyMd={"```ts\nconst a = 1;\n```\n\n```brainfuck\n+++.\n```\n\n```\nplain\n```"} />,
    );
    const [ts, unknown, none] = blocks(container);
    await waitFor(() => expect(coloredTokens(ts!).length).toBeGreaterThan(0));
    for (const b of [unknown!, none!]) {
      expect(coloredTokens(b)).toHaveLength(0);
      expect(tokenSpans(b).map((s) => s.style.getPropertyValue("--sdm-c"))).toEqual(["inherit"]);
    }
  });
});

describe("코드 하이라이트 — 스트리밍 버블", () => {
  // 스트리밍 코드 블록은 끝으로 스크롤한다(Streamdown) — jsdom 요소에는 scrollTo 가 없다
  beforeEach(() => {
    HTMLElement.prototype.scrollTo = () => {};
  });
  afterEach(() => {
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  });

  it("스트리밍 중인 본문은 칠하지 않는다 — 옆의 확정 메시지가 칠해진 뒤에도", async () => {
    const md = "```ts\nconst a = 1;\n```";
    const { container } = renderWithClient(
      <>
        <div data-testid="static">
          <MessageBody bodyMd={md} />
        </div>
        <div data-testid="streaming">
          <MessageBody bodyMd={md} streaming caret />
        </div>
      </>,
    );
    const staticBlock = container.querySelector('[data-testid="static"] [data-streamdown="code-block"]');
    const streamBlock = container.querySelector('[data-testid="streaming"] [data-streamdown="code-block"]');
    await waitFor(() => expect(coloredTokens(staticBlock!).length).toBeGreaterThan(0));
    expect(coloredTokens(streamBlock!)).toHaveLength(0);
  });
});

describe("resolveLanguage", () => {
  it("언어 id·별칭을 대소문자·앞뒤 공백 무시로 푼다, 모르면 undefined", () => {
    expect(resolveLanguage("TS")).toBe("typescript");
    expect(resolveLanguage(" bash ")).toBe("shellscript");
    expect(resolveLanguage("zsh")).toBe("shellscript");
    expect(resolveLanguage("yml")).toBe("yaml");
    expect(resolveLanguage("tsx")).toBe("tsx");
    expect(resolveLanguage("brainfuck")).toBeUndefined();
    expect(resolveLanguage("")).toBeUndefined();
    // 객체 원형의 이름이 언어로 풀리면 안 된다
    expect(resolveLanguage("constructor")).toBeUndefined();
    expect(resolveLanguage("__proto__")).toBeUndefined();
  });
});

describe("createCodeHighlighter", () => {
  const RESULT = { tokens: [[{ content: "x", color: "#111111" }]] };
  const OPTS = { code: "x", language: "ts", themes: ["github-light", "github-dark"] as [string, string] };

  function fakeEngine(): HighlightEngine & { loadLanguage: ReturnType<typeof vi.fn> } {
    return { loadLanguage: vi.fn(async () => {}), tokens: vi.fn(() => RESULT) };
  }

  it("처음에는 null 을 내고 로딩이 끝나면 콜백으로, 그다음부터는 바로 결과를 낸다", async () => {
    const engine = fakeEngine();
    const load = vi.fn(async () => engine);
    const plugin = createCodeHighlighter(load);
    const cb = vi.fn();
    expect(plugin.highlight(OPTS, cb)).toBeNull();
    await waitFor(() => expect(cb).toHaveBeenCalledWith(RESULT));
    expect(plugin.highlight(OPTS)).toBe(RESULT);
    expect(load).toHaveBeenCalledTimes(1);
    expect(engine.loadLanguage).toHaveBeenCalledTimes(1);
    expect(engine.loadLanguage).toHaveBeenCalledWith("typescript");
  });

  it("모르는 언어는 엔진을 불러오지도 않는다", () => {
    const load = vi.fn(async () => fakeEngine());
    const plugin = createCodeHighlighter(load);
    expect(plugin.highlight({ ...OPTS, language: "brainfuck" }, vi.fn())).toBeNull();
    expect(plugin.supportsLanguage("brainfuck")).toBe(false);
    expect(plugin.supportsLanguage("ts")).toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  it("엔진 로딩이 실패하면 콜백을 부르지 않고, 다시 불러오지도 않는다(페이지 수명 동안)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const load = vi.fn(async () => {
      throw new Error("chunk 404");
    });
    const plugin = createCodeHighlighter(load);
    const cb = vi.fn();
    expect(plugin.highlight(OPTS, cb)).toBeNull();
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(plugin.highlight(OPTS, cb)).toBeNull();
    // 다른 언어도 엔진을 다시 받으러 가지 않는다
    expect(plugin.highlight({ ...OPTS, language: "py" }, cb)).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(cb).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("한 언어의 문법 로딩이 실패하면 그 언어만 그대로 — 다른 언어는 칠한다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const engine = fakeEngine();
    engine.loadLanguage.mockImplementation(async (lang: string) => {
      if (lang === "python") throw new Error("grammar 404");
    });
    const plugin = createCodeHighlighter(async () => engine);
    const py = vi.fn();
    const ts = vi.fn();
    plugin.highlight({ ...OPTS, language: "py" }, py);
    plugin.highlight(OPTS, ts);
    await waitFor(() => expect(ts).toHaveBeenCalledWith(RESULT));
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(plugin.highlight({ ...OPTS, language: "py" }, py)).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(py).not.toHaveBeenCalled();
    expect(engine.loadLanguage.mock.calls.filter(([l]) => l === "python")).toHaveLength(1);
    warn.mockRestore();
  });

  it("토큰화가 던지면 null — 블록은 그대로", async () => {
    const engine = fakeEngine();
    engine.tokens = vi.fn(() => {
      throw new Error("regex");
    });
    const plugin = createCodeHighlighter(async () => engine);
    const cb = vi.fn();
    plugin.highlight(OPTS, cb);
    await waitFor(() => expect(engine.loadLanguage).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(cb).not.toHaveBeenCalled();
    expect(plugin.highlight(OPTS)).toBeNull();
  });
});

describe("맡긴 일", () => {
  type Result = NonNullable<Awaited<ReturnType<HighlightEngine["tokens"]>>>;
  const colored = (code: string): Result => ({ tokens: [[{ content: code, color: "#111111" }]] });
  const opts = (code: string, language = "ts") => ({ code, language, themes: ["", ""] as [string, string] });

  /** 시험이 답할 때까지 끝나지 않는 엔진 */
  function slowEngine() {
    const jobs: { code: string; wanted: () => boolean; done: (r?: Result | null) => Promise<void> }[] = [];
    const tokens = vi.fn<HighlightEngine["tokens"]>(
      (code, _lang, wanted) =>
        new Promise((resolve) =>
          jobs.push({
            code,
            wanted,
            done: async (result) => {
              resolve(result);
              await new Promise((r) => setTimeout(r));
            },
          }),
        ),
    );
    const highlighter = createCodeHighlighter(async () => ({ loadLanguage: async () => {}, tokens }));
    const started = (n: number) => waitFor(() => expect(tokens).toHaveBeenCalledTimes(n));
    return { highlighter, jobs, started };
  }

  it("같은 글은 한 번만 맡기고 모두에게 준다 — 다 된 글은 바로 낸다", async () => {
    const { highlighter, jobs, started } = slowEngine();
    const [a, b] = [vi.fn(), vi.fn()];
    highlighter.highlight(opts("x"), a);
    highlighter.view(false).plugin.highlight(opts("x"), b);
    await started(1);
    const result = colored("x");
    void jobs[0]!.done(result);
    await vi.waitUntil(() => a.mock.calls.length > 0, { interval: 0 });
    // 한 번에 한 블록씩
    expect(b).not.toHaveBeenCalled();
    await waitFor(() => expect(b).toHaveBeenCalled());
    expect(a).toHaveBeenCalledExactlyOnceWith(result);
    expect(b).toHaveBeenCalledExactlyOnceWith(result);
    expect(highlighter.view(true).plugin.highlight(opts("x"), vi.fn())).toBe(result);
    expect(jobs).toHaveLength(1);
  });

  it("칠할 수 없는 글(null)은 다시 맡기지 않고, 그만둔 글(undefined)은 다시 맡긴다", async () => {
    const { highlighter, jobs, started } = slowEngine();
    const done = vi.fn();
    highlighter.highlight(opts("병든 글"), done);
    await started(1);
    await jobs[0]!.done(null);
    expect(highlighter.highlight(opts("병든 글"), done)).toBeNull();
    highlighter.highlight(opts("그만둔 글"), done);
    await started(2);
    await jobs[1]!.done(undefined);
    highlighter.highlight(opts("그만둔 글"), done);
    await started(3);
    expect(jobs.map((j) => j.code)).toEqual(["병든 글", "그만둔 글", "그만둔 글"]);
    expect(done).not.toHaveBeenCalled();
  });

  it("닫은 덩어리의 일은 아무도 바라지 않는 것이 되고, 그 글을 다시 그리면 이어 쓴다", async () => {
    const { highlighter, jobs, started } = slowEngine();
    const [gone, back] = [vi.fn(), vi.fn()];
    const view = highlighter.view(false);
    view.plugin.highlight(opts("x"), gone);
    await started(1);
    expect(jobs[0]!.wanted()).toBe(true);
    view.close();
    expect(jobs[0]!.wanted()).toBe(false);
    highlighter.view(false).plugin.highlight(opts("x"), back);
    expect(jobs[0]!.wanted()).toBe(true);
    await jobs[0]!.done(colored("x"));
    expect(gone).not.toHaveBeenCalled();
    expect(back).toHaveBeenCalledTimes(1);
    expect(jobs).toHaveLength(1);
  });

  it("앞 글을 그린 자리면 칠하기 전에도, 모르는 언어여도 새 글을 낸다", () => {
    const { highlighter } = slowEngine();
    for (const language of ["ts", "brainfuck"]) {
      const { plugin } = highlighter.view(true);
      const now = plugin.highlight(opts("새\n글", language), vi.fn());
      expect(now?.tokens.map((line) => line.map((t) => t.content))).toEqual([["새"], ["글"]]);
      expect(highlighter.view(false).plugin.highlight(opts("새\n글", language), vi.fn())).toBeNull();
    }
  });

  it("들고 있는 양을 넘으면 오래전에 쓴 글부터 버린다", async () => {
    const big = (code: string): Result => ({
      tokens: [Array.from({ length: 40_000 }, () => ({ content: code }))],
    });
    const highlighter = createCodeHighlighter(async () => ({ loadLanguage: async () => {}, tokens: big }));
    const paint = (code: string) =>
      new Promise((r) => {
        const now = highlighter.highlight(opts(code), r);
        if (now) r(now);
      });
    await paint("가");
    await paint("나");
    expect(highlighter.highlight(opts("가"))).not.toBeNull();
    await paint("다");
    expect(highlighter.highlight(opts("나"))).toBeNull();
    expect(highlighter.highlight(opts("가"))).not.toBeNull();
    expect(highlighter.highlight(opts("다"))).not.toBeNull();
  });
});

describe("글이 바뀔 때", () => {
  const text = (container: HTMLElement) => container.querySelector("pre")?.textContent;
  const fence = (code: string, lang = "ts") => `\`\`\`${lang}\n${code}\n\`\`\``;

  it("칠하기 전에도 새 글이 바로 보이고, 다 되면 칠해진다", async () => {
    const { container, rerender } = renderWithClient(<MessageBody bodyMd={fence("const 옛글 = 1;")} />);
    await waitFor(() => expect(coloredTokens(container).length).toBeGreaterThan(1));
    rerender(<MessageBody bodyMd={fence("const 새글 = 2;")} />);
    expect(text(container)).toBe("const 새글 = 2;");
    expect(coloredTokens(container)).toHaveLength(0);
    await waitFor(() => expect(coloredTokens(container).length).toBeGreaterThan(1));
    expect(text(container)).toBe("const 새글 = 2;");
  });

  it("칠하는 사이에 바뀌면 옛 글의 결과가 새 글을 덮지 않는다", async () => {
    const { container, rerender } = renderWithClient(<MessageBody bodyMd={fence("let 하나")} />);
    rerender(<MessageBody bodyMd={fence("let 둘")} />);
    rerender(<MessageBody bodyMd={fence("let 셋")} />);
    await waitFor(() => expect(coloredTokens(container).length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 50));
    expect(text(container)).toBe("let 셋");
  });

  it("이미 칠한 글로 돌아온 뒤에 온 결과도 덮지 않는다", async () => {
    const { container, rerender } = renderWithClient(<MessageBody bodyMd={fence("let 처음")} />);
    await waitFor(() => expect(coloredTokens(container).length).toBeGreaterThan(0));
    rerender(<MessageBody bodyMd={fence("let 잠깐")} />);
    // 같은 글을 기다리는 다른 블록 — 이것이 칠해졌으면 앞 블록이 맡긴 결과도 이미 왔다
    const other = renderWithClient(<MessageBody bodyMd={fence("let 잠깐")} />);
    rerender(<MessageBody bodyMd={fence("let 처음")} />);
    await waitFor(() => expect(coloredTokens(other.container).length).toBeGreaterThan(0));
    expect(text(container)).toBe("let 처음");
  });

  it("칠할 줄 모르는 언어의 글도 바뀐다", async () => {
    const { container, rerender } = renderWithClient(<MessageBody bodyMd={fence("옛 글", "xyz")} />);
    await new Promise((r) => setTimeout(r, 20));
    rerender(<MessageBody bodyMd={fence("새 글", "xyz")} />);
    expect(text(container)).toBe("새 글");
  });
});

it("조각내 칠해도 줄을 넘는 주석·문자열의 색이 이어진다", async () => {
  const code = "/* 첫 줄\n\nconst a = 1; */\nconst b = `\nconst c`;";
  const { container } = renderWithClient(<MessageBody bodyMd={`\`\`\`ts\n${code}\n\`\`\``} />);
  await waitFor(() => expect(coloredTokens(container).length).toBeGreaterThan(3));
  const colorOf = (text: string) =>
    coloredTokens(container)
      .find((s) => s.textContent?.includes(text))
      ?.style.getPropertyValue("--sdm-c");
  expect(colorOf("const a = 1; */")).toBe(colorOf("/* 첫 줄"));
  expect(colorOf("const c")).toBe(colorOf("`"));
  expect(colorOf("const c")).not.toBe(colorOf("/* 첫 줄"));
});
