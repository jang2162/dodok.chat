import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** 모델이 할 일 하나. `sub` 는 서브에이전트의 차례 */
export type ChatStep = {
  sub?: boolean;
  /** 이 요청에 든 토큰이라고 알릴 수 — 대화를 압축할지 OpenCode 가 이것으로 정한다 */ tokens?: number;
} & (
  | { text: string; reasoning?: string; finish?: "length" }
  | { status: number }
  | { tool: string; args: Record<string, unknown>; id?: string }
  | { hang: true }
);
type Message = { role: string; content?: unknown; tool_call_id?: string };
export type ChatRequest = { tools?: { function: { name: string } }[]; messages: Message[]; model: string };

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
/** 서브에이전트에게 준 글 — 그 요청을 가른다 */
export const SUB_MARK = "SUBTASK";

/** 대화를 압축하는 요청 — 준 틀의 제목 줄이 답에 있어야 받아들인다. 그 제목들을 돌려준다 */
export function summaryHeads(request: ChatRequest): string[] | undefined {
  const content = request.messages.at(-1)?.content;
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return /structured summary|required summary template/.test(text)
    ? (text.match(/^## .+$/gm) ?? [])
    : undefined;
}

/** OpenAI 호환 chat completions 를 흉내 낸다. 바깥으로 나가려는 요청은 프록시 자리의 덫에 걸린다 */
export async function startFakeChat() {
  const requests: ChatRequest[] = [];
  const outside: string[] = [];
  let steps: (ChatStep & { used?: boolean })[] = [];
  let count = 0;
  /** 모델마다 요약 요청에 줄 답 — 없으면 틀에 맞는 요약 */
  const summaries = new Map<string, ChatStep>();
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body) as ChatRequest;
    requests.push(request);
    // 부모의 요청에도 서브에이전트를 부른 인자가 있어, 사람의 글만 본다
    const sub = request.messages.some(
      (m) => m.role === "user" && JSON.stringify(m.content).includes(SUB_MARK),
    );
    // 제목을 짓는 요청에는 도구가 없다
    const heads = summaryHeads(request);
    const step: ChatStep & { used?: boolean } = heads
      ? (summaries.get(request.model) ?? { text: heads.map((head) => `${head}\n- 요약`).join("\n\n") })
      : !request.tools?.length
        ? { text: "제목" }
        : (steps.find((s) => !s.used && s.sub === (sub || undefined)) ?? { text: "끝" });
    step.used = true;
    if ("status" in step)
      return void res
        .writeHead(step.status, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: `거절 http://127.0.0.1:${port}/v1`, type: "x" } }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: request.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    if ("hang" in step) return void send({ role: "assistant", content: "…" });
    if ("text" in step) {
      if (step.reasoning) send({ role: "assistant", reasoning_content: step.reasoning });
      send({ role: "assistant", content: step.text });
      send({}, step.finish ?? "stop");
    } else {
      send({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: step.id ?? `call_${++count}`,
            type: "function",
            function: { name: step.tool, arguments: JSON.stringify(step.args) },
          },
        ],
      });
      send({}, "tool_calls");
    }
    res.end(
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: step.tokens ?? 100, completion_tokens: 20, total_tokens: (step.tokens ?? 100) + 20 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  const trap = createServer((req, res) => {
    outside.push(req.url ?? "");
    res.writeHead(502).end();
  });
  trap.on("connect", (req, socket) => {
    outside.push(req.url ?? "");
    socket.end("HTTP/1.1 502 no\r\n\r\n");
  });
  const [port, trapPort] = [await listen(api), await listen(trap)];
  const model = {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 200_000, output: 4_000 },
  };
  const proxy = `http://127.0.0.1:${trapPort}`;
  return {
    requests,
    outside,
    summaries,
    script: (next: ChatStep[]) => void (steps = next.map((s) => ({ ...s }))),
    /** 도구를 준 마지막 요청 */
    last: () => requests.filter((r) => r.tools?.length).at(-1)!,
    /** 부모가 받은 도구의 답 — 부른 번호마다 */
    output: (id: string): string => {
      for (const request of [...requests].reverse()) {
        const found = request.messages.find((m) => m.role === "tool" && m.tool_call_id === id);
        if (found) return typeof found.content === "string" ? found.content : JSON.stringify(found.content);
      }
      return "";
    },
    config: {
      model: "fake/m1",
      providers: {
        fake: {
          name: "Fake",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "x" },
          // GPT 이름이면 OpenCode 가 `write` 와 `edit` 대신 `patch` 를 준다
          models: {
            m1: { name: "M1", ...model },
            "gpt-5.5": {
              name: "GPT",
              ...model,
              variants: [{ id: "low" }, { id: "high" }, { id: "persistent" }],
            },
            eye: { name: "Eye", ...model, capabilities: { ...model.capabilities, input: ["text", "image"] } },
          },
        },
      },
    },
    // NO_PROXY 를 주지 않는다 — 비밀번호나 도구의 토큰이 프록시로 가면 덫에 걸린다
    env: {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      ALL_PROXY: proxy,
      all_proxy: proxy,
    },
    close: () => {
      for (const server of [api, trap]) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
}
export type FakeChat = Awaited<ReturnType<typeof startFakeChat>>;
