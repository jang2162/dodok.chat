/**
 * 문서 도구(문서 스펙 6.2) — 서버가 hello 결과로 기능 documents 를 알린 연결에서만 낸다. 파일은 그 에이전트의 작업 폴더 안의 것만 읽는다.
 * `openclaw` 를 import 하지 않는다 — 파일을 여는 일은 index.ts 가 SDK 의 로더(message 도구와 같은 것)로 준다
 */
import { isUtf8 } from "node:buffer";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  AGENT_DOCUMENT_TOOLS,
  type AgentDocumentToolName,
  AgentPublishDocumentInput,
  type BridgeControlCall,
  type ControlResult,
  type ControlUnknownResult,
  type DocumentCodec,
  documentMasker,
  type DocumentSourceFile,
  parseDodokSessionKey,
  prepareDocument,
} from "@dodok/shared";
import type { BridgeClient } from "./bridge-client";
import { loadFailureReason, uploadFailureReason } from "./outbound-media";

export const documentToolOf = (name: string) => AGENT_DOCUMENT_TOOLS.find((t) => t.name === name);

/** 작업 폴더 `root` 안의 파일 하나를 읽는다. 밖이거나 없으면 던진다 */
export type WorkspaceFileLoader = (
  path: string,
  root: string,
  maxBytes: number,
) => Promise<{
  buffer: Buffer;
  contentType?: string | undefined;
}>;
export const FILE_MAX_BYTES = 20 * 1024 * 1024;

const CODEC: DocumentCodec = {
  encode: (text) => Buffer.from(text, "utf8"),
  decode: (bytes) => (isUtf8(bytes) ? new TextDecoder().decode(bytes) : undefined),
  base64: (bytes) => Buffer.from(bytes).toString("base64"),
};

/** 적은 경로와 링크를 푼 경로 — macOS 의 `/tmp` 처럼 둘이 다를 수 있다 */
function rootsOf(dir: string): string[] {
  try {
    return [dir, realpathSync(dir)];
  } catch {
    return [dir];
  }
}

type Outcome = ControlResult | ControlUnknownResult;
const refuse = (message: string): Outcome => ({ ok: false, error: { code: "VALIDATION", message } });

/** 로더는 주소도 받는다 — 도구가 싣는 것은 작업 폴더의 파일뿐이다 */
export const isAddress = (path: string) => /^(?:[a-z][a-z0-9+.-]+:|[\\/]{2})/i.test(path);

async function read(
  load: WorkspaceFileLoader | undefined,
  root: string | undefined,
  path: string,
): Promise<DocumentSourceFile> {
  const name = path.split(/[\\/]/).at(-1) ?? "";
  if (!load || !root)
    return { ok: false, reason: "이 실행에는 작업 폴더가 없습니다. 파일 대신 content로 보내세요" };
  if (isAddress(path)) return { ok: false, reason: `- ${name}: 작업 폴더의 파일이 아닙니다` };
  try {
    return { ok: true, bytes: (await load(path, root, FILE_MAX_BYTES)).buffer };
  } catch (error) {
    return { ok: false, reason: `- ${name}: ${loadFailureReason(error, FILE_MAX_BYTES)}` };
  }
}

const RETRY_WAITS_MS = [1000, 2000, 4000, 8000, 15_000];

export async function callDocumentTool(o: {
  tool: AgentDocumentToolName;
  args: Record<string, unknown>;
  call: Omit<BridgeControlCall, "tool" | "args">;
  bridge: Pick<BridgeClient, "sendControl" | "uploadFile">;
  load?: WorkspaceFileLoader;
  workspaceDir?: string;
  signal?: AbortSignal;
  wait?: (ms: number) => Promise<void>;
}): Promise<Outcome> {
  const { bridge, call, signal } = o;
  if (o.tool !== "publish_document") return bridge.sendControl({ ...call, tool: o.tool, args: o.args });
  const input = AgentPublishDocumentInput.safeParse(o.args);
  if (!input.success)
    return refuse(input.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const conversationId = parseDodokSessionKey(call.sessionKey)!.conversationId;
  let prepared: Awaited<ReturnType<typeof prepareDocument>>;
  try {
    prepared = await prepareDocument(input.data, {
      codec: CODEC,
      mask: documentMasker(o.workspaceDir ? rootsOf(o.workspaceDir) : [], homedir()),
      read: (path) => read(o.load, o.workspaceDir, path),
      upload: async (bytes, name) => (await bridge.uploadFile({ conversationId, bytes, name })).id,
    });
  } catch (error) {
    return refuse(`문서를 올리지 못했습니다. ${uploadFailureReason(error)}`);
  }
  const stopped = (): Outcome => ({
    ok: false,
    error: { code: "EXPIRED", message: "실행이 중지되어 보내지 않았습니다" },
  });
  if (signal?.aborted) return stopped();
  if ("error" in prepared) return refuse(prepared.error);
  const publish = { ...call, tool: o.tool, args: prepared.call };
  const first = await bridge.sendControl(publish);
  if (!("unknown" in first)) return first;
  // 답을 못 받았다 — 같은 callId 로 다시 보내면 서버가 저장한 것을 그대로 답하고, 저장하지 못했으면 이번에 저장한다
  const wait = o.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (const ms of RETRY_WAITS_MS) {
    await wait(ms);
    if (signal?.aborted) return first;
    const again = await bridge.sendControl(publish);
    if ("unknown" in again) continue;
    if (!again.ok && again.error.code === "ADAPTER_UNAVAILABLE") continue;
    // 그사이 서버가 실행을 닫았다 — 저장됐는지는 여전히 모른다
    return !again.ok && again.error.code === "NOT_FOUND" ? first : again;
  }
  return first;
}
