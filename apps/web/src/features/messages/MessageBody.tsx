import { memo, useMemo } from "react";
import { MarkdownView } from "./MarkdownView";
import { mentionsToMarkdown } from "./mentionMarkdown";
import { useAuthors } from "./useAuthors";

/**
 * 메시지 본문(스펙 5.2) — 멘션 토큰은 해시 링크로 바꿔 넣고, 그 링크를 MarkdownView 가 MentionChip 으로 그린다.
 * 나머지 그리기는 MarkdownView 의 것이다
 */
export const MessageBody = memo(function MessageBody({
  bodyMd,
  streaming,
  caret,
}: {
  bodyMd: string;
  streaming?: boolean;
  caret?: boolean;
}) {
  const { mention } = useAuthors();
  const markdown = useMemo(() => mentionsToMarkdown(bodyMd, mention), [bodyMd, mention]);
  return (
    // Streamdown 은 모르는 속성을 버려 바깥 요소가 이름을 단다 — 폭 상한(styles.css)이 이 이름을 본다
    <div data-slot="message-body">
      <MarkdownView markdown={markdown} streaming={streaming} caret={caret} />
    </div>
  );
});
