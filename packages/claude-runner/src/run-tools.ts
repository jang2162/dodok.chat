import type { InboundDeliver } from "@dodok/shared";
import { createAttachmentTools } from "./attachment-tool";
import { createControlTools } from "./control-tools";
import { createDocumentTools } from "./document-tools";
import type { SdkPort } from "./drivers/claude/sdk";
import type { SessionFiles } from "./inbound-files";
import { createDodokMcpServer, createFileUploader, createPoster } from "./post-tool";
import type { RunSink } from "./sink";
import { createSurfaceTools } from "./surface-tools";

/** 실행 하나의 dodok 도구 — SDK 안의 서버를 쓸 수 없는 프로그램이 HTTP(dodok-mcp-http.ts)로 쓴다 */
export function createRunMcpServer(o: {
  sdk: Pick<SdkPort, "createMcpServer">;
  deliver: InboundDeliver;
  sink: RunSink;
  workdir: string;
  signal: AbortSignal;
  files?: SessionFiles;
}) {
  const { deliver, sink, workdir, signal } = o;
  const uploads = { workdir, deliver, http: sink.http, mask: sink.mask, signal };
  return createDodokMcpServer({
    sdk: o.sdk as SdkPort,
    post: createPoster({ ...uploads, send: (m) => sink.post(m) }),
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
      ...(sink.attachmentRead && o.files
        ? createAttachmentTools({
            files: o.files,
            binding: async () => ({
              runId: deliver.runId,
              signal,
              http: sink.http,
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
              upload: createFileUploader(uploads),
            }),
            unbound: "",
            forms: sink.a2uiForms,
            media: sink.a2uiMedia,
            charts: sink.a2uiCharts,
          })
        : []),
    ],
  });
}
