import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { request } from "node:http";
import { networkInterfaces } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createControlTools } from "../src/control-tools";
import { createDodokMcpHttp, type DodokMcpEndpoint, type DodokMcpHttp } from "../src/dodok-mcp-http";
import { defineSdkTool, type SdkMcpServer, type SdkPort } from "../src/drivers/claude/sdk";
import { createDodokMcpServer } from "../src/post-tool";

const RUN_A = "0192f000-0000-7000-8000-00000000a001";
const RUN_B = "0192f000-0000-7000-8000-00000000a002";

let http: DodokMcpHttp;
const written: string[] = [];
beforeEach(() => {
  http = createDodokMcpHttp();
  written.length = 0;
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, "write").mockImplementation((chunk) => (written.push(String(chunk)), true));
  for (const m of ["log", "info", "warn", "error"] as const)
    vi.spyOn(console, m).mockImplementation((...args) => void written.push(args.join(" ")));
});
afterEach(async () => {
  await http.close();
  vi.restoreAllMocks();
});

/** 부르면 이름을 돌려주는 도구와, 놓아 줄 때까지 답하지 않는 도구 */
function server(name: string) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => (started = resolve));
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const mcp: SdkMcpServer = createSdkMcpServer({
    name: "dodok",
    tools: [
      defineSdkTool("who", "", { x: z.string().optional() }, async () => text(name)),
      defineSdkTool("slow", "", {}, async () => (started(), await held, text("done"))),
    ],
  });
  return { mcp, release, waiting };
}

type Sent = { status: number; body: string };
/** fetch 는 Host 와 Origin 을 마음대로 못 싣는다 */
function send(
  url: string,
  headers: Record<string, string>,
  body: unknown = rpc("tools/list"),
  method = "POST",
): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { method, headers: { "Content-Type": "application/json", ...headers } },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c)).on("end", () => resolve({ status: res.statusCode!, body: text }));
      },
    );
    req.on("error", reject).end(typeof body === "string" ? body : JSON.stringify(body));
  });
}
const rpc = (method: string, params: object = {}, id: unknown = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});
const callTool = (at: DodokMcpEndpoint, name: string, id: unknown = 1) =>
  send(at.url, at.headers, rpc("tools/call", { name, arguments: {} }, id));
const textOf = (sent: Sent) => JSON.parse(sent.body).result.content[0].text as string;

describe("dodok MCP HTTP — 거절", () => {
  it("토큰이 없거나 틀리면 401 이고 이유를 말하지 않는다", async () => {
    const a = await http.open(RUN_A, server("a").mcp);
    const wrong = "x".repeat(43);
    for (const headers of [
      {},
      { Authorization: "" },
      { Authorization: "Bearer" },
      { Authorization: `Bearer ${wrong}` },
      { Authorization: a.headers.Authorization.replace("Bearer", "Basic") },
      { Authorization: `${a.headers.Authorization}x` },
    ] as Record<string, string>[])
      expect(await send(a.url, headers), JSON.stringify(headers)).toEqual({ status: 401, body: "" });
    // 주소에 실은 토큰은 보지 않는다
    const token = a.headers.Authorization.slice(7);
    expect((await send(`${a.url}?token=${token}`, {})).status).toBe(401);
  });

  it("끝난 실행의 토큰을 거절한다 — 다른 실행은 그대로", async () => {
    const a = await http.open(RUN_A, server("a").mcp);
    const b = await http.open(RUN_B, server("b").mcp);
    expect(textOf(await callTool(a, "who"))).toBe("a");
    await a.close();
    expect((await callTool(a, "who")).status).toBe(401);
    expect(textOf(await callTool(b, "who"))).toBe("b");
  });

  it("남의 실행을 부르지 못한다 — 토큰은 그 실행의 주소에서만 통한다", async () => {
    const a = await http.open(RUN_A, server("a").mcp);
    const b = await http.open(RUN_B, server("b").mcp);
    expect(a.headers.Authorization).not.toBe(b.headers.Authorization);
    expect((await send(b.url, a.headers)).status).toBe(401);
    expect((await send(a.url, b.headers)).status).toBe(401);
  });

  it("같은 실행을 다시 열면 토큰이 새로 나고, 앞의 것을 닫으면 앞의 것만 끝난다", async () => {
    const first = await http.open(RUN_A, server("first").mcp);
    const second = await http.open(RUN_A, server("second").mcp);
    await first.close();
    expect((await callTool(first, "who")).status).toBe(401);
    expect(textOf(await callTool(second, "who"))).toBe("second");
  });

  it("브라우저에서 온 요청은 토큰이 맞아도 403 — Origin 이 있거나 Host 가 다르다", async () => {
    const a = await http.open(RUN_A, server("a").mcp);
    const { host, port } = new URL(a.url);
    for (const extra of [
      { Origin: "https://evil.example" },
      { Origin: `http://${host}` },
      { Origin: "null" },
      { Host: `evil.example:${port}` },
      { Host: `localhost:${port}` },
      { Host: "127.0.0.1" },
    ] as Record<string, string>[])
      expect(await send(a.url, { ...a.headers, ...extra }), JSON.stringify(extra)).toEqual({
        status: 403,
        body: "",
      });
    // 사전 요청에 허락하는 머리를 주지 않는다
    expect((await send(a.url, { Origin: "https://evil.example" }, "", "OPTIONS")).status).toBe(403);
  });

  it("POST 와 JSON 만 받고, 큰 본문과 깨진 본문을 거절한다", async () => {
    const a = await http.open(RUN_A, server("a").mcp);
    expect((await send(a.url, a.headers, "", "GET")).status).toBe(405);
    expect((await send(a.url, a.headers, "", "DELETE")).status).toBe(405);
    expect((await send(a.url, { ...a.headers, "Content-Type": "text/plain" })).status).toBe(415);
    expect((await send(a.url, a.headers, "{")).status).toBe(400);
    expect((await send(a.url, a.headers, [rpc("tools/list")])).status).toBe(400);
    const big = JSON.stringify(rpc("tools/call", { name: "who", arguments: { x: "가".repeat(3_000_000) } }));
    // 다 받기 전에 끊으므로 보내는 쪽에는 413 이나 끊김으로 보인다
    expect(
      await send(a.url, a.headers, big).then(
        (r) => r.status,
        () => 413,
      ),
    ).toBe(413);
    expect(textOf(await callTool(a, "who"))).toBe("a");
  });

  it("이 머신의 바깥 주소로는 열지 않는다", async () => {
    const a = await http.open(RUN_A, server("a").mcp);
    const outer = Object.values(networkInterfaces())
      .flat()
      .find((n) => n?.family === "IPv4" && !n.internal)?.address;
    if (outer === undefined) return;
    await expect(send(a.url.replace("127.0.0.1", outer), a.headers)).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("dodok MCP HTTP — 도구", () => {
  it("initialize 부터 도구까지 — 목록이 SDK 안의 서버와 같은 정의에서 나온다", async () => {
    const mcp = createDodokMcpServer({
      sdk: { createMcpServer: (tools) => createSdkMcpServer({ name: "dodok", tools }) } as SdkPort,
      post: async (input) => ({ messageId: `m-${input.text}` }),
      tools: createControlTools({ runId: RUN_A, call: async (c) => ({ ok: true, data: { tool: c.tool } }) }),
    });
    const a = await http.open(RUN_A, mcp);
    const init = rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    });
    expect(JSON.parse((await send(a.url, a.headers, init)).body).result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "dodok" },
    });
    const note = { jsonrpc: "2.0", method: "notifications/initialized" };
    expect(await send(a.url, a.headers, note)).toEqual({ status: 202, body: "" });
    const names = JSON.parse((await send(a.url, a.headers)).body).result.tools.map(
      (t: { name: string }) => t.name,
    );
    expect(names).toEqual(expect.arrayContaining(["post", "read_messages"]));
    const post = rpc("tools/call", { name: "post", arguments: { text: "hi" } });
    expect(textOf(await send(a.url, a.headers, post))).toContain("m-hi");
  });

  it("번호가 겹치는 요청에도 저마다의 답과 자기 번호를 돌려준다", async () => {
    const s = server("a");
    const a = await http.open(RUN_A, s.mcp);
    const slow = callTool(a, "slow", 7);
    await s.waiting;
    const who = await callTool(a, "who", 7);
    expect([JSON.parse(who.body).id, textOf(who)]).toEqual([7, "a"]);
    s.release();
    expect([JSON.parse((await slow).body).id, textOf(await slow)]).toEqual([7, "done"]);
    expect(JSON.parse((await callTool(a, "who", "s-1")).body).id).toBe("s-1");
  });

  it("실행이 끝나면 기다리던 호출이 바로 끝난다", async () => {
    const s = server("a");
    const a = await http.open(RUN_A, s.mcp);
    const slow = callTool(a, "slow");
    await s.waiting;
    await a.close();
    expect((await slow).status).toBe(410);
  });

  it("토큰을 어디에도 적지 않는다", async () => {
    const a = await http.open(RUN_A, server("a").mcp);
    await callTool(a, "who");
    await send(a.url, { Authorization: `${a.headers.Authorization}x` });
    await send(a.url, { ...a.headers, Origin: "https://evil.example" });
    await send(a.url, a.headers, "{");
    const token = a.headers.Authorization.slice(7);
    expect(written.join("")).not.toContain(token);
    expect(JSON.stringify([process.env, process.argv])).not.toContain(token);
    expect(a.url).not.toContain(token);
  });
});
