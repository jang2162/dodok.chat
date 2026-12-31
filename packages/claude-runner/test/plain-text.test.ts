import { tokenize } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { joinerFree, plainMessage, plainText, withoutJoiner } from "../src/drivers/claude/plain-text";
import { createPathMasker } from "../src/mask";

const J = "\u2060";
describe("plainText", () => {
  it.each([
    ["@coder 봐 줘", `${J}@coder 봐 줘`],
    ["(@a) 가@b\n@c", `(${J}@a) 가${J}@b\n${J}@c`],
    ["\u3002@a \u00a0@b", `\u3002${J}@a \u00a0${J}@b`],
    ["mia@example.com react@19.1 @types/node", `mia@example.com react@19.1 ${J}@types/node`],
    ["@@a", `${J}@${J}@a`],
  ])("%j", (text, plain) => {
    expect(plainText(text)).toBe(plain);
    expect(plainText(plain)).toBe(plain);
    expect(plain.replaceAll(J, "")).toBe(text);
  });

  it("글 블록만 바꾸고 이미지는 그대로 둔다", () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "@" } } as const;
    const message = (content: unknown) =>
      ({ type: "user", message: { role: "user", content }, parent_tool_use_id: null }) as never;
    expect(plainMessage(message([image, { type: "text", text: "@a" }]))).toEqual(
      message([image, { type: "text", text: `${J}@a` }]),
    );
    expect(plainMessage(message("@a"))).toEqual(message(`${J}@a`));
  });

  it("이음표가 앞에 있어도 멘션은 풀린다", () => {
    const id = "0192f000-0000-7000-8000-00000000a001";
    const coder = { type: "agent" as const, id, handle: "coder", displayName: "c", isSelf: false };
    expect(tokenize(plainText("@coder 봐 줘"), [coder]).mentions.agents).toEqual([id]);
  });

  it("모델이 옮겨 적은 이음표는 도구 입력과 답에서 뗀다", () => {
    expect(withoutJoiner({ a: [`${J}@x`], b: 1 })).toEqual({ a: ["@x"], b: 1 });
    expect(withoutJoiner({ a: "@x" })).toBeUndefined();
    expect(withoutJoiner(undefined)).toBeUndefined();
    const mask = joinerFree(createPathMasker(["/w"]));
    expect(mask(`${J}@x /w/a`)).toBe("@x a");
    expect(mask.json(`{"p":"${J}@x"}`)).toBe('{"p":"@x"}');
  });
});
