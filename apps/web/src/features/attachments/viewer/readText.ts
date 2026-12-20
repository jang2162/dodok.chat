/** 글은 앞에서 이만큼만 받는다 */
export const TEXT_MAX_BYTES = 1_048_576;
/** 색칠·꾸미기는 이만큼까지 — 넘으면 그리는 동안 화면이 멈춘다 */
export const RICH_MAX_BYTES = 102_400;
/** 글인지 볼 때 NUL 을 찾는 앞부분 */
const SNIFF_BYTES = 8192;

export type TextContent = {
  text: string;
  truncated: boolean;
  /** RICH_MAX_BYTES 이하 */
  rich: boolean;
};

/** 글자로 읽을 수 없는 내용 */
export class NotText extends Error {}

const BOMS: ReadonlyArray<{ encoding: string; mark: readonly number[] }> = [
  { encoding: "utf-8", mark: [0xef, 0xbb, 0xbf] },
  { encoding: "utf-16le", mark: [0xff, 0xfe] },
  { encoding: "utf-16be", mark: [0xfe, 0xff] },
];

/** BOM → UTF-8 → EUC-KR 순으로 맞는 글자표를 쓴다. 다 아니면 UTF-8 로 읽고 못 읽는 글자는 � 로 둔다. 글자가 아니면 NotText */
export function decodeText(bytes: Uint8Array, truncated: boolean): TextContent {
  // stream 이면 끝에서 잘린 글자를 오류로 치지 않고 버린다 — 그 한 글자 때문에 다른 글자표로 넘어가지 않는다
  const decode = (encoding: string, fatal: boolean) =>
    new TextDecoder(encoding, { fatal }).decode(bytes, { stream: truncated });
  const content = (text: string): TextContent => ({ text, truncated, rich: bytes.length <= RICH_MAX_BYTES });

  const marked = BOMS.find(({ mark }) => mark.every((byte, i) => bytes[i] === byte));
  if (marked) return content(decode(marked.encoding, false));
  if (bytes.subarray(0, SNIFF_BYTES).includes(0)) throw new NotText();
  for (const encoding of ["utf-8", "euc-kr"]) {
    try {
      return content(decode(encoding, true));
    } catch {
      // 이 글자표가 아니다
    }
  }
  return content(decode("utf-8", false));
}
