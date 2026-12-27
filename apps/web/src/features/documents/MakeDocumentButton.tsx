import { type Attachment, displayAttachmentName, documentFormatOf } from "@dodok/shared";
import { Button } from "@develma/ui";
import { useRouter } from "@tanstack/react-router";
import { toast } from "@/ui/toast";
import { useMakeDocument } from "./queries";

/** 첨부한 HTML·마크다운을 문서로 — 첨부는 그대로 남고 「보기」는 지금처럼 코드로 연다 */
export function MakeDocumentButton({ attachment }: { attachment: Attachment }) {
  return documentFormatOf(attachment.name) ? <MakeButton attachment={attachment} /> : null;
}

function MakeButton({ attachment }: { attachment: Attachment }) {
  const router = useRouter();
  const make = useMakeDocument();
  return (
    <Button
      size="sm"
      color="neutral"
      disabled={make.isPending}
      aria-label={`${displayAttachmentName(attachment.name)} 문서로 만들기`}
      onClick={() =>
        make.mutate(attachment.id, {
          onSuccess: ({ documentId }) => {
            // 만든 뒤에 있는 자리에서 연다 — 기다리는 동안 다른 화면으로 갔을 수 있다
            const at = (router.state.matches.at(-1)?.params ?? {}) as {
              channelId?: string;
              conversationId?: string;
            };
            if (at.channelId && at.conversationId)
              void router.navigate({
                to: "/c/$channelId/s/$conversationId/d/$documentId",
                params: { channelId: at.channelId, conversationId: at.conversationId, documentId },
              });
          },
          onError: (e) => toast.error("문서를 만들지 못했습니다", { description: e.message }),
        })
      }
    >
      문서로 만들기
    </Button>
  );
}
