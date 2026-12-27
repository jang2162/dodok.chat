/**
 * 바깥 MCP 클라이언트의 입구 `POST /mcp`(제어 MCP 스펙 「바깥 — /mcp」 절). 개인 토큰(`Authorization: Bearer dpt_…`)의 주인이 주체이고,
 * 도구는 제어 서비스가 그 사람의 지금 역할로 처리한다 — 확인 카드 없이(바깥 클라이언트는 자기 확인을 한다).
 *
 * 공식 SDK 의 Streamable HTTP 서버 트랜스포트를 상태 없는 모드(sessionIdGenerator 없음)로, 요청마다 서버·트랜스포트를 새로 만들어
 * 처리하고 닫는다. 웹 표준(Request·Response) 쪽 트랜스포트를 쓴다 — Node 쪽(StreamableHTTPServerTransport)은 같은 것을 @hono/node-server 로
 * 감싼 것이라 응답을 직접 써야 해서 Fastify 의 오류 처리·inject 를 비켜 간다. 응답은 SSE 대신 JSON(enableJsonResponse) — 바깥
 * 호출은 카드를 기다리지 않으니 흘려 보낼 것이 없다
 */
import {
  CONTROL_TOOLS,
  type ControlResult,
  controlResultText,
  controlToolJsonSchema,
  DOCUMENT_LIMITS,
  EXTERNAL_CONTROL_TOOLS,
} from "@dodok/shared";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { roleOf } from "../../auth/roles";
import type { Db } from "../../db/client";
import { type AgentTokenGuard, requireAgentToken } from "../../http/agent-token";
import { verifyPersonalToken } from "../tokens/service";
import type { ControlService } from "./service";

export const MCP_PATH = "/mcp";
/** 문서 하나의 원문(5MB)이 JSON 글자로 와도 들어가게 — 그보다 큰 원문은 서비스가 까닭과 함께 거절한다. 토큰을 본 뒤에야 본문을 받는다 */
const MCP_BODY_LIMIT = DOCUMENT_LIMITS.sourceMaxBytes * 1.6;

export type McpRouteContext = {
  db: Db;
  workspaceId: string;
  control: Pick<ControlService, "call">;
  /** 브리지·러너와 같은 규칙(bridgeFail)의 /mcp 전용 실패 카운터 — 막힌 주소는 토큰을 보지 않고 429 */
  guard: AgentTokenGuard;
  serverVersion: string;
  /** lastUsedAt 시계 — 테스트 주입 */
  now?: () => Date;
};

type Verified = { tokenId: string; userId: string };

// 트랜스포트가 보는 머리만 넘긴다 — Authorization·쿠키는 SDK 안으로 들이지 않는다
const FORWARDED_HEADERS = ["accept", "content-type", "mcp-protocol-version", "mcp-session-id"] as const;

function webRequest(request: FastifyRequest): Request {
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  // URL 은 고정 — SDK 는 DNS rebinding 보호를 켜지 않으면 호스트를 보지 않고, Host 머리를 넣으면 이상한 값(공백·괄호)에 URL 생성이 던진다
  return new Request(`http://localhost${MCP_PATH}`, { method: "POST", headers });
}

/** 결과 글은 러너·플러그인 도구와 같은 꼴 — shared controlResultText */
function toolResult(result: ControlResult): CallToolResult {
  const { text, isError } = controlResultText(result);
  return { ...(isError ? { isError } : {}), content: [{ type: "text", text }] };
}

function mcpServer(ctx: McpRouteContext, userId: string): Server {
  const server = new Server({ name: "dodok", version: ctx.serverVersion }, { capabilities: { tools: {} } });
  // 채널 안 에이전트 런 전용 도구(access agent — 서브세션)는 싣지 않는다 — 불러도 제어 서비스가 NOT_FOUND
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...CONTROL_TOOLS.filter((tool) => tool.access !== "agent"), ...EXTERNAL_CONTROL_TOOLS].map(
      (tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: controlToolJsonSchema(tool) as { type: "object" },
      }),
    ),
  }));
  // 입력 검사는 제어 서비스가 도구의 Zod 스키마로 한다(VALIDATION) — 여기서 따로 보지 않는다
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    toolResult(
      await ctx.control.call({ userId, via: "pat" }, request.params.name, request.params.arguments ?? {}),
    ),
  );
  return server;
}

export function registerMcpRoute(fastify: FastifyInstance, ctx: McpRouteContext): void {
  const now = ctx.now ?? (() => new Date());
  const verified = new WeakMap<FastifyRequest, unknown>();
  const auth = requireAgentToken({
    verify: async (presented) =>
      (await ctx.db.section(() => verifyPersonalToken(ctx.db, presented, now()))) ?? null,
    guard: ctx.guard,
    path: "mcp",
    route: MCP_PATH,
    verified,
    // 비활성화는 토큰을 모두 폐기하지만(멤버 비활성화와 같은 트랜잭션), 역할은 호출 때마다 읽는다(결정 7) — membership 이 없으면
    // 맞는 토큰이어도 401. 맞혀 본 것이 아니라 실패로 세지 않는다
    accept: async (result) =>
      (await ctx.db.section(() => roleOf(ctx.db, ctx.workspaceId, (result as Verified).userId))) !==
      undefined,
  });

  fastify.post(MCP_PATH, { onRequest: auth, bodyLimit: MCP_BODY_LIMIT }, async (request, reply) => {
    const { userId } = verified.get(request) as Verified;
    const server = mcpServer(ctx, userId);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(webRequest(request), { parsedBody: request.body });
      reply.status(response.status);
      response.headers.forEach((value, name) => {
        reply.header(name, value);
      });
      const body = await response.text();
      return reply.send(body.length === 0 ? undefined : body);
    } finally {
      await server.close();
    }
  });

  // 상태 없는 서버라 SSE 스트림(GET)·세션 끝내기(DELETE)가 없다 — MCP 규격대로 405
  const notAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .status(405)
      .header("allow", "POST")
      .send({ code: "VALIDATION", message: "method not allowed — POST only" });
  fastify.get(MCP_PATH, notAllowed);
  fastify.delete(MCP_PATH, notAllowed);
}
