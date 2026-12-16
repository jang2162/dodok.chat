import { describe, expect, it } from "vitest";
import {
  buildTurnFacts,
  EditMessageBody,
  formatMessageChanges,
  INBOUND_MESSAGE_CHANGE_TEXT_MAX,
  INBOUND_MESSAGE_CHANGES_MAX,
  InboundContext,
  InboundMessageChange,
  Message,
} from "../src";

const MSG = "01a09fc9-d204-7551-89d6-38544d07a101";
const hhmm = (iso: string) => iso.slice(11, 16);

const edited = (over: Partial<InboundMessageChange> = {}): InboundMessageChange => ({
  messageId: MSG,
  kind: "edited",
  author: { handle: "mia" },
  ts: "2026-12-16T09:05:00Z",
  text: "새 본문",
  ...over,
});

const deleted = (over: Partial<InboundMessageChange> = {}): InboundMessageChange => ({
  messageId: MSG,
  kind: "deleted",
  author: { handle: "mia" },
  ts: "2026-12-16T09:06:00Z",
  ...over,
});

const baseContext = { recentMessages: [], participants: [], relayRules: "" };

describe("formatMessageChanges", () => {
  it("비면 null", () => {
    expect(formatMessageChanges([], undefined, hhmm)).toBeNull();
  });

  it("고침 하나 — 머리 줄 다음에 새 본문", () => {
    expect(formatMessageChanges([edited()], undefined, hhmm)).toBe(
      "고쳐지거나 지워진 글:\n[09:05] @mia 글을 고침: 새 본문",
    );
  });

  it("지움 — 지운 사람이 없거나 작성자면 작성자만, 다르면 지운 사람도", () => {
    expect(formatMessageChanges([deleted()], undefined, hhmm)).toBe(
      "고쳐지거나 지워진 글:\n[09:06] @mia 글을 지움",
    );
    expect(formatMessageChanges([deleted({ by: { handle: "mia" } })], undefined, hhmm)).toBe(
      "고쳐지거나 지워진 글:\n[09:06] @mia 글을 지움",
    );
    expect(
      formatMessageChanges(
        [deleted({ author: { handle: "dev" }, by: { handle: "owner" } })],
        undefined,
        hhmm,
      ),
    ).toBe("고쳐지거나 지워진 글:\n[09:06] @dev 글을 @owner 이 지움");
  });

  it("지움 줄은 text 가 실려 와도 본문을 싣지 않는다", () => {
    const out = formatMessageChanges([deleted({ text: "옛 본문" })], undefined, hhmm);
    expect(out).not.toContain("옛 본문");
  });

  it("상한 밖으로 밀린 수는 끝 줄", () => {
    const out = formatMessageChanges([edited()], 3, hhmm)!;
    expect(out.split("\n").at(-1)).toBe("(그 밖에 3건)");
  });

  it("줄은 시각 오름차순, 고친 본문의 줄바꿈은 한 줄로 접는다", () => {
    const out = formatMessageChanges(
      [edited({ ts: "2026-12-16T09:10:00Z", text: "첫 줄\n---\n둘째 줄" }), deleted()],
      undefined,
      hhmm,
    )!;
    expect(out.split("\n")).toEqual([
      "고쳐지거나 지워진 글:",
      "[09:06] @mia 글을 지움",
      "[09:10] @mia 글을 고침: 첫 줄 --- 둘째 줄",
    ]);
  });
});

describe("계약", () => {
  it("InboundContext.messageChanges — 상한까지 받고 넘으면 거절", () => {
    const ok = Array.from({ length: INBOUND_MESSAGE_CHANGES_MAX }, () => edited());
    expect(InboundContext.safeParse({ ...baseContext, messageChanges: ok }).success).toBe(true);
    expect(InboundContext.safeParse({ ...baseContext, messageChanges: [...ok, edited()] }).success).toBe(
      false,
    );
    expect(INBOUND_MESSAGE_CHANGES_MAX).toBe(20);
  });

  it("messageChangesOmitted 는 1 이상", () => {
    expect(InboundContext.safeParse({ ...baseContext, messageChangesOmitted: 0 }).success).toBe(false);
    expect(InboundContext.safeParse({ ...baseContext, messageChangesOmitted: 2 }).success).toBe(true);
  });

  it("고친 본문 상한", () => {
    expect(INBOUND_MESSAGE_CHANGE_TEXT_MAX).toBe(1000);
    expect(
      InboundMessageChange.safeParse(edited({ text: "가".repeat(INBOUND_MESSAGE_CHANGE_TEXT_MAX) })).success,
    ).toBe(true);
    expect(
      InboundMessageChange.safeParse(edited({ text: "가".repeat(INBOUND_MESSAGE_CHANGE_TEXT_MAX + 1) }))
        .success,
    ).toBe(false);
  });

  it("EditMessageBody — 본문 상한은 보내기와 같다", () => {
    expect(EditMessageBody.safeParse({ bodyMd: "고친 글" }).success).toBe(true);
    expect(EditMessageBody.safeParse({ bodyMd: "a".repeat(100_000) }).success).toBe(true);
    expect(EditMessageBody.safeParse({ bodyMd: "a".repeat(100_001) }).success).toBe(false);
    expect(EditMessageBody.safeParse({}).success).toBe(false);
  });

  it("Message.deletedAt 은 선택 칸", () => {
    const m = {
      id: MSG,
      channelId: MSG,
      conversationId: MSG,
      seq: 1,
      kind: "normal",
      authorType: "user",
      authorId: MSG,
      bodyMd: "",
      mentions: { users: [], agents: [] },
      createdAt: "2026-12-16T09:00:00Z",
    };
    expect(Message.parse(m).deletedAt).toBeUndefined();
    expect(Message.parse({ ...m, deletedAt: "2026-12-16T09:06:00Z" }).deletedAt).toBe("2026-12-16T09:06:00Z");
  });
});

describe("buildTurnFacts — 고쳐지거나 지워진 글", () => {
  const participants = [{ type: "user" as const, handle: "mia", displayName: "Mia", isSelf: false }];

  it("messageChanges 가 있으면 블록을 싣는다", () => {
    const text = buildTurnFacts({
      conversationTitle: "배포",
      participants,
      messageChanges: [edited()],
      timeZone: "UTC",
    });
    expect(text).toContain("고쳐지거나 지워진 글:");
    expect(text).toContain("[09:05] @mia 글을 고침: 새 본문");
  });

  it("없으면 블록이 없다", () => {
    expect(buildTurnFacts({ conversationTitle: "배포", participants })).not.toContain("고쳐지거나");
  });
});
