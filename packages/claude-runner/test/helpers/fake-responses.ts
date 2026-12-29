import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * 가짜 Responses API — 진짜 Codex 를 모델 없이 돌린다. 단계마다 정한 도구 호출이나 글을 돌려준다. `trap` 은 바깥으로 나가려는 요청을 모두
 * 거절하고 어디였는지 적는 프록시다
 */
type Item = Record<string, unknown>;
export type Step =
  | { text: string }
  | { shell: string; escalate?: boolean; tty?: boolean }
  | { patch: string }
  /** 앞 단계가 붙들어 둔 셸에 글을 넣는다 */
  | { stdin: string }
  | { tool: string; args: object }
  /** Codex 의 도구 그대로 */
  | { raw: string; args: object }
  /** code mode 에서도 `exec` 밖에서 부르는 도구 */
  | { direct: string; args: object }
  /** code mode 의 JavaScript 그대로 */
  | { js: string }
  | { hang: true }
  /** 답 대신 오류 */
  | { status: number; body: object };

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
const bodyOf = async (req: IncomingMessage) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
};

/** codeMode 면 GPT-6 처럼 도구를 `exec` 의 JavaScript 로 부른다 */
function itemOf(
  step: Exclude<Step, { hang: true } | { status: number }>,
  id: string,
  codeMode: boolean,
  session: number,
): Item {
  if ("text" in step)
    return { type: "message", role: "assistant", id, content: [{ type: "output_text", text: step.text }] };
  if ("direct" in step)
    return {
      type: "function_call",
      id,
      call_id: `call_${id}`,
      name: step.direct,
      ...(codeMode ? { namespace: "functions" } : {}),
      arguments: JSON.stringify(step.args),
    };
  if ("js" in step)
    return {
      type: "custom_tool_call",
      id,
      call_id: `call_${id}`,
      name: "exec",
      namespace: "functions",
      input: step.js,
    };
  const [name, args] =
    "shell" in step
      ? [
          "exec_command",
          {
            cmd: step.shell,
            yield_time_ms: 3000,
            ...(step.tty ? { tty: true } : {}),
            ...(step.escalate ? { sandbox_permissions: "require_escalated", justification: "need it" } : {}),
          },
        ]
      : "stdin" in step
        ? ["write_stdin", { session_id: session, chars: step.stdin, yield_time_ms: 1000 }]
        : "raw" in step
          ? [step.raw, step.args]
          : "tool" in step
            ? [step.tool, step.args]
            : ["apply_patch", step.patch];
  if (codeMode) {
    const call = `await tools.${"tool" in step ? `mcp__dodok__${step.tool}` : name}(${JSON.stringify(args)})`;
    const input = `try { text(${call}) } catch (e) { text("ERR " + e) }`;
    return {
      type: "custom_tool_call",
      id,
      call_id: `call_${id}`,
      name: "exec",
      namespace: "functions",
      input,
    };
  }
  if (name === "apply_patch")
    return { type: "custom_tool_call", id, call_id: `call_${id}`, name, input: args as string };
  return {
    type: "function_call",
    id,
    call_id: `call_${id}`,
    name,
    ...("tool" in step ? { namespace: "mcp__dodok" } : {}),
    arguments: JSON.stringify(args),
  };
}

export async function startFakeResponses(codeMode: boolean) {
  const requests: { tools?: Item[]; input: Item[]; model: string }[] = [];
  const outside: string[] = [];
  let steps: Step[] = [];
  let n = 0;
  const outputs = () =>
    (requests.at(-1)?.input ?? [])
      .filter((i) => typeof i.type === "string" && i.type.endsWith("_output"))
      .map((i) => (typeof i.output === "string" ? i.output : JSON.stringify(i.output)));
  const api = createServer(async (req, res) => {
    const text = await bodyOf(req);
    if (req.method !== "POST" || !req.url?.endsWith("/responses")) return void res.writeHead(404).end("{}");
    requests.push(JSON.parse(text));
    const step = steps.shift() ?? { text: "끝" };
    if ("status" in step)
      return void res
        .writeHead(step.status, { "content-type": "application/json" })
        .end(JSON.stringify(step.body));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: Item) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const id = `r${++n}`;
    send({ type: "response.created", response: { id } });
    if ("hang" in step) return;
    // 셸의 번호는 결과에 적혀 온다
    const running = [
      ...outputs()
        .join()
        .matchAll(/session(?: ID |_id\W+)(\d+)/g),
    ].at(-1)?.[1];
    const item = itemOf(step, `i${n}`, codeMode, Number(running ?? -1));
    send({
      type: "response.output_item.added",
      output_index: 0,
      item: "text" in step ? { ...item, content: [] } : item,
    });
    if ("text" in step)
      send({
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: step.text,
      });
    send({ type: "response.output_item.done", output_index: 0, item });
    send({
      type: "response.completed",
      response: { id, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
    });
    res.end();
  });
  const trap = createServer((req, res) => {
    outside.push(req.url ?? "");
    res.writeHead(502).end();
  });
  trap.on("connect", (req, socket) => {
    outside.push(req.url ?? "");
    socket.end("HTTP/1.1 502 no\r\n\r\n");
  });
  const [port, trapPort] = await Promise.all([listen(api), listen(trap)]);
  const proxy = `http://127.0.0.1:${trapPort}`;
  return {
    requests,
    outside,
    script: (next: Step[]) => (steps = [...next]),
    /** 그 단계의 결과로 모델에 돌아간 글 */
    outputs,
    provider: `model_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`,
    env: {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      ALL_PROXY: proxy,
      all_proxy: proxy,
      // NO_PROXY 를 주지 않는다 — 도구의 토큰이 프록시로 가면 덫에 걸린다
    },
    close: () => {
      for (const s of [api, trap]) {
        s.closeAllConnections();
        s.close();
      }
    },
  };
}
export type FakeResponses = Awaited<ReturnType<typeof startFakeResponses>>;
