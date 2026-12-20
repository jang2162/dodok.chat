import { expect, test } from "vitest";
import { viewKind } from "./kind";

const EXTENSIONS =
  "txt log csv tsv json jsonl ndjson yaml yml toml ini cfg conf env properties xml html htm svg css scss less js mjs cjs jsx ts mts cts tsx vue svelte py rb go rs java kt kts swift c h cc cpp hpp cs php pl lua r sh bash zsh fish ps1 bat cmd sql graphql gql proto diff patch tex rst srt vtt".split(
    " ",
  );
const OCTET = "application/octet-stream";

test("글로 읽는 확장자 — 서버가 종류를 몰라도, 대문자여도", () => {
  for (const ext of EXTENSIONS) {
    expect([ext, viewKind({ name: `a.${ext}`, mime: OCTET })]).toEqual([ext, "text"]);
    expect([ext, viewKind({ name: `A.B.${ext.toUpperCase()}` })]).toEqual([ext, "text"]);
  }
});

test("확장자 없는 이름 — 서버는 앞 점을 걷고, 보내기 전 파일에는 점이 있다", () => {
  for (const name of [
    "Dockerfile",
    "Makefile",
    "LICENSE",
    "README",
    "gitignore",
    "env",
    ".gitignore",
    ".env",
  ])
    expect([name, viewKind({ name, mime: OCTET })]).toEqual([name, "text"]);
});

test.each([
  ["a.md", OCTET, "markdown"],
  ["a.markdown", undefined, "markdown"],
  ["REPORT.MD", "text/plain", "markdown"],
  ["a.bin", "application/pdf", "pdf"],
  ["a.md", "application/pdf", "pdf"],
  ["data", "text/plain", "text"],
  ["data", "text/plain; charset=utf-8", "text"],
  ["data", "text/csv", "text"],
  ["data", "application/json", "text"],
  ["clip.ts", "video/mp2t", "text"],
] as const)("%s (%s) → %s", (name, mime, kind) => {
  expect(viewKind({ name, mime })).toBe(kind);
});

test.each([
  ["a.pdf", OCTET],
  ["a.zip", OCTET],
  ["a.docx", OCTET],
  ["a.png", "image/png"],
  ["data", OCTET],
  ["txt", OCTET],
  ["a.", OCTET],
  ["a.constructor", OCTET],
] as const)("%s (%s) 는 열 수 없다", (name, mime) => {
  expect(viewKind({ name, mime })).toBeUndefined();
});
