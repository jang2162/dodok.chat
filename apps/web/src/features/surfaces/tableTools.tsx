import { Button } from "@develma/ui";
import { CopyIcon, Maximize2Icon } from "lucide-react";
import { type ReactNode, type Ref, type RefObject, useLayoutEffect, useState } from "react";
import { SelectedField } from "@/features/messages/copyText";
import { toast } from "@/ui/toast";
import { type CopiedTable, tableClipboard } from "./tableCopy";

// 카드의 표와 본문의 마크다운 표가 함께 쓴다

/** 옆이나 아래로 밀 것이 있는가. 있을 때만 키보드로 멈춘다 — Safari 는 스크롤 상자를 저절로 초점에 넣지 않는다 */
export function useOverflow(ref: RefObject<HTMLElement | null>): boolean {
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

async function copyTable(table: CopiedTable): Promise<void> {
  const { html, text } = tableClipboard(table);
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

/** `read` 는 누를 때 부른다 */
export function CopyTableButton({ read }: { read: () => CopiedTable }) {
  return (
    <Button
      size="sm"
      color="neutral"
      buttonStyle="plain"
      sizing="compact"
      startIcon={<CopyIcon aria-hidden />}
      onClick={() => void copyTable(read())}
    >
      표 복사
    </Button>
  );
}

export function ExpandTableButton({
  ref,
  onClick,
  children,
}: {
  ref: Ref<HTMLButtonElement>;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      ref={ref}
      size="sm"
      color="neutral"
      buttonStyle="plain"
      sizing="compact"
      startIcon={<Maximize2Icon aria-hidden />}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}
