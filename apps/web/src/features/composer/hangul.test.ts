import { expect, it } from "vitest";
import { recompose } from "./hangul";

it.each([
  ["ㅇㅏㄴ녕하세요", "안녕하세요"],
  ["ㅇㅏ니", "아니"],
  ["안ㄴㅕㅇ", "안녕"],
  ["ㄱㅗㅏ일", "과일"],
  ["ㅇㅏㄴㅈ아", "앉아"],
  ["ㄱㅏㅂㅅ이", "값이"],
  ["ㄲㅗㅊ", "꽃"],
  ["ㅇㅣㅆ다", "있다"],
  ["ㅎㅏㄸㅏ", "하따"],
])("풀린 「%s」 는 「%s」", (broken, whole) => expect(recompose(broken)).toBe(whole));

it("이미 온전한 글과 홀로 쓴 낱자는 그대로다", () => {
  for (const text of [
    "안녕하세요",
    "닭을 삶았다".replaceAll(" ", ""),
    "의외로웠던괜찮음",
    "ㅋㅋㅋ",
    "ㅠㅠ",
    "ㅇㅋ",
    "ㄱㅅ",
  ])
    expect(recompose(text)).toBe(text);
});
