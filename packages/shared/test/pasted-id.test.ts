import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AGENT_BOARD_TOOLS,
  CONTROL_TOOLS,
  controlToolJsonSchema,
  EXTERNAL_CONTROL_TOOLS,
  pastedId,
  prefixedId,
  RUNNER_CONTROL_TOOLS,
} from "../src";

const ID = "01a2cafe-6d2d-77ff-837a-54ece744f13b";

describe("앱에서 복사한 ID", () => {
  it("맞는 접두어는 떼고, 맨 ID 도 받는다", () => {
    for (const kind of ["session", "channel"] as const)
      for (const given of [ID, prefixedId(kind, ID), ` ${kind.toUpperCase()}:${ID} `])
        expect(pastedId(kind).parse(given)).toBe(ID);
  });

  it("어긋난 접두어는 무엇이 필요한지 적어 거절한다", () => {
    expect(pastedId("channel").safeParse(`session:${ID}`).error?.issues[0]?.message).toBe(
      "세션 ID를 받았습니다. 채널 ID(channel:<ID>)가 필요합니다",
    );
    expect(pastedId("session").safeParse(`channel:${ID}`).error?.issues[0]?.message).toBe(
      "채널 ID를 받았습니다. 세션 ID(session:<ID>)가 필요합니다",
    );
  });

  it("ID 가 아닌 것은 받지 않는다", () => {
    for (const bad of ["", "session:", "general", `session:session:${ID}`, `thread:${ID}`, 3, null])
      expect(pastedId("session").safeParse(bad).success).toBe(false);
  });
});

describe("도구가 받는 ID", () => {
  const KIND: Record<string, "session" | "channel"> = {
    channelId: "channel",
    conversationId: "session",
    parentId: "session",
  };
  const fields = [
    ...CONTROL_TOOLS,
    ...EXTERNAL_CONTROL_TOOLS,
    ...RUNNER_CONTROL_TOOLS,
    ...AGENT_BOARD_TOOLS,
  ].flatMap((tool) =>
    Object.entries(tool.input.shape as z.ZodRawShape)
      .filter(([key]) => key in KIND)
      .map(([key, field]) => ({ tool, key, field: field as z.ZodType })),
  );

  it.each(fields.map((f) => [`${f.tool.name}.${f.key}`, f] as const))("%s", (_, { key, field, tool }) => {
    const kind = KIND[key]!;
    const other = kind === "session" ? "channel" : "session";
    expect(field.parse(prefixedId(kind, ID))).toBe(ID);
    expect(field.parse(ID)).toBe(ID);
    expect(field.safeParse(prefixedId(other, ID)).success).toBe(false);
    // 부르는 쪽이 스키마로 먼저 거르면 접두어가 서버에 닿지 못한다
    const schema = controlToolJsonSchema(tool) as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(schema.properties[key]).toEqual({ type: "string" });
    expect(schema.required?.includes(key) ?? false).toBe(!field.safeParse(undefined).success);
  });

  it("빠진 도구가 없다", () => {
    expect(fields.map((f) => f.tool.name)).toEqual(
      expect.arrayContaining([
        "get_channel",
        "search_messages",
        "list_conversations",
        "read_messages",
        "publish_document",
        "create_board_items",
      ]),
    );
  });
});
