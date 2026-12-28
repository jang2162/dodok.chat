/**
 * 사람이 읽고 에이전트에게 넘기는 글 — 화면에 보이지 않는 글자(폭 없는 문자, 방향 전환, 유니코드 태그 등)를 걷는다. 확인한 사람이 본 것과
 * 에이전트가 받는 것이 같아야 한다. 이모지를 잇는 U+200D·FE0F 는 남긴다
 */
export const visibleText = (text: string): string =>
  text
    .normalize("NFC")
    .replace(/(?!\u200d|\ufe0f)\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/(?![\t\n\r])\p{Cc}/gu, "");

/** 이름과 메모 — 줄을 바꾸거나 글자의 방향을 뒤집는 문자를 걷는다. 길이는 코드 포인트로 센다 */
export function oneLine(text: string, max: number): string {
  const flat = visibleText(text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " "))
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}
