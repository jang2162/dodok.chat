import { MinusIcon, PlusIcon } from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { Button } from "@/ui/button";
import { returnFocus } from "../ImageViewer";
import type { PdfDoc } from "./pdf";
import { PdfView } from "./PdfView";
import { decodeText, NotText, TEXT_MAX_BYTES, type TextContent } from "./readText";
import { FileMissing, type FileSource } from "./source";
import { TextView } from "./TextView";
import {
  LOAD_FAILED,
  TOUCH_ICON,
  TOUCH_TEXT,
  ViewerFrame,
  ViewerLoading,
  ViewerProblem,
} from "./useFileViewer";

const ZOOMS = [100, 125, 150, 200, 250, 300] as const;

type Opened = { doc: PdfDoc } | { content: TextContent } | { problem: string; again?: boolean };

async function openSource(source: FileSource, signal: AbortSignal): Promise<Opened> {
  if (source.kind !== "pdf") {
    const { bytes, truncated } = await source.load(signal, TEXT_MAX_BYTES);
    return { content: decodeText(bytes, truncated) };
  }
  const [{ bytes }, pdf] = await Promise.all([source.load(signal), import("./pdf")]);
  try {
    return { doc: await pdf.openPdf(bytes.buffer, signal) };
  } catch (error) {
    if (error instanceof pdf.PdfLocked) return { problem: "암호가 걸린 PDF라 열 수 없습니다" };
    if (error instanceof pdf.PdfBroken) return { problem: "PDF를 읽지 못했습니다" };
    throw error;
  }
}

function problemOf(error: unknown): Opened {
  if (error instanceof NotText) return { problem: "글자로 읽을 수 없는 파일입니다" };
  if (error instanceof FileMissing) return { problem: "파일을 찾을 수 없습니다" };
  return { problem: LOAD_FAILED, again: true };
}

/** 파일 보기 창 — 파일의 출처는 모르고 `FileSource` 로 받아 PDF 나 글로 그린다 */
export function FileViewer({
  source,
  onClose,
  trigger,
  onTriggerGone,
}: {
  source: FileSource;
  onClose: () => void;
  trigger: HTMLElement | null;
  onTriggerGone?: () => void;
}): ReactElement {
  const contentRef = useRef<HTMLDivElement>(null);
  const latest = useRef(source);
  latest.current = source;
  const [attempt, setAttempt] = useState(0);
  // 무엇을 연 결과인지 함께 쥔다 — 파일이 바뀐 첫 그리기에 앞 파일이 비치지 않게
  const [state, setState] = useState<{ id: string; opened: Opened }>();
  const opened = state?.id === source.id ? state.opened : undefined;
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(0);
  const [raw, setRaw] = useState(false);

  const { id } = source;
  useEffect(() => {
    const leaving = new AbortController();
    let doc: PdfDoc | undefined;
    setPage(1);
    setZoom(0);
    setRaw(false);
    void openSource(latest.current, leaving.signal)
      .catch(problemOf)
      .then((result) => {
        if ("doc" in result) doc = result.doc;
        if (leaving.signal.aborted) doc?.close();
        else setState({ id, opened: result });
      });
    return () => {
      leaving.abort();
      doc?.close();
    };
  }, [id, attempt]);

  const retry = () => {
    // 누른 단추가 사라지기 전에 초점을 옮긴다
    contentRef.current?.focus();
    setState(undefined);
    setAttempt((n) => n + 1);
  };

  const doc = opened && "doc" in opened ? opened.doc : undefined;
  const content = opened && "content" in opened ? opened.content : undefined;
  const problem = opened && "problem" in opened ? opened : undefined;
  const zoomTo = (next: number) => {
    if (next >= 0 && next < ZOOMS.length) setZoom(next);
  };

  return (
    <ViewerFrame
      source={source}
      contentRef={contentRef}
      onClose={onClose}
      onClosed={() => returnFocus(trigger, onTriggerGone)}
      position={
        doc && (
          <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
            {page} / {doc.pageCount}
          </span>
        )
      }
      controls={
        doc ? (
          <>
            <ZoomButton label="축소" end={zoom === 0} onClick={() => zoomTo(zoom - 1)}>
              <MinusIcon aria-hidden />
            </ZoomButton>
            <span role="status" className="w-12 text-center text-sm tabular-nums">
              {ZOOMS[zoom]}%
            </span>
            <ZoomButton label="확대" end={zoom === ZOOMS.length - 1} onClick={() => zoomTo(zoom + 1)}>
              <PlusIcon aria-hidden />
            </ZoomButton>
          </>
        ) : source.kind === "markdown" && content?.rich && content.text ? (
          <Button variant="ghost" size="sm" className={TOUCH_TEXT} onClick={() => setRaw((v) => !v)}>
            {raw ? "꾸며 보기" : "원문"}
          </Button>
        ) : undefined
      }
      notice={
        content?.truncated &&
        (source.downloadHref ? "앞부분 1MB만 보입니다. 전체는 내려받아 확인하세요" : "앞부분 1MB만 보입니다")
      }
    >
      {!opened && <ViewerLoading />}
      {problem && <ViewerProblem text={problem.problem} onRetry={problem.again ? retry : undefined} />}
      {doc && <PdfView doc={doc} zoom={(ZOOMS[zoom] ?? 100) / 100} onPageChange={setPage} />}
      {content && (
        <TextView
          content={content}
          name={source.fileName}
          kind={source.kind === "markdown" ? "markdown" : "text"}
          raw={raw}
        />
      )}
    </ViewerFrame>
  );
}

/** 끝에서도 `disabled` 로 잠그지 않는다 — 브라우저가 누른 단추의 초점을 버린다 */
function ZoomButton({
  label,
  end,
  onClick,
  children,
}: {
  label: string;
  end: boolean;
  onClick: () => void;
  children: ReactElement;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      aria-disabled={end || undefined}
      onClick={onClick}
      className={`${TOUCH_ICON} aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent`}
    >
      {children}
    </Button>
  );
}
