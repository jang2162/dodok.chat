import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
  type BridgeControlCall,
  type ControlResult,
  type ControlUnknownResult,
  DOCUMENT_INLINE_MAX_BYTES,
} from "@dodok/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BridgeClient } from "../src/bridge-client";
import { registerBridge, releaseBridge, setCorrelation } from "../src/bridge-registry";
import type { ControlAgentTool } from "../src/control-tools";
import { callDocumentTool } from "../src/document-tools";
// 진입점은 SDK 의 진짜 로더를 준다 — 작업 폴더 밖을 막는 것은 그 로더의 일이라 가짜로 보지 않는다
import entry from "../src/index";

const CH = "01a09fc9-d204-7551-89d6-38544d07a109";
const RUN = "01a09fc9-d204-7551-89d6-38544d07a309";
const KEY = `agent:doc:dodok:channel:${CH}`;
const PNG = Buffer.from("\x89PNG\r\n\x1a\n0000", "latin1");

let sent: BridgeControlCall[];
let uploads: Array<{ conversationId: string; bytes: Uint8Array; name: string }>;
let features: string[];
let bridge: BridgeClient;
let make: (ctx: object) => ControlAgentTool[] | null;
let base: string;
let work: string;

beforeEach(() => {
  sent = [];
  uploads = [];
  features = ["documents"];
  bridge = {
    supports: (f: string) => features.includes(f),
    sendControl: async (c: BridgeControlCall) => {
      sent.push(c);
      return { ok: true, data: { url: "https://x/d/1" } };
    },
    uploadFile: async (f: (typeof uploads)[number]) => {
      uploads.push(f);
      return { id: "att-1" };
    },
  } as unknown as BridgeClient;
  registerBridge("default", bridge);
  setCorrelation(KEY, { runId: RUN, replyToInboundId: CH });
  entry.register({
    registrationMode: "full",
    runtime: {},
    registerChannel: () => undefined,
    registerTool: (tool: typeof make) => void (make = tool),
  } as never);
  // OS 의 임시 폴더는 SDK 로더가 늘 여는 뿌리일 수 있어 피한다
  base = realpathSync(mkdtempSync(join(process.cwd(), "node_modules", ".doc-test-")));
  work = join(base, "work");
  mkdirSync(join(work, "img"), { recursive: true });
});
afterEach(() => {
  releaseBridge("default", bridge);
  rmSync(base, { recursive: true, force: true });
});

const tools = () => make({ sessionKey: KEY, workspaceDir: work })!;
const publish = (args: object, ctx: object = { sessionKey: KEY, workspaceDir: work }) =>
  make(ctx)!
    .find((t) => t.name === "dodok_publish_document")!
    .execute("tc", { title: "t", ...args });

describe("플러그인의 문서 도구", () => {
  it("서버가 documents 를 알린 연결에서만 나온다", () => {
    expect(tools().map((t) => t.name)).toEqual(
      expect.arrayContaining(["dodok_publish_document", "dodok_read_document"]),
    );
    features = [];
    expect(
      tools()
        .map((t) => t.name)
        .filter((n) => n.includes("document")),
    ).toEqual([]);
    (bridge as { supports?: unknown }).supports = undefined; // 앞 세대가 만든 연결
    expect(
      tools()
        .map((t) => t.name)
        .filter((n) => n.includes("document")),
    ).toEqual([]);
    expect(make({ sessionKey: "agent:main:telegram:group:1", workspaceDir: work })).toBeNull();
  });

  it("작업 폴더의 파일과 그 옆의 그림을 담고, 큰 것은 올린다", async () => {
    writeFileSync(join(work, "r.html"), `<h1>a</h1><img src="img/a.png">`);
    writeFileSync(join(work, "img/a.png"), PNG);
    expect((await publish({ path: "r.html" })).details).toEqual({ ok: true, url: "https://x/d/1" });
    expect(sent[0]).toMatchObject({
      sessionKey: KEY,
      runId: RUN,
      tool: "publish_document",
      args: {
        title: "t",
        format: "html",
        content: `<h1>a</h1><img src="data:image/png;base64,${PNG.toString("base64")}">`,
      },
    });
    writeFileSync(join(work, "big.md"), "가".repeat(DOCUMENT_INLINE_MAX_BYTES));
    await publish({ path: join(work, "big.md") });
    expect(uploads.map((u) => [u.conversationId, u.name])).toEqual([[CH, "document.md"]]);
    expect(sent[1]?.args).toEqual({ title: "t", format: "markdown", attachmentId: "att-1" });
  });

  it("이름, 메모, 글과 파일에서 호스트의 경로를 가리고 태그는 부수지 않는다", async () => {
    writeFileSync(join(work, "r.html"), `<h1>a</h1><p>${work}/src/a.ts</p>`);
    await publish({ title: `${homedir()}/b 정리`, note: `${work}/n 을 봄`, path: "r.html" });
    await publish({ content: `<p>${work}</p><code>${homedir()}/.ssh/x</code><br/><a href="/d/1">a</a>` });
    expect(sent.map((c) => c.args)).toEqual([
      { title: "~/b 정리", note: "n 을 봄", format: "html", content: "<h1>a</h1><p>src/a.ts</p>" },
      { title: "t", format: "html", content: `<p>.</p><code>~/.ssh/x</code><br/><a href="/d/1">a</a>` },
    ]);
  });

  it("하위 폴더의 글이 절대 경로로 가리킨 이미지도 넣고, 작업 폴더 밖의 절대 주소는 둔다", async () => {
    mkdirSync(join(work, "sub"));
    writeFileSync(join(work, "sub", "b.png"), PNG);
    writeFileSync(join(work, "sub", "r.md"), `![a](${work}/sub/b.png) ![b](b.png) ![c](/logo.png)`);
    await publish({ path: "sub/r.md" });
    const data = `data:image/png;base64,${PNG.toString("base64")}`;
    expect(sent[0]?.args).toMatchObject({ content: `![a](${data}) ![b](${data}) ![c](/logo.png)` });
  });

  it("작업 폴더 밖의 파일과 주소는 싣지 않는다", async () => {
    writeFileSync(join(base, "secret.html"), "SECRET");
    writeFileSync(join(base, "secret.png"), PNG);
    writeFileSync(join(work, ".env"), "SECRET=1");
    symlinkSync(join(base, "secret.html"), join(work, "link.html"));
    symlinkSync(base, join(work, "up"));
    for (const args of [
      { path: "../secret.html" },
      { path: join(base, "secret.html") },
      { path: `~/${relative(homedir(), base)}/secret.html` },
      { path: "link.html" },
      { path: "up/secret.html" },
      { path: `file://${base}/secret.html` },
      { path: "https://example.invalid/a.html" },
      { path: "media://inbound/a.html" },
      { path: "없음.html" },
      { content: `<img src="../secret.png">` },
      { content: `<img src="up/secret.png">` },
      { content: `<img src=".env">` },
      {},
    ]) {
      const out = await publish(args);
      expect(out.details.ok, JSON.stringify(args)).toBe(false);
      expect(out.content[0]!.text).not.toContain(base);
      expect(out.content[0]!.text).not.toContain("SECRET");
    }
    writeFileSync(join(work, "a.html"), "a");
    expect((await publish({ path: "a.html" }, { sessionKey: KEY })).details.ok).toBe(false);
    expect([sent, uploads]).toEqual([[], []]);
  });

  it("답을 못 받으면 같은 callId 로 다시 보내고, 실행이 닫혔으면 모른다고 답한다", async () => {
    const down: ControlResult = { ok: false, error: { code: "ADAPTER_UNAVAILABLE", message: "x" } };
    const closed: ControlResult = { ok: false, error: { code: "NOT_FOUND", message: "x" } };
    const done: ControlResult = { ok: true, data: { version: 1 } };
    const run = async (...replies: Array<ControlResult | ControlUnknownResult>) => {
      const calls: BridgeControlCall[] = [];
      const out = await callDocumentTool({
        tool: "publish_document",
        args: { title: "t", content: "a" },
        call: { callId: "c1", sessionKey: KEY, runId: RUN },
        bridge: {
          sendControl: async (c) => (calls.push(c), replies.shift() ?? { unknown: true }),
          uploadFile: bridge.uploadFile,
        },
        wait: async () => {},
      });
      expect(new Set(calls.map((c) => c.callId))).toEqual(new Set(["c1"]));
      return { out, n: calls.length };
    };
    expect(await run({ unknown: true }, down, done)).toEqual({ out: done, n: 3 });
    expect(await run({ unknown: true }, closed)).toEqual({ out: { unknown: true }, n: 2 });
    expect(await run(down)).toEqual({ out: down, n: 1 });
    expect(await run()).toEqual({ out: { unknown: true }, n: 6 });
  });
});
