import { describe, expect, test } from "vitest";
import { decodeText, NotText, RICH_MAX_BYTES } from "./readText";

const utf8 = (text: string) => new TextEncoder().encode(text);
const bytes = (...values: number[]) => new Uint8Array(values);
const utf16 = (text: string, order: "le" | "be") => {
  const out = new Uint8Array(text.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), order === "le");
  return out;
};
const concat = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));
/** 「한글 로그」 — iconv -t EUC-KR */
const EUC_KR = bytes(0xc7, 0xd1, 0xb1, 0xdb, 0x20, 0xb7, 0xce, 0xb1, 0xd7);

describe("글자표", () => {
  test.each([
    ["UTF-8", utf8("한글 로그\r\n2"), "한글 로그\r\n2"],
    ["UTF-8 BOM", concat(bytes(0xef, 0xbb, 0xbf), utf8("한글")), "한글"],
    ["UTF-16 LE BOM", concat(bytes(0xff, 0xfe), utf16("a 한글", "le")), "a 한글"],
    ["UTF-16 BE BOM", concat(bytes(0xfe, 0xff), utf16("a 한글", "be")), "a 한글"],
    ["EUC-KR", EUC_KR, "한글 로그"],
    ["빈 것", bytes(), ""],
  ])("%s", (_, input, text) => {
    expect(decodeText(input, false).text).toBe(text);
  });

  test("어느 글자표도 아니면 UTF-8 로 읽고 못 읽는 글자는 �", () => {
    expect(decodeText(concat(utf8("앞 "), bytes(0xff, 0xff), utf8(" 뒤")), false).text).toBe("앞 �� 뒤");
  });
});

describe("앞부분만 받은 것", () => {
  const whole = utf8("가나다");
  test.each([7, 8])("한글 가운데(%d바이트)에서 잘려도 앞 글이 온전하다", (end) => {
    expect(decodeText(whole.slice(0, end), true)).toMatchObject({ text: "가나", truncated: true });
  });
  test("EUC-KR 글자 가운데에서 잘린 것도 같다", () => {
    expect(decodeText(EUC_KR.slice(0, 8), true).text).toBe("한글 로");
  });
  test("UTF-16 글자 가운데에서 잘린 것도 같다", () => {
    expect(decodeText(concat(bytes(0xff, 0xfe), utf16("가나", "le")).slice(0, 5), true).text).toBe("가");
  });
  test("끝까지 받았는데 마지막 글자가 깨졌으면 숨기지 않는다", () => {
    expect(decodeText(whole.slice(0, 8), false).text).toContain("�");
  });
});

test("NUL 이 든 것은 글이 아니다 — BOM 이 있는 UTF-16 은 예외", () => {
  const zip = bytes(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00);
  expect(() => decodeText(zip, false)).toThrow(NotText);
  expect(() => decodeText(concat(utf8("a".repeat(8191)), bytes(0)), false)).toThrow(NotText);
  // 앞 8KB 만 본다
  expect(decodeText(concat(utf8("a".repeat(8192)), bytes(0)), false).text).toHaveLength(8193);
});

test("색칠·꾸미기는 102,400 바이트까지", () => {
  expect(decodeText(new Uint8Array(RICH_MAX_BYTES).fill(97), false).rich).toBe(true);
  expect(decodeText(new Uint8Array(RICH_MAX_BYTES + 1).fill(97), false).rich).toBe(false);
  expect(RICH_MAX_BYTES).toBe(102_400);
});
