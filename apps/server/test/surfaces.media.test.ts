import type { Attachment } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { attachments, messages } from "../src/db/schema";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { surfaceSetup } from "./helpers/surfaces";

type Setup = Awaited<ReturnType<typeof surfaceSetup>>;

/** 그 연결이 올려 두고 아직 메시지에 묶이지 않은 첨부 */
async function upload(t: Setup, name: string, over: Partial<typeof attachments.$inferInsert> = {}) {
  const id = uuid();
  await t.db.insert(attachments).values({
    id,
    workspaceId: t.workspaceId,
    channelId: t.channelId,
    uploaderType: "bridge",
    gatewayId: FAKE_GATEWAY_ID,
    name,
    mime: "image/png",
    kind: "image",
    size: 3,
    sha256: "0".repeat(64),
    createdAt: t.now(),
    ...over,
  });
  return id;
}
const CARD = `root = Column([a, b])
a = Image("artifact://비용 그래프.png", "날짜별 비용")
b = File("artifact://report.pdf")`;

describe("카드가 가리킨 첨부", () => {
  it("같은 메시지의 첨부를 이름으로 가리키면 받는다", async () => {
    const t = await surfaceSetup();
    const ids = [await upload(t, "비용 그래프.png"), await upload(t, "report.pdf", { kind: "file" })];
    const { messageId } = await t.send(CARD, { attachmentIds: ids });
    const shown = await t.shown(messageId!);
    expect(shown.attachments.map((a: Attachment) => a.id)).toEqual(ids);
    expect(shown.surface).toBeDefined();
  });

  it("없는 이름이면 메시지도 만들지 않고, 쓸 수 있는 이름을 알려 준다. 고쳐서 다시 보내면 같은 첨부가 묶인다", async () => {
    const t = await surfaceSetup();
    const id = await upload(t, "비용 그래프.png");
    await expect(t.send(CARD, { attachmentIds: [id] })).rejects.toMatchObject({
      code: "VALIDATION",
      message: "artifact://report.pdf 가 이 메시지의 첨부에 없습니다. 쓸 수 있는 파일: 비용 그래프.png",
    });
    expect(await t.db.select().from(messages)).toHaveLength(0);
    const [row] = await t.db.select().from(attachments).where(eq(attachments.id, id));
    expect(row?.messageId).toBeNull();
    await t.send('root = Image("artifact://비용 그래프.png", "비용")', { attachmentIds: [id] });
  });

  it("다른 메시지에 있는 첨부나 다른 연결이 올린 첨부는 id 를 알아도 가리킬 수 없다", async () => {
    const t = await surfaceSetup();
    const mine = await upload(t, "a.png");
    await t.send('root = Image("artifact://a.png", "a")', { attachmentIds: [mine] });
    const theirs = await upload(t, "b.png", { uploaderType: "user", gatewayId: null, uploaderId: t.userId });
    for (const id of [mine, theirs, uuid()])
      for (const attachmentIds of [[], [id]])
        await expect(
          t.send(`root = Image("artifact://${id}", "x")`, { attachmentIds }),
          `${id} ${attachmentIds.length}`,
        ).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringContaining("첨부에 없습니다") });
    expect(await t.db.select().from(messages)).toHaveLength(1);
  });

  it("고칠 때도 본다 — 없는 첨부로 바꾸면 카드가 그대로다", async () => {
    const t = await surfaceSetup();
    const id = await upload(t, "a.png");
    const sent = await t.send('$/src = "artifact://a.png"\nroot = Image($/src, "a")', {
      attachmentIds: [id],
    });
    await expect(t.update(sent.surfaceId!, '$/src = "artifact://b.png"')).rejects.toMatchObject({
      code: "VALIDATION",
    });
    expect((await t.shown(sent.messageId!)).surface?.revision).toBe(1);
    await t.update(sent.surfaceId!, '$/src = "https://images.example.com/b.png"');
    expect((await t.shown(sent.messageId!)).surface?.revision).toBe(2);
  });
});
