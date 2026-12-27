import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useEffect } from "react";
import { DocumentView } from "./DocumentView";
import { useDocument } from "./queries";

/** 문서 전체 화면(`/d/<id>`) — 로그인한 사람이 휴대폰, 다른 브라우저, 데스크톱 앱에서 바로 여는 주소 */
export function DocumentPage() {
  const { documentId } = useParams({ strict: false }) as { documentId: string };
  const { v } = useSearch({ strict: false }) as { v?: number };
  const navigate = useNavigate();
  const title = useDocument(documentId).data?.title;
  useEffect(() => {
    if (!title) return;
    const before = document.title;
    document.title = title;
    return () => void (document.title = before);
  }, [title]);
  return (
    <main data-testid="page-document" className="flex h-dvh flex-col bg-ui-bg text-ui-fg">
      <DocumentView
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
