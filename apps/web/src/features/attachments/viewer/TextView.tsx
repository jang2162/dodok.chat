import { type ReactElement, useCallback, useLayoutEffect, useRef } from "react";
import { resolveLanguage } from "@/features/messages/codeHighlight";
import { InFile, MarkdownView, OnPlain } from "@/features/messages/MarkdownView";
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

/** 꾸미지 않고 글자 그대로 둔 까닭 — 화면을 멈출 글, 꾸미면 아무것도 안 보이는 글 */
export type PlainReason = "slow" | "blank";

/**
 * 첨부한 글 — 마크다운은 메시지처럼, 칠할 줄 아는 코드는 코드 블록으로, 나머지와 큰 글은 글자 그대로. HTML·SVG 는 코드일 뿐이다.
 * `raw` 면 글자 그대로 — 마크다운의 「원문」, 그리고 `onPlain` 을 받은 창이 다시 그릴 때
 */
export function TextView({
  content: { text, rich },
  name,
  kind,
  raw,
  onPlain,
}: {
  content: TextContent;
  name: string;
  kind: "markdown" | "text";
  raw: boolean;
  /** 꾸미지 않는 편이 나은 글이다 */
  onPlain?: (why: PlainReason) => void;
}): ReactElement {
  const rendered = useRef<HTMLDivElement>(null);
  const latest = useRef(onPlain);
  latest.current = onPlain;
  const tooHeavy = useCallback(() => latest.current?.("slow"), []);
  useLayoutEffect(() => {
    const root = rendered.current;
    // 공백이나 링크 정의만 있는 글. 글자가 없어도 선과 목록의 점, 표·코드의 틀은 보인다
    if (root && !root.textContent.trim() && !root.querySelector("hr, li, th, pre")) latest.current?.("blank");
  }, [text, raw]);
  if (!text) return <p className="p-4 text-sm text-muted-foreground">빈 파일입니다</p>;
  const extension = extensionOf(name);
  const language = kind === "text" ? resolveLanguage(SIMILAR[extension] ?? extension) : undefined;
  if (rich && kind === "markdown" && !raw)
    return (
      // 메시지 본문의 폭 상한(styles.css)을 함께 쓴다. data-file-view 는 각주 링크가 대상을 찾는 범위다
      <div ref={rendered} data-file-view data-slot="message-body" className="p-4">
        <InFile.Provider value>
          <OnPlain.Provider value={tooHeavy}>
            <MarkdownView markdown={text} />
          </OnPlain.Provider>
        </InFile.Provider>
      </div>
    );
  if (rich && language && !raw)
    return (
      <div data-file-view className="p-4 [&_pre]:[overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap">
        <OnPlain.Provider value={tooHeavy}>
          <MarkdownView markdown={fenced(text, language)} />
        </OnPlain.Provider>
      </div>
    );
  return <pre className="p-4 font-mono text-[13px] [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</pre>;
}
