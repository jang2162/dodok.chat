import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_DOCUMENT_TOOLS,
  type Attachment,
  DOCUMENT_INLINE_MAX_BYTES,
  type RunnerControlCall,
} from "@dodok/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDocumentTools, DOCUMENT_TOOL_FULL_NAMES, documentMasker } from "../src/document-tools";
import { buildQueryOptions, RUNNER_DISALLOWED_TOOLS } from "../src/drivers/claude/run";
import type { SdkMcpServer, SdkMcpTool } from "../src/drivers/claude/sdk";
import { workdirMasker } from "../src/sink";
import { runSpec } from "./helpers/fixtures";

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
const PNG = Buffer.from("\x89PNG\r\n\x1a\n그림", "latin1");
const RUN_ID = "0192f000-0000-7000-8000-00000000a001";

let base: string;
let work: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "dodok-doc-")));
  work = join(base, "work");
  mkdirSync(join(work, "out/img"), { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function harness(opts: { signal?: AbortSignal } = {}) {
  const calls: RunnerControlCall[] = [];
  const uploads: Array<{ bytes: Buffer; name: string; conversationId: string }> = [];
  const tools = createDocumentTools({
    workdir: work,
    newId: () => "call-1",
    binding: async () => ({
      runId: RUN_ID,
      conversationId: "c1",
      signal: opts.signal ?? new AbortController().signal,
      mask: workdirMasker(work),
      http: {
        upload: async (o) => {
          uploads.push({ bytes: Buffer.from(o.bytes), name: o.name, conversationId: o.conversationId });
          return { id: "att-1" } as Attachment;
        },
        download: async () => Promise.reject(new Error("no")),
      },
      control: async (c) => {
        calls.push(c);
        return { ok: true, data: { documentId: "d", version: 1, url: "https://x/d/d" } };
      },
    }),
  });
  const run = (name: string, args: unknown) =>
    (
      tools.find((t) => t.name === name) as SdkMcpTool & {
        handler: (a: unknown, e: unknown) => Promise<ToolResult>;
      }
    ).handler(args, {});
  return { calls, uploads, run };
}

describe("러너의 문서 도구", () => {
  it("작은 글은 그대로, 홈과 작업 디렉터리의 경로는 가리고 태그는 부수지 않는다", async () => {
    const h = harness();
    const out = await h.run("publish_document", {
      title: "보고서",
      content: `<h1>결론</h1><p>${work}/a.ts</p><code>${homedir()}/x</code><br/>`,
      documentId: RUN_ID,
      baseVersion: 2,
    });
    expect(out).toEqual({
      content: [
        { type: "text", text: JSON.stringify({ documentId: "d", version: 1, url: "https://x/d/d" }) },
      ],
    });
    expect(h.calls).toEqual([
      {
        callId: "call-1",
        runId: RUN_ID,
        tool: "publish_document",
        args: {
          title: "보고서",
          format: "html",
          content: "<h1>결론</h1><p>a.ts</p><code>~/x</code><br/>",
          documentId: RUN_ID,
          baseVersion: 2,
        },
      },
    ]);
    expect(documentMasker("/w", "/")("<p>/</p>")).toBe("<p>/</p>");
  });

  it("파일은 형식을 이름으로 알고, 그 파일 옆의 그림을 넣는다", async () => {
    writeFileSync(join(work, "out/r.md"), "# 결론\n![표](img/a.png)");
    writeFileSync(join(work, "out/img/a.png"), PNG);
    const h = harness();
    await h.run("publish_document", { title: "t", path: "out/r.md" });
    expect(h.calls[0]?.args).toEqual({
      title: "t",
      format: "markdown",
      content: `# 결론\n![표](data:image/png;base64,${PNG.toString("base64")})`,
    });
  });

  it("큰 글은 첨부로 올리고 id 로 가리킨다", async () => {
    const text = `<p>${"가".repeat(DOCUMENT_INLINE_MAX_BYTES)}</p>`;
    writeFileSync(join(work, "big.html"), text);
    const h = harness();
    await h.run("publish_document", { title: "t", path: join(work, "big.html") });
    expect(h.uploads.map((u) => [u.name, u.conversationId, u.bytes.toString()])).toEqual([
      ["document.html", "c1", text],
    ]);
    expect(h.calls[0]?.args).toEqual({ title: "t", format: "html", attachmentId: "att-1" });
  });

  it("작업 디렉터리 밖의 글과 그림, 그림이 아닌 파일은 어떤 길로도 싣지 않는다", async () => {
    writeFileSync(join(base, "secret.html"), "SECRET");
    writeFileSync(join(base, "secret.png"), PNG);
    writeFileSync(join(work, ".env"), "SECRET=1");
    symlinkSync(join(base, "secret.html"), join(work, "link.html"));
    symlinkSync(base, join(work, "up"));
    const h = harness();
    for (const args of [
      { path: "../secret.html" },
      { path: join(base, "secret.html") },
      { path: "link.html" },
      { path: "up/secret.html" },
      { path: "없음.html" },
      { path: "out", format: "html" },
      { path: ".env" },
      { content: `<img src="../secret.png">` },
      { content: `<img src="up/secret.png">` },
      { content: `<img src="%2e%2e/secret.png">` },
      { content: `<img src=".env">` },
      { content: `![](.env)`, format: "markdown" },
      { content: "a", path: "out/r.md" },
      {},
    ]) {
      const out = await h.run("publish_document", { title: "t", ...args });
      expect(out.isError, JSON.stringify(args)).toBe(true);
      expect(out.content[0]!.text).not.toContain(base);
      expect(out.content[0]!.text).not.toContain("SECRET");
    }
    expect([h.calls, h.uploads]).toEqual([[], []]);
  });

  it("멈춘 실행은 보내지 않고, 읽기는 그대로 넘긴다", async () => {
    const stopped = harness({ signal: AbortSignal.abort() });
    expect((await stopped.run("publish_document", { title: "t", content: "a" })).isError).toBe(true);
    expect(stopped.calls).toEqual([]);
    const h = harness();
    await h.run("read_document", { documentId: RUN_ID, offset: 10 });
    expect(h.calls[0]).toMatchObject({ tool: "read_document", args: { documentId: RUN_ID, offset: 10 } });
  });

  it("서버가 알린 때만 허용 목록에 있다", () => {
    const allowed = (documents?: boolean) =>
      buildQueryOptions(runSpec(), {
        baseEnv: {},
        mcpServer: {} as SdkMcpServer,
        resume: false,
        ...(documents === undefined ? {} : { documents }),
      }).allowedTools;
    expect(DOCUMENT_TOOL_FULL_NAMES).toHaveLength(AGENT_DOCUMENT_TOOLS.length);
    expect(allowed(true)).toEqual(expect.arrayContaining([...DOCUMENT_TOOL_FULL_NAMES]));
    for (const name of DOCUMENT_TOOL_FULL_NAMES) {
      expect(allowed()).not.toContain(name);
      expect(RUNNER_DISALLOWED_TOOLS).not.toContain(name);
    }
  });
});
