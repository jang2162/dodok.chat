import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  AGENT_DOCUMENT_TOOLS,
  AgentPublishDocumentInput,
  type AgentDocumentToolName,
  type ControlUnknownResult,
  type ControlResult,
  controlResultText,
  type DocumentCodec,
  type DocumentSourceFile,
  prepareDocument,
} from "@dodok/shared";
import type { AttachmentsHttp } from "./attachments-http";
import { defineSdkTool, type SdkMcpTool } from "./drivers/claude/sdk";
import {
  checkPostFiles,
  type FilesFs,
  nodeFilesFs,
  openCheckedFile,
  POST_FILES_UNSUPPORTED,
  postFileRejection,
  readCheckedFile,
} from "./files";
import { type PathMasker, createPathMasker, workdirRoots } from "./mask";
import { FOLLOWUP_UNBOUND_MESSAGE } from "./drivers/claude/session-process";
import { POST_STOPPED_MESSAGE } from "./post-tool";

// 문서 도구(문서 스펙 6.2) — 서버가 hello 로 기능 documents 를 알린 연결에서만 싣는다. 파일 검사는 post 도구의 것(files.ts) 그대로다

/** 모델이 보는 이름 — allowedTools 에 싣는다. 자기 대화에 글을 남기는 일이라 묻지 않는다(post 와 같다) */
export const DOCUMENT_TOOL_FULL_NAMES: readonly string[] = AGENT_DOCUMENT_TOOLS.map(
  (t) => `mcp__dodok__${t.name}`,
);

const CODEC: DocumentCodec = {
  encode: (text) => Buffer.from(text, "utf8"),
  decode: (bytes) => (isUtf8(bytes) ? new TextDecoder().decode(bytes) : undefined),
  base64: (bytes) => Buffer.from(bytes).toString("base64"),
};

/** 지금 턴의 실행 — 붙든 프로세스에서는 턴마다 바뀐다 */
export type DocumentRunBinding = {
  runId: string;
  conversationId: string;
  signal: AbortSignal;
  http: AttachmentsHttp;
  mask: PathMasker;
  control: (call: {
    callId: string;
    runId: string;
    tool: AgentDocumentToolName;
    args: Record<string, unknown>;
  }) => Promise<ControlResult | ControlUnknownResult>;
};

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const failure = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** 작업 디렉터리 안의 파일 하나를 읽는다 — 연 fd 에서 읽으므로 검사와 읽기 사이에 바꿔 쳐도 밖의 파일이 아니다 */
export function readWorkdirFile(
  workdir: string,
  path: string,
  fs: FilesFs = nodeFilesFs,
): DocumentSourceFile {
  if (!fs.supported) return { ok: false, reason: POST_FILES_UNSUPPORTED };
  const check = checkPostFiles(workdir, [path], fs).checks[0]!;
  if (!check.ok) return { ok: false, reason: postFileRejection(check) };
  const opened = openCheckedFile(check, fs);
  if (!opened.ok) return { ok: false, reason: postFileRejection(opened) };
  try {
    const bytes = readCheckedFile(opened.fd, check, fs);
    return bytes
      ? { ok: true, bytes }
      : { ok: false, reason: postFileRejection({ ok: false, rel: check.rel, reason: "changed" }) };
  } finally {
    fs.close(opened.fd);
  }
}

/**
 * 문서의 글에서 이 컴퓨터의 경로를 가린다 — 작업 디렉터리는 상대 경로로, 홈은 `~` 로. 답 글의 가림(sink.mask)을 그대로 쓰지 않는 것은
 * `</p>` 같은 닫는 태그를 경로로 읽어 HTML 을 부수기 때문이다
 */
export function documentMasker(workdir: string, home = homedir()): (text: string) => string {
  const inside = createPathMasker(workdirRoots(workdir), { showOutside: true });
  const root = home.replace(/\/+$/, "");
  if (root.length < 3) return inside;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (text) => inside(text).replace(new RegExp(`(?<![\\w/.-])${escaped}(?![\\w.-])`, "g"), "~");
}

export function createDocumentTools(deps: {
  workdir: string;
  binding: () => Promise<DocumentRunBinding | undefined>;
  newId?: () => string;
  fs?: FilesFs;
}): SdkMcpTool[] {
  const maskText = documentMasker(deps.workdir);
  const send = async (b: DocumentRunBinding, tool: AgentDocumentToolName, args: Record<string, unknown>) => {
    const { text, isError } = controlResultText(
      await b.control({ callId: (deps.newId ?? randomUUID)(), runId: b.runId, tool, args }),
    );
    return { content: [{ type: "text" as const, text }], ...(isError ? { isError } : {}) };
  };
  return AGENT_DOCUMENT_TOOLS.map((tool) =>
    defineSdkTool(tool.name, tool.description, tool.input.shape, async (args): Promise<ToolResult> => {
      const b = await deps.binding();
      if (!b) return failure(FOLLOWUP_UNBOUND_MESSAGE);
      if (tool.name !== "publish_document") return send(b, tool.name, args as Record<string, unknown>);
      const input = AgentPublishDocumentInput.safeParse(args);
      if (!input.success)
        return failure(
          `입력이 틀렸습니다. ${input.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
      const { title, note } = input.data;
      let prepared: Awaited<ReturnType<typeof prepareDocument>>;
      try {
        prepared = await prepareDocument(
          { ...input.data, title: b.mask(title), ...(note === undefined ? {} : { note: b.mask(note) }) },
          {
            codec: CODEC,
            read: async (path) => readWorkdirFile(deps.workdir, path, deps.fs),
            upload: async (bytes, name) =>
              (
                await b.http.upload({
                  conversationId: b.conversationId,
                  bytes,
                  name,
                  mime: "text/plain",
                  signal: b.signal,
                })
              ).id,
            mask: maskText,
          },
        );
      } catch (error) {
        if (b.signal.aborted) return failure(POST_STOPPED_MESSAGE);
        return failure(
          `문서를 올리지 못했습니다(${error instanceof Error ? b.mask(error.message) : "알 수 없는 오류"})`,
        );
      }
      if (b.signal.aborted) return failure(POST_STOPPED_MESSAGE);
      if ("error" in prepared) return failure(prepared.error);
      return send(b, "publish_document", prepared.call);
    }),
  );
}
