import type { ReadAttachmentGrant } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { callAttachmentTool } from "../src/attachment-tools";
import { createControlToolFactory } from "../src/control-tools";
import { MediaHttpError } from "../src/media-http";

const A = "01a0cc16-22ee-7018-826c-000000000001";
const M = "0192f000-0000-7000-8000-00000000b001";
const GRANT = "SECRET-GRANT";
const grant = (more: Partial<ReadAttachmentGrant> = {}): ReadAttachmentGrant => ({
  id: A,
  messageId: M,
  name: "노트.md",
  mime: "text/markdown",
  kind: "file",
  size: 6,
  order: 1,
  grant: GRANT,
  ...more,
});
async function run(
  o: {
    more?: Partial<ReadAttachmentGrant>;
    bytes?: Buffer;
    confined?: boolean;
    error?: Error;
    save?: false;
  } = {},
) {
  const saved: string[] = [];
  const asked: string[] = [];
  const result = await callAttachmentTool({
    call: { callId: "c", sessionKey: "s", runId: "r", tool: "read_attachment", args: {} },
    bridge: {
      sendControl: async () => ({ ok: true, data: grant(o.more) }),
      downloadGranted: async (d) => {
        asked.push(d.grant);
        if (o.error) throw o.error;
        return { bytes: o.bytes ?? Buffer.from("본문"), mime: "x" };
      },
    },
    confined: o.confined ?? false,
    ...(o.save === false
      ? {}
      : { save: async (_b, _m, name) => (saved.push(name), { path: `/media/inbound/${name}` }) }),
  });
  expect(JSON.stringify(result)).not.toContain(GRANT);
  return { ...result, text: result.content[0]!.text, saved, asked };
}

describe("dodok_read_attachment", () => {
  it("미디어 저장소의 경로와 작은 본문을 글과 details 에 모두 싣는다", async () => {
    const r = await run();
    expect(r.details).toMatchObject({ ok: true });
    for (const text of [r.text, JSON.stringify(r.details)]) {
      expect(text).toContain("/media/inbound/노트.md");
      expect(text).toContain("본문");
    }
    expect(r.saved).toEqual(["노트.md"]);
  });

  it("링크한 대화의 것은 저장하지 않고 작은 본문만 준다", async () => {
    const r = await run({ more: { scope: "linked", notice: "링크한 DM" } });
    expect(r.saved).toEqual([]);
    expect(r.details).toMatchObject({ ok: true, scope: "linked", notice: "링크한 DM" });
    expect(r.text).toContain("본문");
    expect(r.text).not.toContain("/media/");
  });

  it("작업 폴더 밖을 못 열면 작은 본문만 주고, 큰 것은 받지 않고 다시 첨부해 달라고 한다", async () => {
    const small = await run({ confined: true });
    expect(small).toMatchObject({ saved: [], details: { ok: true } });
    expect(small.text).toContain("본문");
    const big = await run({ confined: true, more: { size: 40_000 } });
    expect(big).toMatchObject({ saved: [], asked: [], details: { ok: false } });
    expect(big.text).toContain("다시 첨부해 달라고");
    const binary = await run({ confined: true, bytes: Buffer.from([0, 1, 2]) });
    expect(binary).toMatchObject({ saved: [], details: { ok: false } });
  });

  it("받지 못했거나 저장하지 못하면 까닭을 말한다", async () => {
    expect((await run({ error: new MediaHttpError("x", 404) })).text).toContain("서버에서 찾을 수 없음");
    expect((await run({ save: false })).text).toContain("저장 실패");
  });

  it("서버와 연결이 모두 알 때만 도구가 보인다", () => {
    const names = (bridge: object) =>
      createControlToolFactory({ getBridge: () => bridge as never })({
        sessionKey: "agent:ctl:dodok:channel:01a09fc9-d204-7551-89d6-38544d07a102",
      })!.map((t) => t.name);
    const supports = (f: string) => f === "attachmentRead";
    const downloadGranted = () => undefined;
    expect(names({ supports, downloadGranted })).toContain("dodok_read_attachment");
    expect(names({ supports })).not.toContain("dodok_read_attachment");
    expect(names({ supports: () => false, downloadGranted })).not.toContain("dodok_read_attachment");
  });
});
