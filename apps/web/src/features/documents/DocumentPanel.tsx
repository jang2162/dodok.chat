import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { DocumentView } from "./DocumentView";

export function DocumentPanel() {
  const { channelId, conversationId, documentId } = useParams({ strict: false }) as {
    channelId: string;
    conversationId: string;
    documentId: string;
  };
  const { v } = useSearch({ strict: false }) as { v?: number };
  const navigate = useNavigate();
  return (
    <DocumentView
      key={documentId}
      id={documentId}
      version={v}
      onVersion={(next) =>
        void navigate({
          to: "/c/$channelId/s/$conversationId/d/$documentId",
          params: { channelId, conversationId, documentId },
          search: next ? { v: next } : {},
          replace: true,
        })
      }
    />
  );
}
