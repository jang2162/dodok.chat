import type { CliSpawner, TrackedCliProcess } from "../claude/cli-processes";

// `codex app-server` 와 표준 입출력으로 주고받는 JSON-RPC(한 줄에 하나, `jsonrpc` 칸은 없다). 프로토콜은 판마다 바뀌므로 여기서는 모양을
// 가정하지 않고, 받은 것은 쓰는 자리에서 거른다

export type CodexRequest = { method: string; params: unknown };
/** 답이 undefined 면 「모르는 요청」으로 거절한다 */
export type OnCodexRequest = (request: CodexRequest) => Promise<unknown>;

export class CodexRpcError extends Error {
  constructor(
    readonly method: string,
    message: string,
    /** 서버가 답한 거절인가 — 아니면 시간 초과나 끝난 프로세스다 */
    readonly answered: boolean,
  ) {
    super(message);
  }
}

export type CodexRpc = {
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string): void;
  onNotification(listener: (method: string, params: unknown) => void): void;
  /** 프로세스가 끝났다 */
  readonly exited: Promise<void>;
  stderrTail(): string;
  /** 표준 입력을 닫고 끈다. 끝날 때까지 기다린다 */
  close(): Promise<void>;
};

export const CODEX_REQUEST_TIMEOUT_MS = 30_000;
/** SIGTERM 뒤 SIGKILL 까지 */
const KILL_GRACE_MS = 2_000;

type Waiting = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export function openCodexRpc(
  spawn: CliSpawner,
  options: { command: string; args: string[]; cwd: string; env: Record<string, string> },
  onRequest: OnCodexRequest,
): CodexRpc {
  const child: TrackedCliProcess = spawn({ ...options, signal: new AbortController().signal });
  const waiting = new Map<number, Waiting>();
  const listeners: ((method: string, params: unknown) => void)[] = [];
  let next = 0;
  let over = false;
  let failure: Error | undefined;

  let markExited!: () => void;
  const exited = new Promise<void>((resolve) => (markExited = resolve));
  const end = () => {
    if (over) return;
    over = true;
    for (const [id, w] of waiting) {
      clearTimeout(w.timer);
      waiting.delete(id);
      w.reject(new CodexRpcError("", failure?.message ?? "Codex가 종료되었습니다", false));
    }
    markExited();
  };
  child.on("exit", end);
  child.on("error", (error) => {
    failure = error;
    // 띄우지 못했으면 exit 가 오지 않는다
    if (child.exitCode === null) end();
  });
  child.stdin.on("error", () => {});

  const write = (message: object) => {
    if (!over) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const answer = async (id: unknown, request: CodexRequest) => {
    let result: unknown;
    try {
      result = await onRequest(request);
    } catch {
      result = undefined;
    }
    write(result === undefined ? { id, error: { code: -32601, message: "not supported" } } : { id, result });
  };
  const receive = (line: string) => {
    let m: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof m !== "object" || m === null) return;
    if (typeof m.method === "string") {
      if (m.id !== undefined) void answer(m.id, { method: m.method, params: m.params });
      else for (const listener of listeners) listener(m.method, m.params);
      return;
    }
    const w = typeof m.id === "number" ? waiting.get(m.id) : undefined;
    if (!w) return;
    waiting.delete(m.id as number);
    clearTimeout(w.timer);
    if (m.error === undefined) w.resolve(m.result);
    else {
      const text = (m.error as { message?: unknown } | null)?.message;
      w.reject(new CodexRpcError("", typeof text === "string" ? text : "알 수 없는 오류", true));
    }
  };

  let buffer = "";
  const decoder = new TextDecoder();
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += decoder.decode(chunk, { stream: true });
    for (let cut = buffer.indexOf("\n"); cut >= 0; cut = buffer.indexOf("\n")) {
      const line = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 1);
      if (line.trim() !== "") receive(line);
    }
  });

  return {
    request: (method, params, timeoutMs = CODEX_REQUEST_TIMEOUT_MS) =>
      new Promise((resolve, reject) => {
        if (over)
          return reject(new CodexRpcError(method, failure?.message ?? "Codex가 종료되었습니다", false));
        const id = ++next;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new CodexRpcError(method, `Codex가 제때 답하지 않았습니다(${method})`, false));
        }, timeoutMs);
        waiting.set(id, {
          resolve,
          reject: (e) =>
            reject(new CodexRpcError(method, e.message, e instanceof CodexRpcError && e.answered)),
          timer,
        });
        write({ id, method, params });
      }),
    notify: (method) => write({ method }),
    onNotification: (listener) => void listeners.push(listener),
    exited,
    stderrTail: () => child.stderrTail(),
    async close() {
      if (over) return;
      child.stdin.end();
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      await exited;
      clearTimeout(force);
    },
  };
}
