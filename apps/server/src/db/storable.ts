/** PostgreSQL 은 NUL 과 짝 없는 서로게이트를 담지 못한다(오류). 에이전트의 도구 출력에 섞일 수 있어 U+FFFD 로 바꾼다 */
export const storable = (text: string): string => text.toWellFormed().replaceAll("\0", "\uFFFD");

export function storableJson(value: unknown): unknown {
  if (typeof value === "string") return storable(value);
  if (Array.isArray(value)) return value.map(storableJson);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [storable(k), storableJson(v)]));
}

/** `JSON.stringify` 가 담지 못할 글자를 적는 꼴 — 드물어서 있을 때만 통째로 다시 쓴다 */
const UNSTORABLE = /\\u(0000|d[89a-f][0-9a-f]{2})/;

/** jsonb 열에 넣을 글자 */
export function jsonText(value: unknown): string {
  const text = JSON.stringify(value);
  // 본문에 글자 그대로 `\u0000` 이라 적힌 것도 걸리지만, 다시 써도 같은 글자다
  return UNSTORABLE.test(text) ? JSON.stringify(storableJson(value)) : text;
}
