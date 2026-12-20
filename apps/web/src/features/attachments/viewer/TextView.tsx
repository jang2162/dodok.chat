import type { ReactElement } from "react";
import { resolveLanguage } from "@/features/messages/codeHighlight";
import { InFile, MarkdownView } from "@/features/messages/MarkdownView";
import { extensionOf } from "./kind";
import type { TextContent } from "./readText";

/** 칠하는 문법이 따로 없는 확장자 → 가장 가까운 문법 */
const SIMILAR: Record<string, string> = { htm: "html", svg: "html", xml: "html", jsx: "tsx", patch: "diff" };

/** 글 안의 어떤 백틱 줄보다 긴 펜스로 감싼다 — 짧으면 글 가운데에서 코드가 끝난다 */
function fenced(text: string, language: string): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

/**
 * 첨부한 글 — 마크다운은 메시지처럼, 칠할 줄 아는 코드는 코드 블록으로, 나머지와 큰 글은 글자 그대로. HTML·SVG 는 코드일 뿐이다.
 * `raw` 는 마크다운의 「원문」
 */
export function TextView({
  content: { text, rich },
  name,
  kind,
  raw,
}: {
  content: TextContent;
  name: string;
  kind: "markdown" | "text";
  raw: boolean;
}): ReactElement {
  if (!text) return <p className="p-4 text-sm text-muted-foreground">빈 파일입니다</p>;
  const extension = extensionOf(name);
  const language = kind === "text" ? resolveLanguage(SIMILAR[extension] ?? extension) : undefined;
  if (rich && kind === "markdown" && !raw)
    return (
      // 메시지 본문의 폭 상한(styles.css)을 함께 쓴다. data-file-view 는 각주 링크가 대상을 찾는 범위다
      <div data-file-view data-slot="message-body" className="p-4">
        <InFile.Provider value>
          <MarkdownView markdown={text} />
        </InFile.Provider>
      </div>
    );
  if (rich && language)
    return (
      <div data-file-view className="px-4 [&_pre]:[overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap">
        <MarkdownView markdown={fenced(text, language)} />
      </div>
    );
  return <pre className="p-4 font-mono text-[13px] [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</pre>;
}
