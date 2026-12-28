import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useEffect } from "react";
import { useChannelSubscription } from "@/realtime/WireProvider";
import { DocumentView } from "./DocumentView";
import { useDocument } from "./queries";

/** 대화 화면이 아니어도 그 채널의 소식을 받는다 — 새 버전과 삭제가 여기에도 보이게 */
function Follow({ channelId }: { channelId: string }) {
  useChannelSubscription(channelId);
  return null;
}

/** 문서 전체 화면(`/d/<id>`) — 로그인한 사람이 휴대폰, 다른 브라우저, 데스크톱 앱에서 바로 여는 주소 */
export function DocumentPage() {
  const { documentId } = useParams({ strict: false }) as { documentId: string };
  const { v } = useSearch({ strict: false }) as { v?: number };
  const navigate = useNavigate();
  const { data: doc } = useDocument(documentId);
  const title = doc?.title;
  useEffect(() => {
    if (!title) return;
    const before = document.title;
    document.title = title;
    return () => void (document.title = before);
  }, [title]);
  return (
    <main data-testid="page-document" className="flex h-dvh flex-col bg-ui-bg text-ui-fg">
      {doc && <Follow channelId={doc.channelId} />}
      <DocumentView
        key={documentId}
        full
        id={documentId}
        version={v}
        onVersion={(next) =>
          void navigate({
            to: "/d/$documentId",
            params: { documentId },
            search: next ? { v: next } : {},
            replace: true,
          })
        }
      />
    </main>
  );
}
