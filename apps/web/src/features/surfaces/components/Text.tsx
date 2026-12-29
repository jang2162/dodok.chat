import { resolveText, type SurfaceComponentOf } from "@dodok/shared";
import { MarkdownView } from "@/features/messages/MarkdownView";
import { cn } from "@/lib/utils";
import type { ViewProps } from "../registry";

/** 카드의 글 — 본문 렌더러로 그리되 멘션과 앱 안의 링크는 켜지 않는다(`MarkdownView` 의 `card`) */
export function SurfaceText({ c, data }: ViewProps<SurfaceComponentOf<"Text">>) {
  const text = resolveText(c.text, data);
  if (text === "") return null;
  return (
    <div className={cn("min-w-0", c.variant === "caption" ? "text-xs text-ui-muted" : "text-sm")}>
      <MarkdownView markdown={text} card />
    </div>
  );
}
