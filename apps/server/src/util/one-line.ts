/** 이름과 메모 — 줄을 바꾸거나 글자의 방향을 뒤집는 문자를 걷는다. 길이는 코드 포인트로 센다 */
export function oneLine(text: string, max: number): string {
  const flat = text
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}
