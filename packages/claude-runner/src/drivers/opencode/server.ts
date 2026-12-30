import { randomBytes } from "node:crypto";
import { Agent, request as httpRequest } from "node:http";
import type { CliSpawner } from "../claude/cli-processes";

// 실행마다 `opencode serve` 를 하나 띄우고 127.0.0.1 의 HTTP 로 말한다. 서버를 나눠 쓰면 어느 실행의 도구와 승인인지 가를 수 없다.
// `--stdio` 는 표준 입력이 닫히면 스스로 끝나는 모드다 — 러너가 강제로 죽어도 서버와 그 명령이 남지 않는다(잰 것)

export class OpenCodeApiError extends Error {
  constructor(
    message: string,
    /** 0 이면 답이 없었다 */
    readonly status: number,
  ) {
    super(message);
  }
}
export type OpenCodeEvent = { type: string; data: Record<string, unknown> };
export type OpenCodeServer = {
  /** 2xx 가 아니면 던진다 */
  request(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<unknown>;
  onEvent(listener: (event: OpenCodeEvent) => void): void;
  /** 서버가 끝났거나 이벤트가 끊겼다 — 물음을 놓칠 수 있어 같은 것으로 본다 */
  readonly ended: Promise<void>;
  stderrTail(): string;
  close(): Promise<void>;
};

const BOOT_TIMEOUT_MS = 20_000;
export const REQUEST_TIMEOUT_MS = 30_000;
/** 표준 입력을 닫고 끝나기를 기다리는 시간, SIGTERM 뒤 SIGKILL 까지 */
const EXIT_GRACE_MS = 2_000;
const ANSWER_MAX = 16 * 1024 * 1024;

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

export async function openOpenCodeServer(
  spawn: CliSpawner,
  options: { command: string; env: Record<string, string> },
): Promise<OpenCodeServer> {
  const password = randomBytes(32).toString("base64url");
  const child = spawn({
    command: options.command,
    args: ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
    // 작업 디렉터리에서 띄우지 않는다 — 그 폴더의 `.env` 와 `bunfig.toml` 을 읽을 수 있다
    cwd: "/",
    env: { ...options.env, OPENCODE_PASSWORD: password },
    signal: new AbortController().signal,
  });
  let over = false;
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  let gone!: () => void;
  const exited = new Promise<void>((resolve) => (gone = resolve));
  const exit = () => {
    over = true;
    gone();
    end();
  };
  child.on("exit", exit);
  // 띄우지 못했으면 exit 가 오지 않는다
  child.on("error", () => child.exitCode === null && exit());
  child.stdin.on("error", () => {});

  const shells = new Map<unknown, number>();
  // 사람의 프록시 설정을 따르지 않는 길 — 비밀번호가 실린다
  const agent = new Agent({ keepAlive: true });
  const close = async () => {
    if (!over) {
      // 아직 도는 셸이 서버와 함께 끝나면 그 뒤에는 무엇이 남긴 것인지 알 수 없다
      for (const pid of shells.values()) child.trackShell(pid);
      child.stdin.end();
      const term = setTimeout(() => child.kill("SIGTERM"), EXIT_GRACE_MS);
      const force = setTimeout(() => child.kill("SIGKILL"), 2 * EXIT_GRACE_MS);
      await exited;
      clearTimeout(term);
      clearTimeout(force);
    }
    agent.destroy();
    // 서버는 셸이 `&` 로 남긴 것을 끄지 않는다
    await child.killShells();
  };

  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error("OpenCode가 제때 뜨지 않았습니다")), BOOT_TIMEOUT_MS);
      void exited.then(() => {
        clearTimeout(timer);
        reject(new Error("OpenCode가 뜨지 못하고 끝났습니다"));
      });
      child.stdout.on("data", (chunk: Buffer) => {
        if (out.length > 64 * 1024) return;
        out += chunk.toString("utf8");
        const found = /\{"url":"http:\/\/127\.0\.0\.1:(\d+)\/?"/.exec(out)?.[1];
        if (found === undefined) return;
        clearTimeout(timer);
        resolve(Number(found));
      });
    });
  } catch (error) {
    await close();
    throw error;
  }

  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
  const request: OpenCodeServer["request"] = (method, path, body, timeoutMs = REQUEST_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
      const fail = (why: string, status = 0) =>
        reject(new OpenCodeApiError(`${method} ${path.split("?")[0]}: ${why}`, status));
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method,
          path,
          agent,
          timeout: timeoutMs,
          headers: { ...headers, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > ANSWER_MAX) req.destroy(new Error("답이 너무 깁니다"));
            else chunks.push(chunk);
          });
          res.on("error", (error) => fail(error.message));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let answer: unknown;
            try {
              answer = text === "" ? undefined : JSON.parse(text);
            } catch {
              return fail("답을 읽지 못했습니다", res.statusCode);
            }
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) return resolve(answer);
            const { message } = record(answer);
            fail(typeof message === "string" ? message : `HTTP ${status}`, status);
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("제때 답하지 않았습니다")));
      req.on("error", (error) => fail(error.message));
      req.end(payload);
    });

  const listeners: ((event: OpenCodeEvent) => void)[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path: "/api/event", agent: false, headers },
        (res) => {
          if (res.statusCode !== 200) return reject(new Error(`이벤트를 받지 못했습니다(${res.statusCode})`));
          let buffer = "";
          const decoder = new TextDecoder();
          res.on("data", (chunk: Buffer) => {
            buffer += decoder.decode(chunk, { stream: true });
            for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
              const data = buffer
                .slice(0, cut)
                .split("\n")
                .flatMap((line) => (line.startsWith("data:") ? [line.slice(5)] : []))
                .join("\n");
              buffer = buffer.slice(cut + 2);
              let event: Record<string, unknown>;
              try {
                event = record(JSON.parse(data));
              } catch {
                continue;
              }
              if (typeof event.type !== "string") continue;
              // 이것이 와야 뒤의 이벤트를 놓치지 않는다
              if (event.type === "server.connected") resolve();
              const shell = record(event.data);
              const info = record(shell.info);
              if (event.type === "shell.created" && typeof info.pid === "number") {
                shells.set(info.id, info.pid);
                child.trackShell(info.pid);
              } else if (event.type === "shell.exited" && shells.has(shell.id)) {
                // 이때 그룹에 있는 것이 셸이 `&` 로 남긴 것이다
                child.trackShell(shells.get(shell.id)!);
                shells.delete(shell.id);
              }
              for (const listener of listeners) listener({ type: event.type, data: record(event.data) });
            }
          });
          res.on("error", end);
          res.on("close", end);
        },
      );
      req.on("error", (error) => {
        reject(error);
        end();
      });
      void ended.then(() => {
        reject(new Error("OpenCode가 종료되었습니다"));
        req.destroy();
      });
      req.end();
    });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    request,
    onEvent: (listener) => void listeners.push(listener),
    ended,
    stderrTail: () => child.stderrTail(),
    close,
  };
}
