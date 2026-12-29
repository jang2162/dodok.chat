import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SdkMcpServer } from "./drivers/claude/sdk";

// dodok MCP 서버를 127.0.0.1 의 HTTP 로 연다(실행 프로그램 스펙 4.6) — SDK 안의 서버를 쓸 수 없는 프로그램만 쓴다. Claude Code 는 쓰지
// 않는다. 처음 여는 실행이 포트를 열고, 실행마다 토큰이 다르며, 실행이 끝나면 그 토큰은 바로 거절된다. 같은 머신의 다른 프로세스와
// 브라우저가 이 포트에 닿을 수 있으므로 토큰이 유일한 문이다. 토큰과 요청 내용은 어디에도 적지 않는다(여기에 로그를 두지 않는다)

type Transport = Parameters<SdkMcpServer["instance"]["connect"]>[0];
type Message = Parameters<NonNullable<Transport["onmessage"]>>[0];
type Id = string | number;

/** 문서 도구가 글 전체를 싣는다 — 그보다 넉넉하게 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export type DodokMcpEndpoint = {
  url: string;
  /**
   * 이 실행의 토큰이 든 머리. 프로그램에 줄 때 명령의 인수나 환경 변수에 싣지 않는다 — 모델이 돌리는 명령이 그 환경을 물려받고, 인수는
   * 같은 머신의 누구나 본다. 표준 입력이나 API 로 준다
   */
  headers: { Authorization: string };
  /** 실행이 끝났다 — 토큰을 버리고 기다리던 호출을 끊는다 */
  close(): Promise<void>;
};

export type DodokMcpHttp = {
  open(runId: string, server: SdkMcpServer): Promise<DodokMcpEndpoint>;
  close(): Promise<void>;
};

type Run = { runId: string; call(message: Message, gone: AbortSignal): Promise<Message | null>; end(): void };

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const isId = (v: unknown): v is Id => typeof v === "string" || typeof v === "number";

/** HTTP 요청 하나를 메시지 하나로 넘기고 같은 번호의 답을 돌려준다. 프로그램이 다시 붙으면 번호가 겹치므로 우리 번호로 바꿔 넘긴다 */
function createRunTransport(runId: string): { transport: Transport; run: Run } {
  let next = 0;
  const waiting = new Map<number, { id: Id; settle: (answer: Message | null) => void }>();
  const drop = (own: number) => {
    const entry = waiting.get(own);
    if (!entry) return;
    waiting.delete(own);
    transport.onmessage?.({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: own },
    } as Message);
    entry.settle(null);
  };
  const transport: Transport = {
    start: async () => {},
    close: async () => {
      for (const own of waiting.keys()) drop(own);
    },
    // 답만 돌려준다 — 진행 알림처럼 서버가 먼저 보내는 것을 받을 통로는 열지 않는다
    send: async (message) => {
      const own = (message as { id?: unknown }).id;
      if ("method" in message || typeof own !== "number") return;
      const entry = waiting.get(own);
      if (!entry) return;
      waiting.delete(own);
      entry.settle({ ...message, id: entry.id } as Message);
    },
  };
  return {
    transport,
    run: {
      runId,
      end: () => {
        for (const own of waiting.keys()) drop(own);
      },
      call: async (message, gone) => {
        const m = message as { id?: unknown; method?: unknown; params?: { requestId?: unknown } };
        if (!isId(m.id) || typeof m.method !== "string") {
          if (m.method === "notifications/cancelled") {
            for (const [own, entry] of waiting) if (entry.id === m.params?.requestId) drop(own);
          } else if (typeof m.method === "string") transport.onmessage?.(message);
          return null;
        }
        const own = ++next;
        const id = m.id;
        return new Promise((settle) => {
          waiting.set(own, { id, settle });
          gone.addEventListener("abort", () => drop(own), { once: true });
          transport.onmessage?.({ ...message, id: own } as Message);
        });
      },
    },
  };
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reply(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  if (res.destroyed || res.headersSent) return;
  const text = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, {
    ...(text === "" ? {} : { "Content-Type": "application/json" }),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(text);
}

export function createDodokMcpHttp(): DodokMcpHttp {
  const runs = new Map<string, Run>();
  let listening: Promise<{ server: Server; port: number }> | undefined;
  let closed = false;

  async function handle(req: IncomingMessage, res: ServerResponse, port: number): Promise<void> {
    // 브라우저의 페이지가 이 포트로 보낸 것 — 도메인을 127.0.0.1 로 돌려 놓은 페이지는 Host 로, 나머지는 Origin 으로 드러난다. 프로그램은
    // Origin 을 싣지 않으므로 값과 상관없이 거절한다
    if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== undefined) return reply(res, 403);
    const token = /^Bearer ([\w-]{20,})$/.exec(req.headers.authorization ?? "")?.[1];
    const run = token === undefined ? undefined : runs.get(hash(token));
    // 없는 것, 끝난 것, 남의 것을 가르지 않는다
    if (!run || req.url !== `/runs/${run.runId}/mcp`) return reply(res, 401);
    if (req.method !== "POST") return reply(res, 405, undefined, { Allow: "POST" });
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return reply(res, 415);
    const body = await readBody(req);
    if (body === null) return reply(res, 413, undefined, { Connection: "close" });
    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return reply(res, 400);
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) return reply(res, 400);
    // 본문을 받는 사이 실행이 끝났을 수 있다
    if (runs.get(hash(token!)) !== run) return reply(res, 401);
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    const isRequest = isId((message as { id?: unknown }).id) && "method" in message;
    const answer = await run.call(message as Message, gone.signal);
    if (answer !== null) return reply(res, 200, answer);
    // 답이 없는 요청은 실행이 끝났거나 프로그램이 취소한 것이다
    reply(res, isRequest ? 410 : 202);
  }

  const listen = () =>
    (listening ??= new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        handle(req, res, (server.address() as AddressInfo).port).catch(() => reply(res, 500));
      });
      server.once("error", (error) => {
        listening = undefined;
        reject(error);
      });
      server.listen({ host: "127.0.0.1", port: 0 }, () => {
        server.unref();
        resolve({ server, port: (server.address() as AddressInfo).port });
      });
    }));

  return {
    open: async (runId, server) => {
      if (closed) throw new Error("dodok MCP 서버가 닫혔습니다");
      const { port } = await listen();
      const token = randomBytes(32).toString("base64url");
      const key = hash(token);
      const { transport, run } = createRunTransport(runId);
      await server.instance.connect(transport);
      runs.set(key, run);
      return {
        url: `http://127.0.0.1:${port}/runs/${runId}/mcp`,
        headers: { Authorization: `Bearer ${token}` },
        close: async () => {
          runs.delete(key);
          run.end();
          await server.instance.close();
        },
      };
    },
    close: async () => {
      closed = true;
      for (const run of runs.values()) run.end();
      runs.clear();
      const opened = await listening?.catch(() => undefined);
      if (!opened) return;
      await new Promise<void>((resolve) => {
        opened.server.close(() => resolve());
        opened.server.closeAllConnections();
      });
    },
  };
}
