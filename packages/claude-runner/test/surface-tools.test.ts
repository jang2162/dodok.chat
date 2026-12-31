import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlToolJsonSchema, surfaceToolsFor } from "@dodok/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createDodokMcpHttp, type DodokMcpHttp } from "../src/dodok-mcp-http";
import { buildQueryOptions } from "../src/drivers/claude/run";
import type { SdkMcpServer, SdkMcpTool, SdkPort } from "../src/drivers/claude/sdk";
import { createDodokMcpServer, createFileUploader } from "../src/post-tool";
import { createRunSink, type RunEmitter } from "../src/sink";
import { createSurfaceTools, SURFACE_TOOL_FULL_NAMES } from "../src/surface-tools";
import { createFakeBridge } from "./helpers/fake-bridge";
import { runSpec } from "./helpers/fixtures";

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
const WORK = "/Users/me/proj";
const SURFACE_ID = "srf_1";

function harness(
  opts: Parameters<typeof createFakeBridge>[0] = {},
  signal = new AbortController().signal,
  workdir = WORK,
) {
  const bridge = createFakeBridge({ a2ui: true, ...opts });
  const sink = createRunSink({ workdir, emit: {} as RunEmitter, bridge });
  const { deliver } = runSpec().start;
  const tools = createSurfaceTools({
    binding: async () => ({
      deliver,
      signal,
      post: (m) => sink.post(m),
      updateSurface: (u) => sink.updateSurface(u),
      upload: createFileUploader({ workdir, deliver, http: sink.http, mask: sink.mask, signal }),
    }),
    unbound: "실행 없음",
    forms: true,
    media: true,
    charts: true,
    newId: () => "id",
    now: () => 0,
    wait: async () => {},
  });
  const run = (name: string, args: unknown) =>
    (
      tools.find((t) => t.name === name) as SdkMcpTool & {
        handler: (a: unknown, e: unknown) => Promise<ToolResult>;
      }
    ).handler(args, {});
  return { bridge, deliver, tools, run };
}

describe("러너의 카드 도구", () => {
  it("보내기는 post 와 같은 실행의 칸으로, 고치기는 카드 id 와 함께 간다", async () => {
    const h = harness({
      ack: { ok: true, messageId: "0192f000-0000-7000-8000-0000000000aa", surfaceId: SURFACE_ID },
    });
    const { deliver: d } = h;
    const at = {
      outboundId: "runner-post:id",
      conversationId: d.conversationId,
      agentId: d.agentId,
      sessionKey: d.sessionKey,
      runId: d.runId,
      ts: "1970-01-01T00:00:00.000Z",
    };
    const out = await h.run("show_ui", { text: "배포", ui: 'root = Text("a")', ttlMs: 60_000 });
    expect(JSON.parse(out.content[0]!.text)).toMatchObject({ surfaceId: SURFACE_ID });
    expect(h.bridge.posts).toEqual([
      {
        ...at,
        replyToInboundId: d.message.id,
        text: "배포",
        attachmentIds: [],
        surface: { format: "express", code: 'root = Text("a")', ttlMs: 60_000, reusable: false },
      },
    ]);
    await h.run("update_ui", { surfaceId: SURFACE_ID, ui: "$/done = 4" });
    expect(h.bridge.updates).toEqual([
      { ...at, surfaceId: SURFACE_ID, format: "express", code: "$/done = 4" },
    ]);
  });

  it("호스트 경로는 가리고 데이터 경로 $/… 는 그대로 둔다", async () => {
    const h = harness();
    const ui = `$/file = "${WORK}/a.ts 와 /etc/passwd" # ${WORK}\n$/n/1/x = 2\nroot = Text($/file)`;
    await h.run("show_ui", { text: `${WORK}/a.ts`, ui });
    await h.run("update_ui", { surfaceId: SURFACE_ID, ui });
    expect(h.bridge.posts[0]!.text).toBe("a.ts");
    for (const code of [h.bridge.posts[0]!.surface!.code, h.bridge.updates[0]!.code]) {
      expect(code).not.toContain("/Users");
      expect(code).toMatch(
        /^\$\/file = "a\.ts 와 <작업 디렉터리 밖>" +\n\$\/n\/1\/x = 2\nroot = Text\(\$\/file\)$/,
      );
    }
  });

  it("서버의 거절 문구가 도구 결과로 오고, 멈춘 실행은 보내지 않는다", async () => {
    const message = "1번째 줄: `Colum` 은 없는 부품입니다";
    const h = harness({ ack: { ok: false, code: "VALIDATION", message } });
    const args = { text: "a", ui: "root = Colum([])" };
    expect(await h.run("show_ui", args)).toEqual({
      content: [{ type: "text", text: `VALIDATION: ${message}` }],
      isError: true,
    });
    const stopped = harness({}, AbortSignal.abort());
    expect((await stopped.run("show_ui", args)).isError).toBe(true);
    expect(stopped.bridge.posts).toEqual([]);
  });

  it("서버가 a2ui 를 알린 실행에서만 묻지 않는 도구에 든다", () => {
    const allowed = (a2ui: boolean) =>
      buildQueryOptions(runSpec(), { baseEnv: {}, mcpServer: {}, resume: false, a2ui }).allowedTools;
    expect(allowed(true)).toEqual(expect.arrayContaining([...SURFACE_TOOL_FULL_NAMES]));
    for (const name of SURFACE_TOOL_FULL_NAMES) expect(allowed(false)).not.toContain(name);
  });
});

describe("show_ui 의 files", () => {
  let base: string | undefined;
  afterEach(() => base && rmSync(base, { recursive: true, force: true }));
  const make = () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dodok-card-files-")));
    const work = join(base, "work");
    mkdirSync(join(work, "out"), { recursive: true });
    writeFileSync(join(work, "out/cost report.csv"), "a,b");
    writeFileSync(join(base, "secret.txt"), "비밀");
    symlinkSync(join(base, "secret.txt"), join(work, "link.txt"));
    const uploaded: string[] = [];
    const h = harness(
      {
        upload: (name) => {
          uploaded.push(name);
          return { id: `att-${uploaded.length}` } as never;
        },
      },
      undefined,
      work,
    );
    return { ...h, work, uploaded };
  };
  const ui = 'root = File("artifact://cost report.csv")';

  it("post 와 같은 길로 올려 카드의 첨부로 싣고, artifact:// 는 가리지 않는다", async () => {
    const h = make();
    expect((await h.run("show_ui", { text: "비용", ui, files: ["out/cost report.csv"] })).isError).toBe(
      undefined,
    );
    expect(h.uploaded).toEqual(["cost report.csv"]);
    expect(h.bridge.posts).toMatchObject([{ attachmentIds: ["att-1"], surface: { code: ui } }]);
    expect(h.bridge.posts[0]!.surface).not.toHaveProperty("files");
  });

  it.each(["../secret.txt", "link.txt", "/etc/hosts", "없음.txt"])(
    "작업 디렉터리 밖이나 없는 파일(%s)이 섞이면 아무것도 올리거나 보내지 않는다",
    async (bad) => {
      const h = make();
      const out = await h.run("show_ui", { text: "비용", ui, files: ["out/cost report.csv", bad] });
      expect(out.isError).toBe(true);
      expect(out.content[0]!.text).toMatch(/^VALIDATION: /);
      expect(out.content[0]!.text).not.toContain(base!);
      expect([h.uploaded, h.bridge.posts]).toEqual([[], []]);
    },
  );
});

describe("127.0.0.1 의 MCP 서버", () => {
  let http: DodokMcpHttp | undefined;
  afterEach(() => http?.close());

  it("SDK 안의 서버와 같은 정의를 내고, 부르면 같은 길로 보낸다", async () => {
    const h = harness();
    const server: SdkMcpServer = createDodokMcpServer({
      sdk: { createMcpServer: (tools) => createSdkMcpServer({ name: "dodok", tools }) } as SdkPort,
      post: async () => ({ error: "" }),
      tools: h.tools,
    });
    http = createDodokMcpHttp();
    const at = await http.open(h.deliver.runId, server);
    const rpc = async (method: string, params: object) => {
      const res = await fetch(at.url, {
        method: "POST",
        headers: { ...at.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return ((await res.json()) as { result: Record<string, unknown> }).result;
    };
    const { tools } = (await rpc("tools/list", {})) as {
      tools: Array<{ name: string; description: string; inputSchema: { properties: object } }>;
    };
    // 폼을 아는 서버의 정의가 두 길 모두로 나간다(Codex 와 OpenCode 는 이 길로 받는다)
    for (const tool of surfaceToolsFor({ forms: true, media: true, charts: true })) {
      const shown = tools.find((t) => t.name === tool.name);
      expect(shown?.description).toBe(tool.description);
      const { properties } = controlToolJsonSchema(tool as never) as { properties: object };
      expect(Object.keys(shown?.inputSchema.properties ?? {})).toEqual(Object.keys(properties));
    }
    // 기본값이 있는 칸을 빼도 받는다
    const out = await rpc("tools/call", {
      name: "show_ui",
      arguments: { text: "a", ui: "root = Text($/a)" },
    });
    expect(out.isError).toBeUndefined();
    expect(h.bridge.posts[0]!.surface).toMatchObject({ reusable: false, code: "root = Text($/a)" });
  });
});
