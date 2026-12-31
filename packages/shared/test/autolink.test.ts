import { expect, it } from "vitest";
import { trimJosa } from "../src";

it.each([
  ["https://ci.example.com/820이야", "https://ci.example.com/820"],
  ["https://ci.example.com/820에서는", "https://ci.example.com/820"],
  ["https://example.com을", "https://example.com"],
  ["www.example.com으로", "www.example.com"],
  ["https://example.com/a?b=1입니다", "https://example.com/a?b=1"],
  ["https://example.com/a_b-c%20d까지", "https://example.com/a_b-c%20d"],
])("%s 의 끝에 붙은 조사와 어미를 뺀다", (url, kept) => expect(trimJosa(url)).toBe(kept));

it.each([
  "https://ko.wikipedia.org/wiki/서울",
  "https://example.com/2024년-정리",
  "https://example.com/가",
  "https://example.com/를",
  "https://example.com/?q=이",
  // 앞에 한글이 있으면 한글로 된 주소다
  "https://map.example.com/세종1로",
  "https://example.com/검색/v2가",
  "https://ko.wikipedia.org/wiki/C언어",
  "https://example.com/a",
])("%s 는 그대로 둔다", (url) => expect(trimJosa(url)).toBe(url));
