import { randomUUID } from "node:crypto";
import {
  AGENT_ATTACHMENT_TOOLS,
  type ControlCall,
  controlResultText,
  formatInboundFiles,
  INBOUND_FILES_NOTICE,
  ReadAttachmentGrant,
} from "@dodok/shared";
import type { AttachmentsHttp } from "./attachments-http";
import type { ControlCallOutcome } from "./control-tools";
import { defineSdkTool, type SdkMcpTool } from "./drivers/claude/sdk";
import { FOLLOWUP_UNBOUND_MESSAGE } from "./drivers/claude/session-process";
import { receiveEarlier, type SessionFiles } from "./inbound-files";
import { POST_STOPPED_MESSAGE } from "./post-tool";

// 앞서 온 메시지의 첨부를 읽는 도구 — 서버가 hello 로 기능 attachmentRead 를 알린 연결에서만 싣는다. 읽어도 되는지는 서버가 정하고, 러너는
// 받은 허락으로 파일을 세션의 폴더에 둔다

export const ATTACHMENT_TOOL_FULL_NAMES: readonly string[] = AGENT_ATTACHMENT_TOOLS.map(
  (t) => `mcp__dodok__${t.name}`,
);

/** 지금 턴의 실행 — 붙든 프로세스에서는 턴마다 바뀐다 */
export type AttachmentRunBinding = {
  runId: string;
  signal: AbortSignal;
  http: AttachmentsHttp;
  control: (call: ControlCall & { runId: string }) => Promise<ControlCallOutcome>;
};

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const answer = (text: string, isError = false): ToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError } : {}),
});

export function createAttachmentTools(deps: {
  files: SessionFiles;
  binding: () => Promise<AttachmentRunBinding | undefined>;
}): SdkMcpTool[] {
  return AGENT_ATTACHMENT_TOOLS.map((tool) =>
    defineSdkTool(tool.name, tool.description, tool.input.shape, async (args): Promise<ToolResult> => {
      const b = await deps.binding();
      if (!b) return answer(FOLLOWUP_UNBOUND_MESSAGE, true);
      const outcome = await b.control({
        callId: randomUUID(),
        runId: b.runId,
        tool: tool.name,
        args: args as Record<string, unknown>,
      });
      if ("unknown" in outcome || !outcome.ok) return answer(controlResultText(outcome).text, true);
      const grant = ReadAttachmentGrant.safeParse(outcome.data);
      // 답에는 허락이 있다 — 그대로 보이지 않는다
      if (!grant.success) return answer("서버 응답이 계약과 다릅니다", true);
      const file = await receiveEarlier(grant.data, { ...b, files: deps.files });
      if (b.signal.aborted) return answer(POST_STOPPED_MESSAGE, true);
      const linked = grant.data.scope === "linked";
      return answer(
        [
          `[dodok files] ${INBOUND_FILES_NOTICE}`,
          ...(linked ? [`${grant.data.notice ?? ""} 이 파일은 이 실행이 끝나면 지워집니다.`.trim()] : []),
          formatInboundFiles([file]),
        ].join("\n"),
        "failed" in file,
      );
    }),
  );
}
