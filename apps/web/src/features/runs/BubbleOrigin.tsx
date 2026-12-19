import type { Message } from "@dodok/shared";
import { previewOf } from "@/features/messages/bundles";
import { useAuthors } from "@/features/messages/useAuthors";
import { DELETED_MESSAGE_TEXT } from "@/features/messages/useMessageMutations";

/**
 * 버블 머리 아래 「↳ @보낸사람: 글 앞부분」 — 버블이 어느 글에 답하는 중인지 떨어져 있어도 알게 한다(대화 화면 다듬기 스펙 4.1).
 * 언제 둘지는 목록(`MessageList`)이 정한다. 누르면 그 글로 간다
 */
export function BubbleOrigin({ message, onJump }: { message: Message; onJump(id: string): void }) {
  const { author, mention } = useAuthors();
  const from = author(message);
  const excerpt = message.deletedAt ? DELETED_MESSAGE_TEXT : previewOf(message.bodyMd, mention);
  const text = `↳ ${from.handle ? `@${from.handle}` : from.name}${excerpt ? `: ${excerpt}` : ""}`;
  return (
    <button
      type="button"
      aria-label="부른 글로 가기"
      title={text}
      onClick={() => onJump(message.id)}
      className="block max-w-full truncate rounded-xs text-left text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {text}
    </button>
  );
}
