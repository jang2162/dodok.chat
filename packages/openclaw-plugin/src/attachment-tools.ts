/**
 * 앞서 온 메시지의 첨부를 읽는 도구 — 서버가 hello 결과로 기능 attachmentRead 를 알린 연결에서만 낸다. 읽어도 되는지는 서버가 정한다. 파일은 턴의
 * 첨부와 같은 Gateway 미디어 저장소에 둔다. `openclaw` 를 import 하지 않는다 — 저장하는 일은 index.ts 가 준다
 */
import {
  type ControlCall,
  findAgentAttachmentTool,
  formatInboundFiles,
  INBOUND_FILES_NOTICE,
  INBOUND_TEXT_MAX_BYTES,
  type InboundFile,
  isInlineText,
  ReadAttachmentGrant,
} from "@dodok/shared";
import type { BridgeClient } from "./bridge-client";
import { MediaHttpError } from "./media-http";
import { controlToolResult, toolFailure, type ToolResult, toolSuccess } from "./tool-result";

export const attachmentToolOf = findAgentAttachmentTool;

/** 파일을 Gateway 미디어 저장소에 두고 그 경로를 준다 */
export type MediaSaver = (bytes: Buffer, mime: string, name: string) => Promise<{ path: string }>;

function textOf(bytes: Buffer): string | undefined {
  if (bytes.length > INBOUND_TEXT_MAX_BYTES) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return isInlineText(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** 저장해도 에이전트가 열지 못하거나, 저장하면 지울 수 없는 경우 — 작은 글만 준다 */
const ASK_AGAIN = "내용을 추측하지 말고, 필요하면 이번 글에 다시 첨부해 달라고 하세요";
const NOT_STORED = {
  linked: `링크한 대화의 파일이라 저장하지 않습니다. 작은 텍스트가 아니어서 내용을 전하지 못했습니다. ${ASK_AGAIN}`,
  confined: `이 에이전트는 작업 폴더 밖의 파일을 열 수 없습니다. 작은 텍스트가 아니어서 내용을 전하지 못했습니다. ${ASK_AGAIN}`,
} as const;

const answer = (grant: ReadAttachmentGrant, body: string): ToolResult =>
  toolSuccess({
    ...(grant.scope === undefined ? {} : { scope: grant.scope, notice: grant.notice }),
    // Code Mode 의 프로그램도 같은 칸을 본다
    file: `[dodok files] ${INBOUND_FILES_NOTICE}\n${body}`,
  });

export async function callAttachmentTool(o: {
  call: ControlCall & { sessionKey: string; runId: string };
  bridge: Pick<BridgeClient, "sendControl" | "downloadGranted">;
  save?: MediaSaver;
  /** 파일 도구가 작업 폴더 밖을 열지 못한다(tools.fs.workspaceOnly, 샌드박스) */
  confined: boolean;
  signal?: AbortSignal;
}): Promise<ToolResult> {
  const outcome = await o.bridge.sendControl(o.call);
  if ("unknown" in outcome || !outcome.ok) return controlToolResult(outcome);
  const parsed = ReadAttachmentGrant.safeParse(outcome.data);
  // 답에는 허락이 있다 — 그대로 보이지 않는다
  if (!parsed.success)
    return toolFailure("서버 응답이 계약과 다릅니다", { message: "서버 응답이 계약과 다릅니다" });
  const grant = parsed.data;
  const name = grant.name.normalize("NFC");
  const why = grant.scope === "linked" ? "linked" : o.confined ? "confined" : undefined;
  const fail = (message: string) => toolFailure(message, { message });
  // 받아도 전할 수 없는 크기면 받지 않는다
  if (why !== undefined && grant.size > INBOUND_TEXT_MAX_BYTES) return fail(NOT_STORED[why]);
  const failed = (failure: Extract<InboundFile, { failed: unknown }>["failed"]) =>
    fail(formatInboundFiles([{ name, size: grant.size, failed: failure }]));
  let bytes: Buffer;
  try {
    ({ bytes } = await o.bridge.downloadGranted({
      id: grant.id,
      grant: grant.grant,
      ...(o.signal ? { signal: o.signal } : {}),
    }));
  } catch (error) {
    if (o.signal?.aborted) return fail("실행이 중지되어 받지 않았습니다");
    if (error instanceof MediaHttpError && error.status === 404) return failed("not_found");
    return failed(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "download");
  }
  const text = textOf(bytes);
  if (why !== undefined) {
    if (text === undefined) return fail(NOT_STORED[why]);
    return answer(grant, formatInboundFiles([{ name, size: bytes.length, text }]));
  }
  try {
    if (!o.save) throw new Error("saveMediaBuffer unavailable");
    const { path } = await o.save(bytes, grant.mime, name);
    return answer(
      grant,
      formatInboundFiles([{ name, size: bytes.length, path, ...(text === undefined ? {} : { text }) }]),
    );
  } catch {
    return failed("save");
  }
}
