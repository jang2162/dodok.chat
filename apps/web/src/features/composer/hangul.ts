/** 두벌식 글쇠 순서로 풀고 다시 모은다(호환 자모 — 입력기가 낱자로 넣는 그 글자들). 낱자가 풀린 말을 고칠 때만 쓴다(brokenHangul.ts) */
const INITIALS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const VOWELS = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ";
const FINALS = ["", ..."ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ"];
/** 글쇠 둘로 치는 자모 */
const PAIRS: Record<string, string> = {
  ㅘ: "ㅗㅏ",
  ㅙ: "ㅗㅐ",
  ㅚ: "ㅗㅣ",
  ㅝ: "ㅜㅓ",
  ㅞ: "ㅜㅔ",
  ㅟ: "ㅜㅣ",
  ㅢ: "ㅡㅣ",
  ㄳ: "ㄱㅅ",
  ㄵ: "ㄴㅈ",
  ㄶ: "ㄴㅎ",
  ㄺ: "ㄹㄱ",
  ㄻ: "ㄹㅁ",
  ㄼ: "ㄹㅂ",
  ㄽ: "ㄹㅅ",
  ㄾ: "ㄹㅌ",
  ㄿ: "ㄹㅍ",
  ㅀ: "ㄹㅎ",
  ㅄ: "ㅂㅅ",
};
const JOINED = Object.fromEntries(Object.entries(PAIRS).map(([one, two]) => [two, one]));

export const isLoneConsonant = (ch: string) => /^[ㄱ-ㅎ]$/.test(ch);
export const isLoneVowel = (ch: string) => /^[ㅏ-ㅣ]$/.test(ch);

/** 글쇠 하나하나로 푼 호환 자모. 한글이 아닌 글자는 그대로 */
export function keysOf(text: string): string[] {
  const out: string[] = [];
  for (const ch of text) {
    const at = ch.charCodeAt(0) - 0xac00;
    const jamo =
      at >= 0 && at < 11172
        ? [INITIALS[Math.floor(at / 588)]!, VOWELS[Math.floor((at % 588) / 28)]!, FINALS[at % 28]!]
        : [ch];
    for (const j of jamo) out.push(...(PAIRS[j] ?? j));
  }
  return out;
}

/** 이 글을 두벌식으로 이어서 쳤다면 나왔을 글 — 「ㅇㅏㄴ녕」 → 「안녕」. 한글과 낱자만 받는다 */
export function recompose(text: string): string {
  let out = "";
  let initial = "";
  let vowel = "";
  let final = "";
  const flush = () => {
    out +=
      initial !== "" && vowel !== ""
        ? String.fromCharCode(
            0xac00 + INITIALS.indexOf(initial) * 588 + VOWELS.indexOf(vowel) * 28 + FINALS.indexOf(final),
          )
        : initial + vowel;
    initial = vowel = final = "";
  };
  for (const key of keysOf(text)) {
    if (isLoneVowel(key)) {
      const joined = final === "" ? JOINED[vowel + key] : undefined;
      if (vowel !== "" && joined !== undefined) vowel = joined;
      else if (final !== "") {
        // 받침이 다음 음절의 첫소리로 간다(겹받침이면 뒤엣것만)
        const parts = PAIRS[final] ?? final;
        const moved = parts.at(-1)!;
        final = parts.slice(0, -1);
        flush();
        initial = moved;
        vowel = key;
      } else {
        if (vowel !== "") flush();
        vowel = key;
      }
    } else if (initial !== "" && vowel !== "" && (final === "" ? FINALS.includes(key) : JOINED[final + key]))
      final = final === "" ? key : JOINED[final + key]!;
    else {
      flush();
      initial = key;
    }
  }
  flush();
  return out;
}
