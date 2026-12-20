export type ViewKind = "pdf" | "markdown" | "text";

const MARKDOWN = new Set(["md", "markdown"]);
const TEXT_MIMES = new Set(["text/plain", "text/csv", "application/json"]);
const TEXT_EXTENSIONS = new Set(
  (
    "txt log csv tsv json jsonl ndjson yaml yml toml ini cfg conf env properties xml html htm svg css scss less " +
    "js mjs cjs jsx ts mts cts tsx vue svelte py rb go rs java kt kts swift c h cc cpp hpp cs php pl lua r " +
    "sh bash zsh fish ps1 bat cmd sql graphql gql proto diff patch tex rst srt vtt"
  ).split(" "),
);
/** 확장자 없이 쓰는 이름 — 서버는 이름의 앞 점을 걷어 저장한다(`.env` → `env`) */
const TEXT_NAMES = new Set(["dockerfile", "makefile", "license", "readme", "gitignore", "env"]);

/** 이름의 확장자(소문자, 점 없이). 앞 점은 확장자가 아니다. 없으면 빈 글 */
export function extensionOf(name: string): string {
  const bare = name.replace(/^\.+/, "");
  const dot = bare.lastIndexOf(".");
  return dot > 0 ? bare.slice(dot + 1).toLowerCase() : "";
}

/**
 * 창에서 열 수 있는 종류. 서버가 내용으로 가려 주는 것은 PDF 뿐이고 `.md`·`.ts` 는 모르는 파일로 오므로 글은 이름으로 정한다 —
 * 정말 글인지는 열 때 내용으로 본다(readText.ts)
 */
export function viewKind(file: { name: string; mime?: string }): ViewKind | undefined {
  const mime = file.mime?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "application/pdf") return "pdf";
  const extension = extensionOf(file.name);
  if (MARKDOWN.has(extension)) return "markdown";
  if (TEXT_EXTENSIONS.has(extension) || TEXT_MIMES.has(mime)) return "text";
  return TEXT_NAMES.has(file.name.replace(/^\.+/, "").toLowerCase()) ? "text" : undefined;
}
