/**
 * 업데이트 확인(plugin-update-check·plugin-update-repro)이 쓰는 가짜 모델 — OpenAI 모양의 주소 하나로, 무엇을 물어도 같은 글을 답한다.
 * 플러그인이 붙는 것에 더해 그 OpenClaw 판에서 정말 답하는지 본다. 진짜 모델도 비밀 값도 쓰지 않는다
 */
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { dodokSessionKey, type OutboundMessage } from "@dodok/shared";
import Fastify from "fastify";
import type { createOpenClawAdapter } from "../openclaw-adapter";

const ANSWER = "DODOK_CHECK_ANSWER";

export async function startFakeModel() {
  const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024 });
  let calls = 0;
  app.post("/v1/chat/completions", async (request, reply) => {
    calls += 1;
    const base = { id: `check-${calls}`, created: Math.floor(Date.now() / 1000), model: "fixed" };
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    if ((request.body as { stream?: boolean }).stream !== true)
      return {
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }],
        usage,
      };
    const chunk = (delta: object, finish: string | null, more: object = {}) =>
      `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...more })}\n\n`;
    return reply
      .type("text/event-stream")
      .send(
        `${chunk({ role: "assistant", content: ANSWER }, null)}${chunk({}, "stop", { usage })}data: [DONE]\n\n`,
      );
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return {
    calls: () => calls,
    close: () => app.close(),
    /** `openclaw config patch` 로 넣는 설정 */
    config: {
      models: {
        providers: {
          "dodok-check": {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: "not-a-secret",
            api: "openai-completions",
            models: [
              {
                id: "fixed",
                name: "fixed",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 200_000,
                maxTokens: 4_096,
              },
            ],
          },
        },
      },
      agents: { defaults: { model: "dodok-check/fixed" } },
    },
  };
}

/** 사람이 에이전트를 한 번 부르고, 플러그인이 보낸 답(정본)을 기다린다 — `outbox` 는 어댑터의 onCanonical 이 모은 것 */
export async function askOnce(
  adapter: ReturnType<typeof createOpenClawAdapter>,
  gatewayId: string,
  outbox: OutboundMessage[],
): Promise<{ ok: boolean; seconds: number; detail: unknown }> {
  const began = Date.now();
  const seconds = () => Math.round((Date.now() - began) / 1000);
  const conversationId = randomUUID();
  const runId = randomUUID();
  const sent = await adapter
    .send(
      {
        deliveryId: randomUUID(),
        kind: "message",
        channelId: conversationId,
        conversationId,
        conversationTitle: "check",
        agentId: "main",
        sessionKey: dodokSessionKey("main", conversationId),
        runId,
        message: {
          id: randomUUID(),
          author: { type: "user", handle: "check", displayName: "check" },
          text: "안녕하세요",
          attachments: [],
          ts: new Date().toISOString(),
        },
        context: {
          recentMessages: [],
          participants: [
            { type: "user", handle: "check", displayName: "check", isSelf: false },
            { type: "agent", handle: "main", displayName: "main", isSelf: true },
          ],
          relayRules: "",
        },
        options: {},
      },
      { connectionId: gatewayId },
    )
    .catch((error: unknown) => ({ failed: String(error) }));
  while (seconds() < 90) {
    const found = outbox.find((message) => message.conversationId === conversationId);
    if (found)
      return { ok: found.text.includes(ANSWER), seconds: seconds(), detail: found.text.slice(0, 300) };
    if ("failed" in sent) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { ok: false, seconds: seconds(), detail: sent };
}
