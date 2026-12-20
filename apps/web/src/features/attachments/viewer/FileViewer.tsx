import { displayAttachmentName } from "@dodok/shared";
import { DownloadIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import {
  Component,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/ui/dialog";
import { returnFocus } from "../ImageViewer";
import type { PdfDoc } from "./pdf";
import type { PdfView } from "./PdfView";
import { decodeText, NotText, TEXT_MAX_BYTES, type TextContent } from "./readText";
import { FileMissing, type FileSource } from "./source";
import type { PlainReason, TextView } from "./TextView";

/** 마우스 없는 기기와 좁은 화면에서는 누르는 자리 44px */
const TOUCH_ICON = "max-md:size-11 [@media(hover:none)]:size-11";
const TOUCH_TEXT = "max-md:h-11 [@media(hover:none)]:h-11";

/** 창의 틀 — 머리(이름, 조작, 내려받기, 닫기)와 스크롤하는 내용 */
function ViewerFrame({
  source,
  position,
  controls,
  notice,
  contentRef,
  onClose,
  onClosed,
  children,
}: {
  source: FileSource;
  /** 이름 옆의 쪽 번호 */
  position?: ReactNode;
  controls?: ReactNode;
  /** 내용 위에 늘 보이는 한 줄 */
  notice?: ReactNode;
  contentRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  /** 닫힌 뒤 초점을 돌려준다 */
  onClosed: () => void;
  children: ReactNode;
}): ReactElement {
  const name = displayAttachmentName(source.name);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          contentRef.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
        className="flex h-[calc(100dvh-2rem)] flex-col gap-2 p-3 sm:max-w-[calc(100%-2rem)]"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <DialogTitle className="truncate text-base" title={name}>
              {/* 남이 지은 이름 — 방향 제어 문자가 옆의 쪽 번호 순서를 뒤집지 못하게 격리한다 */}
              <bdi>{name}</bdi>
            </DialogTitle>
            {position}
          </div>
          {/* 좁으면 조작은 다음 줄로 — 이름 자리를 남긴다 */}
          {controls && (
            <div className="flex items-center gap-1 max-sm:order-last max-sm:basis-full max-sm:justify-center">
              {controls}
            </div>
          )}
          {source.downloadHref && (
            <Button asChild variant="ghost" size="sm" className={TOUCH_TEXT}>
              <a href={source.downloadHref}>
                <DownloadIcon aria-hidden />
                <span className="max-sm:sr-only">내려받기</span>
              </a>
            </Button>
          )}
          <DialogClose asChild>
            <Button variant="ghost" size="icon-sm" tooltip="닫기" className={TOUCH_ICON}>
              <XIcon aria-hidden />
              <span className="sr-only">닫기</span>
            </Button>
          </DialogClose>
        </div>
        {notice && <p className="text-xs text-muted-foreground">{notice}</p>}
        {/* 초점을 받아야 화살표·PageDown 으로 스크롤한다. 쪽 크기가 바뀔 때의 자리는 PdfView 가 맞춘다(브라우저의 scroll anchoring 을 끈다) */}
        <div
          ref={contentRef}
          role="region"
          aria-label="파일 내용"
          tabIndex={0}
          className="min-h-0 flex-1 overflow-auto rounded-md border outline-none [overflow-anchor:none] [scrollbar-gutter:stable] focus-visible:ring-2 focus-visible:ring-ring"
        >
          {children}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ViewerLoading(): ReactElement {
  return (
    <p role="status" className="p-4 text-sm text-muted-foreground">
      불러오는 중…
    </p>
  );
}

/** 보이지 못한 까닭 — `onRetry` 는 다시 받으면 될 수 있는 것에만 */
function ViewerProblem({ text, onRetry }: { text: string; onRetry?: () => void }): ReactElement {
  return (
    <div className="flex flex-col items-start gap-2 p-4">
      <p role="alert" className="text-sm">
        {text}
      </p>
      {onRetry && (
        <Button variant="outline" size="sm" className={TOUCH_TEXT} onClick={onRetry}>
          다시 시도
        </Button>
      )}
    </div>
  );
}

/** 내용을 그리다 난 예외가 창 밖으로 나가지 않게 한다 — 앱까지 올라가면 쓰던 글도 사라진다. 대신 보일 것은 `onFail` 이 정한다 */
class ContentBoundary extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch() {
    this.props.onFail();
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

const PDF_BROKEN = "PDF를 읽지 못했습니다";
const LOAD_FAILED = "파일을 불러오지 못했습니다";

const ZOOMS = [100, 125, 150, 200, 250, 300] as const;

/** 그리는 화면은 열 때 파일과 함께 받는다 — 받는 동안과 못 받았을 때(오프라인·옛 탭)도 같은 창이 알린다 */
type Opened =
  | { doc: PdfDoc; View: typeof PdfView }
  | { content: TextContent; View: typeof TextView }
  | { problem: string; again?: boolean };

async function openSource(source: FileSource, signal: AbortSignal): Promise<Opened> {
  if (source.kind !== "pdf") {
    const [{ bytes, truncated }, view] = await Promise.all([
      source.load(signal, TEXT_MAX_BYTES),
      import("./TextView"),
    ]);
    return { content: decodeText(bytes, truncated), View: view.TextView };
  }
  const [{ bytes }, pdf, view] = await Promise.all([
    source.load(signal),
    import("./pdf"),
    import("./PdfView"),
  ]);
  try {
    return { doc: await pdf.openPdf(bytes.buffer, signal), View: view.PdfView };
  } catch (error) {
    if (error instanceof pdf.PdfLocked) return { problem: "암호가 걸린 PDF라 열 수 없습니다" };
    if (error instanceof pdf.PdfBroken) return { problem: PDF_BROKEN };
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
  const [plain, setPlain] = useState<{ id: string; why: PlainReason | "failed" }>();
  const plainWhy = plain?.id === source.id ? plain.why : undefined;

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

  const pdf = opened && "doc" in opened ? opened : undefined;
  const text = opened && "content" in opened ? opened : undefined;
  const content = text?.content;
  const problem = opened && "problem" in opened ? opened : undefined;
  const onFail = () => {
    if (pdf) setState({ id, opened: { problem: PDF_BROKEN } });
    else setPlain({ id, why: "failed" });
  };
  // 잘린 글(1 MiB)은 꾸미지 않으므로 둘이 함께 나오지 않는다
  const notice =
    plainWhy === "slow"
      ? "꾸미면 화면이 느려져 글자 그대로 보입니다"
      : content?.truncated &&
        (source.downloadHref ? "앞부분 1MB만 보입니다. 전체는 내려받아 확인하세요" : "앞부분 1MB만 보입니다");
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
        pdf && (
          <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
            {page} / {pdf.doc.pageCount}
          </span>
        )
      }
      controls={
        pdf ? (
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
        ) : source.kind === "markdown" && content?.rich && content.text && !plainWhy ? (
          <Button variant="ghost" size="sm" className={TOUCH_TEXT} onClick={() => setRaw((v) => !v)}>
            {raw ? "꾸며 보기" : "원문"}
          </Button>
        ) : undefined
      }
      notice={notice}
    >
      {!opened && <ViewerLoading />}
      {problem && <ViewerProblem text={problem.problem} onRetry={problem.again ? retry : undefined} />}
      <ContentBoundary key={`${id} ${plainWhy}`} onFail={onFail}>
        {pdf && <pdf.View doc={pdf.doc} zoom={(ZOOMS[zoom] ?? 100) / 100} onPageChange={setPage} />}
        {text && (
          <text.View
            content={text.content}
            name={source.fileName}
            kind={source.kind === "markdown" ? "markdown" : "text"}
            raw={raw || plainWhy !== undefined}
            onPlain={(why) => setPlain({ id, why })}
          />
        )}
      </ContentBoundary>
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
