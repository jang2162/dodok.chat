import { IconButton } from "@develma/ui";
import { XIcon } from "lucide-react";
import { type ComponentProps, useRef, useState } from "react";
import type { ExtraProps } from "streamdown";
import { returnFocus } from "@/features/attachments/ImageViewer";
import { CopyTableButton, ExpandTableButton, useOverflow } from "@/features/surfaces/tableTools";
import { cn } from "@/lib/utils";
import { ViewerDialog } from "@/ui/viewer-dialog";
import { readTable } from "./readTable";

const NAME = "표";

/**
 * 다 온 글의 표 — 아래에 「표 복사」, 넘치면 「크게 보기」. 둘레의 이름과 클래스, 높이 상한은 Streamdown 의 표와 같다: 폭과 여백의
 * 규칙(styles.css)이 그 이름을 보고, 스트리밍 중에는 Streamdown 의 것이 그대로 그린다(끝줄을 따라 굴러가는 일을 한다). 버튼 줄의 높이는
 * styles.css 의 `--table-tools` 다. 스트리밍 중의 표가 같은 만큼을 비워 두어 답이 끝날 때 글이 밀리지 않는다.
 * Streamdown 의 표 버튼은 쓰지 않는다 — 수식으로 실행될 글을 막지 않고 각주 번호를 수에 붙인다
 */
export function MarkdownTable({ children, className }: ComponentProps<"table"> & ExtraProps) {
  const box = useRef<HTMLDivElement>(null);
  const table = useRef<HTMLTableElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const over = useOverflow(box);
  const [open, setOpen] = useState(false);
  const read = () => readTable(table.current!);
  const draw = (ref?: typeof table) => (
    <table
      {...(ref ? { ref } : {})}
      className={cn("w-full divide-y divide-border", className)}
      data-streamdown="table"
    >
      {children}
    </table>
  );
  const region = (scrolls: boolean) =>
    scrolls ? { role: "region", "aria-label": NAME, tabIndex: 0 } : undefined;
  const focus = "focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none";
  return (
    <div
      className="my-4 flex flex-col gap-1 rounded-lg border border-border bg-sidebar p-2 pb-1"
      data-streamdown="table-wrapper"
    >
      <div
        ref={box}
        {...region(over)}
        className={cn("max-h-[300px] overflow-auto rounded-md border border-border bg-background", focus)}
      >
        {draw(table)}
      </div>
      {/* 글을 끌어 고를 때 버튼의 글자가 섞이지 않게 한다 */}
      <div className="flex h-(--table-tools) items-center justify-end gap-x-1 select-none">
        <CopyTableButton read={read} />
        {(over || open) && (
          <ExpandTableButton ref={trigger} onClick={() => setOpen(true)}>
            크게 보기
          </ExpandTableButton>
        )}
      </div>
      {open && (
        <ViewerDialog
          name={NAME}
          onClose={() => setOpen(false)}
          onClosed={() => returnFocus(trigger.current, undefined)}
          header={
            <div className="flex w-full items-center gap-2">
              <h2 className="mr-auto text-base font-semibold">{NAME}</h2>
              <CopyTableButton read={read} />
              <IconButton
                label="닫기"
                size="sm"
                icon={<XIcon aria-hidden />}
                onClick={() => setOpen(false)}
              />
            </div>
          }
        >
          <div
            {...region(true)}
            className={cn(
              "min-h-0 overflow-auto rounded-ui border bg-ui-card text-[15px] [&_thead]:sticky [&_thead]:top-0 [&_thead]:bg-ui-sunken",
              focus,
            )}
          >
            {draw()}
          </div>
        </ViewerDialog>
      )}
    </div>
  );
}
