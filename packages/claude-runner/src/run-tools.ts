import type { InboundDeliver } from "@dodok/shared";
import { createControlTools } from "./control-tools";
import { createDocumentTools } from "./document-tools";
import type { SdkPort } from "./drivers/claude/sdk";
import { createDodokMcpServer, createPoster } from "./post-tool";
import type { RunSink } from "./sink";
import { createSurfaceTools } from "./surface-tools";

/** 실행 하나의 dodok 도구 — SDK 안의 서버를 쓸 수 없는 프로그램이 HTTP(dodok-mcp-http.ts)로 쓴다 */
export function createRunMcpServer(o: {
  sdk: Pick<SdkPort, "createMcpServer">;
  deliver: InboundDeliver;
  sink: RunSink;
  workdir: string;
  signal: AbortSignal;
}) {
  const { deliver, sink, workdir, signal } = o;
  return createDodokMcpServer({
    sdk: o.sdk as SdkPort,
    post: createPoster({
      workdir,
      deliver,
      http: sink.http,
      send: (m) => sink.post(m),
      mask: sink.mask,
      signal,
    }),
    tools: [
      ...createControlTools({
        runId: deliver.runId,
        call: (call) => sink.control(call),
        board: sink.board,
        boardSelfAdd: sink.boardSelfAdd,
      }),
      ...(sink.documents
        ? createDocumentTools({
            workdir,
            binding: async () => ({
              runId: deliver.runId,
              conversationId: deliver.conversationId,
              signal,
              http: sink.http,
              mask: sink.mask,
              control: (call) => sink.control(call),
            }),
          })
        : []),
      ...(sink.a2ui
        ? createSurfaceTools({
            binding: async () => ({
              deliver,
              signal,
              post: (m) => sink.post(m),
              updateSurface: (u) => sink.updateSurface(u),
            }),
            unbound: "",
            forms: sink.a2uiForms,
          })
        : []),
    ],
  });
}
