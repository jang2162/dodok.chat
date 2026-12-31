import { z } from "zod";
import { Id } from "../common";
import { CONTROL_UNTRUSTED_CONTENT_NOTICE, ReadMessagesScopeFields } from "./tools";

// 앞서 온 메시지의 첨부를 읽는 도구 — 채널 안 에이전트의 실행에서만. 서버는 읽어도 되는지 판정하고 한 번 쓰는 허락을 주고, 러너나 플러그인이
// 그 허락으로 바이트를 받아 경로와 작은 본문을 모델에게 준다. 허락은 모델에게 보이지 않는다

export const ReadAttachmentInput = z.object({ messageId: Id, attachmentId: Id });
export type ReadAttachmentInput = z.infer<typeof ReadAttachmentInput>;

export const AGENT_ATTACHMENT_TOOLS = [
  {
    name: "read_attachment",
    description:
      "Read a file attached to an earlier message. Pass the message id and the attachment id exactly as read_messages returned them. " +
      "Returns a local path to open with your file tools, and the text itself when the file is small. " +
      "Files attached to the message you are answering are already given to you — do not call this for them. " +
      CONTROL_UNTRUSTED_CONTENT_NOTICE,
    input: ReadAttachmentInput,
  },
] as const;
export type AgentAttachmentToolName = (typeof AGENT_ATTACHMENT_TOOLS)[number]["name"];
export const findAgentAttachmentTool = (name: string) => AGENT_ATTACHMENT_TOOLS.find((t) => t.name === name);

/** 한 실행이 이 도구로 받을 수 있는 양 — 서버가 센다 */
export const READ_ATTACHMENT_LIMITS = { perRun: 20, bytesPerRun: 100 * 1024 * 1024 } as const;

/** 서버가 도구 호출에 주는 답. grant 를 그대로 모델에게 넘기지 않는다 */
export const ReadAttachmentGrant = ReadMessagesScopeFields.extend({
  id: Id,
  messageId: Id,
  name: z.string(),
  mime: z.string(),
  kind: z.enum(["image", "file"]),
  size: z.int().min(0),
  /** 저장할 이름의 순번 — 그 메시지의 파일이 먼저, 이미지가 뒤. 파일은 실행에 온 첨부의 순번과 같다 */
  order: z.int().min(1),
  grant: z.string().min(1),
});
export type ReadAttachmentGrant = z.infer<typeof ReadAttachmentGrant>;

/** 첨부를 받는 HTTP 요청의 머리말 — 주소에 넣으면 프록시 기록에 남는다 */
export const ATTACHMENT_GRANT_HEADER = "x-dodok-attachment-grant";
