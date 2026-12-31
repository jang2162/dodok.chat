import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttachmentsHttp } from "../../src/attachments-http";
import { createFileStore } from "../../src/inbound-files";
import { runStart } from "./fixtures";

/** 첨부 하나를 받는 실행과, 다른 대화가 받아 둔 첨부 */
export function receivedFiles(base: string) {
  const store = createFileStore(join(base, "files"));
  const { providerSessionId: _, ...start } = runStart();
  const files = store.of(start.deliver.sessionKey);
  const other = join(store.of("other").dir, "m1");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "1-x.md"), "OTHERBODY\n");
  const attach = (messageId: string, name: string, body: string) => {
    const id = "01a0cc16-22ee-7018-826c-000000000001";
    const http: AttachmentsHttp = {
      upload: () => Promise.reject(new Error("no")),
      download: async () => ({ bytes: Buffer.from(body), mime: "application/octet-stream" }),
    };
    const message = {
      ...start.deliver.message,
      id: messageId,
      attachments: [
        {
          id,
          kind: "file" as const,
          url: `artifact://${id}`,
          name,
          mime: "application/octet-stream",
          size: 9,
        },
      ],
    };
    return { http, spec: { files, start: { ...start, deliver: { ...start.deliver, message } } } };
  };
  return { files, other: join(other, "1-x.md"), attach };
}
/** 저장된 자리 */
export const placeOfFile = (dir: string, messageId: string, name: string) => join(dir, messageId, name);
