import { Button, IconButton } from "@develma/ui";
import { decimals, type SurfaceComponentOf, type TableCell, type TableView, tableView } from "@dodok/shared";
import { ArrowDownIcon, ArrowUpIcon, CopyIcon, Maximize2Icon, XIcon } from "lucide-react";
import { type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { returnFocus } from "@/features/attachments/ImageViewer";
import { SelectedField } from "@/features/messages/copyText";
import { cn } from "@/lib/utils";
import { toast } from "@/ui/toast";
import { ViewerDialog } from "@/ui/viewer-dialog";
import type { ViewProps } from "../registry";
import { STATE_ICON } from "../states";
import { cellText, tableClipboard } from "../tableCopy";

/** 카드에 보이는 행 — 나머지는 「전체 보기」 가 연다 */
const SHOWN = 10;
/** 이보다 긴 글이 있는 열은 줄을 바꾼다. 고정한 첫 열은 폭을 묶어 두므로 더 일찍 바꾼다 */
const LONG = 24;
const LONG_FIRST = 12;
const MAX_DECIMALS = 4;

type Column = { name: string; numeric: boolean; long: boolean; format: (n: number) => string };

/** 숫자 열은 소수 자릿수를 그 열에서 가장 긴 것에 맞춘다 — 자리가 맞아야 크기가 한눈에 비교된다 */
function columnsOf({ columns, rows, numeric }: TableView): Column[] {
  return columns.map((name, i) => {
    const cells = rows.map((r) => r[i]!);
    const digits = Math.min(
      MAX_DECIMALS,
      Math.max(0, ...cells.map((c) => (c.kind === "number" ? decimals(c.value) : 0))),
    );
    const { format } = new Intl.NumberFormat("ko-KR", {
      minimumFractionDigits: numeric[i] ? digits : 0,
      maximumFractionDigits: numeric[i] ? digits : MAX_DECIMALS,
    });
    const long = cells.some((c) => c.kind === "text" && c.text.length > (i === 0 ? LONG_FIRST : LONG));
    return { name, numeric: numeric[i]!, long, format };
  });
}

function Cell({ cell, column }: { cell: TableCell; column: Column }): ReactNode {
  if (cell.kind === "blank") return <span className="text-ui-muted">-</span>;
  if (cell.kind === "number") return <span className="tabular-nums">{column.format(cell.value)}</span>;
  if (cell.kind === "state") {
    const { Icon, className } = STATE_ICON[cell.state];
    return (
      <span
        className={cn("inline-flex items-center gap-1.5", cell.state === "failed" && "text-ui-danger-text")}
      >
        <Icon aria-hidden className={cn("size-4 shrink-0", className)} />
        {cellText(cell)}
      </span>
    );
  }
  if (cell.url === undefined) return cell.text;
  return (
    <a
      href={cell.url}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded-xs text-ui-accent-text underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
    >
      {cell.text}
    </a>
  );
}

type Sort = { column: number; down: boolean };
/** 빈칸은 어느 방향이든 끝에 둔다 */
function sorted(rows: TableView["rows"], { column, down }: Sort): TableView["rows"] {
  const order = (a: TableCell, b: TableCell) =>
    a.kind === "number" && b.kind === "number"
      ? a.value - b.value
      : cellText(a).localeCompare(cellText(b), "ko", { numeric: true });
  return [...rows].sort((x, y) => {
    const [a, b] = [x[column]!, y[column]!];
    if (a.kind === "blank" || b.kind === "blank")
      return Number(a.kind === "blank") - Number(b.kind === "blank");
    return down ? order(b, a) : order(a, b);
  });
}

/** 옆으로 밀 것이 있는가. 있을 때만 키보드로 멈춘다 — Safari 는 스크롤 상자를 저절로 초점에 넣지 않는다 */
function useOverflow(ref: RefObject<HTMLElement | null>): boolean {
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () =>
      setOver(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    measure();
    return () => observer.disconnect();
  }, [ref]);
  return over;
}

const FOCUS = "focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none";
/** 고정한 첫 열 — 휴대폰에서 다른 열이 보일 자리를 남긴다 */
const FIRST = "sticky start-0 max-w-40 sm:max-w-80";

/** 화면 배율이 정수가 아니면 고정한 칸의 끝이 점과 어긋나 뒤의 행이 옅게 비친다 — 같은 색으로 1px 를 덮는다 */
const SEAM_TOP = "shadow-[1px_-1px_0_var(--color-ui-sunken)]";
const SEAM_BOTTOM = "shadow-[1px_1px_0_var(--color-ui-sunken)]";

/**
 * 읽기만 하는 표라 `@develma/ui` 의 `Table`(칸을 옮겨 다니는 grid)이 아니라 보통 표로 그린다: 합계 줄(`tfoot`)과 고정한 첫 열이 그쪽에
 * 없다. 넘치면 이 상자 안에서만 움직인다
 */
function Grid({
  view,
  columns,
  rows,
  sort,
  onSort,
  onOverflow,
  className,
}: {
  view: TableView;
  columns: readonly Column[];
  rows: TableView["rows"];
  sort?: Sort | undefined;
  onSort?: (column: number) => void;
  /** 넘치는지가 바뀌면 알린다 */
  onOverflow?: (over: boolean) => void;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const overflows = useOverflow(box);
  useLayoutEffect(() => onOverflow?.(overflows), [onOverflow, overflows]);
  const side = (c: Column) => (c.numeric ? "text-right" : "text-left");
  const width = (c: Column, i: number) =>
    c.long ? cn(i === 0 ? "min-w-28" : "min-w-48", "wrap-break-word") : "whitespace-nowrap";
  return (
    <div
      ref={box}
      role="region"
      aria-label={view.label}
      {...(overflows ? { tabIndex: 0 } : {})}
      className={cn("isolate overflow-auto rounded-ui border bg-ui-card text-sm", FOCUS, className)}
    >
      <table className="w-full border-separate border-spacing-0">
        <caption className="sr-only">{view.label}</caption>
        <thead>
          <tr>
            {columns.map((c, i) => (
              <th
                key={i}
                scope="col"
                {...(sort?.column === i ? { "aria-sort": sort.down ? "descending" : "ascending" } : {})}
                className={cn(
                  "sticky top-0 z-10 border-b bg-ui-sunken px-3 py-2 text-xs font-medium whitespace-nowrap text-ui-muted",
                  side(c),
                  SEAM_TOP,
                  i === 0 && cn(FIRST, "z-20"),
                )}
              >
                {onSort ? (
                  <button
                    type="button"
                    className={cn("inline-flex items-center gap-1 rounded-xs hover:text-ui-fg", FOCUS)}
                    onClick={() => onSort(i)}
                  >
                    {c.name}
                    {sort?.column === i &&
                      (sort.down ? (
                        <ArrowDownIcon aria-hidden className="size-3.5" />
                      ) : (
                        <ArrowUpIcon aria-hidden className="size-3.5" />
                      ))}
                  </button>
                ) : (
                  c.name
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="px-3 py-6 text-center text-ui-muted">
                아직 내용이 없습니다
              </td>
            </tr>
          )}
          {rows.map((row, r) => (
            <tr key={r}>
              {columns.map((c, i) => {
                const Tag = i === 0 ? "th" : "td";
                return (
                  <Tag
                    key={i}
                    {...(i === 0 ? { scope: "row" } : {})}
                    className={cn(
                      "bg-ui-card px-3 py-2 align-top font-normal",
                      // `:last-child` 는 쓰지 않는다(styles.css)
                      r < rows.length - 1 && "border-b",
                      side(c),
                      width(c, i),
                      i === 0 && cn(FIRST, "z-[1]"),
                    )}
                  >
                    <Cell cell={row[i]!} column={c} />
                  </Tag>
                );
              })}
            </tr>
          ))}
        </tbody>
        {view.total && rows.length > 0 && (
          <tfoot>
            <tr>
              {columns.map((c, i) => {
                const Tag = i === 0 ? "th" : "td";
                const cell = view.total![i]!;
                return (
                  <Tag
                    key={i}
                    {...(i === 0 ? { scope: "row" } : {})}
                    className={cn(
                      "sticky bottom-0 z-10 border-t bg-ui-sunken px-3 py-2 align-top font-semibold whitespace-nowrap",
                      side(c),
                      SEAM_BOTTOM,
                      i === 0 && cn(FIRST, "z-20"),
                    )}
                  >
                    {cell.kind === "blank" ? null : <Cell cell={cell} column={c} />}
                  </Tag>
                );
              })}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

async function copyTable(view: TableView): Promise<void> {
  const { html, text } = tableClipboard(view);
  const id = "surface-table-copy";
  try {
    const blob = (type: string, value: string) => new Blob([value], { type });
    await navigator.clipboard.write([
      new ClipboardItem({ "text/html": blob("text/html", html), "text/plain": blob("text/plain", text) }),
    ]);
    toast.success("표를 복사했습니다", { id });
  } catch {
    toast("표를 복사하지 못했습니다. 아래에서 직접 복사하세요.", {
      id,
      description: <SelectedField label="표의 내용" value={text} multiline />,
      duration: 15_000,
    });
  }
}

export function SurfaceTable({ c, data }: ViewProps<SurfaceComponentOf<"Table">>) {
  const view = useMemo(() => tableView(c, data), [c, data]);
  const columns = useMemo(() => columnsOf(view), [view]);
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  const [sort, setSort] = useState<Sort | undefined>();
  const trigger = useRef<HTMLButtonElement>(null);
  const { label, rows } = view;
  const many = rows.length > SHOWN;
  // 에이전트가 열을 줄였으면 정렬하던 열이 없을 수 있다
  const by = sort && sort.column < columns.length ? sort : undefined;
  const copy = (
    <Button
      size="sm"
      color="neutral"
      buttonStyle="plain"
      sizing="compact"
      startIcon={<CopyIcon aria-hidden />}
      onClick={() => void copyTable(view)}
    >
      표 복사
    </Button>
  );
  return (
    <div className="flex min-w-0 flex-col gap-1" data-slot="surface-table">
      <p className="mb-1 text-sm font-semibold wrap-break-word">{label}</p>
      <Grid view={view} columns={columns} rows={rows.slice(0, SHOWN)} onOverflow={setOver} />
      {rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-1">
          <span className="mr-auto text-xs text-ui-muted tabular-nums">
            {many && `${rows.length}행 중 ${SHOWN}행`}
          </span>
          {copy}
          {(many || columns.length > 4 || over || open) && (
            <Button
              ref={trigger}
              size="sm"
              color="neutral"
              buttonStyle="plain"
              sizing="compact"
              startIcon={<Maximize2Icon aria-hidden />}
              onClick={() => setOpen(true)}
            >
              {many ? "전체 보기" : "크게 보기"}
            </Button>
          )}
        </div>
      )}
      {open && (
        <ViewerDialog
          name={label}
          onClose={() => setOpen(false)}
          onClosed={() => returnFocus(trigger.current, undefined)}
          header={
            <div className="flex w-full min-w-0 items-center gap-2">
              <h2 className="min-w-0 truncate text-base font-semibold max-sm:mr-auto" title={label}>
                {label}
              </h2>
              <span className="mr-auto shrink-0 text-sm text-ui-muted tabular-nums max-sm:hidden">
                {rows.length}행
              </span>
              {copy}
              <IconButton
                label="닫기"
                size="sm"
                icon={<XIcon aria-hidden />}
                onClick={() => setOpen(false)}
              />
            </div>
          }
        >
          <Grid
            view={view}
            columns={columns}
            rows={by ? sorted(rows, by) : rows}
            sort={by}
            onSort={(column) =>
              // 오름차순 → 내림차순 → 에이전트가 준 순서
              setSort(
                by?.column !== column
                  ? { column, down: false }
                  : by.down
                    ? undefined
                    : { column, down: true },
              )
            }
            className="min-h-0"
          />
        </ViewerDialog>
      )}
    </div>
  );
}
