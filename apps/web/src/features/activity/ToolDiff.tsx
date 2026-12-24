import { DiffView } from "@develma/ui";
import { useMemo } from "react";
import { cn } from "@/lib/utils";
import { lineDiff } from "./lineDiff";
import type { ToolView } from "./toolView";

// relative — 숨은 글(sr-only)이 absolute 라, 없으면 이 상자의 스크롤을 벗어나 바깥 목록의 높이를 늘린다
const BOX = "relative max-h-60 overflow-auto rounded-ui-sm bg-ui-sunken py-2 font-mono text-xs";
const NOTE = "text-[11px] text-ui-muted";

const KIND = { same: "unchanged", del: "removed", add: "added" } as const;

/** 수정·쓰기 도구의 펼친 자리 — 전체 경로와 바뀐 내용. 인자에 파일 안의 위치가 없어 줄 번호는 보이지 않는다 */
export function ToolDiff({ view }: { view: Extract<ToolView, { kind: "edit" | "write" }> }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="font-mono text-xs break-all text-ui-muted">{view.path}</span>
      {view.kind === "write" ? (
        <>
          <span className={NOTE}>이전 내용은 알 수 없음</span>
          <pre data-slot="tool-content" className={cn(BOX, "px-2")}>
            {view.content}
          </pre>
        </>
      ) : (
        view.edits.map((edit, index) => <EditDiff key={index} {...edit} />)
      )}
    </div>
  );
}

function EditDiff({ before, after, all }: { before: string; after: string; all: boolean }) {
  const rows = useMemo(
    () => lineDiff(before, after).map((line) => ({ kind: KIND[line.type], text: line.text })),
    [before, after],
  );
  return (
    <>
      {all && <span className={NOTE}>같은 곳 모두 바꿈</span>}
      {before === after && (
        <span className={NOTE}>보이는 차이가 없습니다. 가려진 경로만 바뀌었을 수 있습니다</span>
      )}
      <div data-slot="tool-diff" className="max-h-60 overflow-auto">
        <DiffView rows={rows} wrap={false} addedLabel="더함" removedLabel="지움" />
      </div>
    </>
  );
}
