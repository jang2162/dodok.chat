import { displayAttachmentName } from "@dodok/shared";
import { DownloadIcon, XIcon } from "lucide-react";
import {
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/ui/dialog";
import { returnFocus } from "../ImageViewer";
import type { FileViewer } from "./FileViewer";
import type { FileSource } from "./source";

type ViewerProps = Parameters<typeof FileViewer>[0];

/** 마우스 없는 기기와 좁은 화면에서는 누르는 자리 44px */
export const TOUCH_ICON = "max-md:size-11 [@media(hover:none)]:size-11";
export const TOUCH_TEXT = "max-md:h-11 [@media(hover:none)]:h-11";

/** 창의 틀 — 머리(이름, 조작, 내려받기, 닫기)와 스크롤하는 내용. 내용을 그리는 조각을 받기 전에도 이 틀이 뜬다 */
export function ViewerFrame({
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

export function ViewerLoading(): ReactElement {
  return (
    <p role="status" className="p-4 text-sm text-muted-foreground">
      불러오는 중…
    </p>
  );
}

/** 보이지 못한 까닭 — `onRetry` 는 다시 받으면 될 수 있는 것에만 */
export function ViewerProblem({ text, onRetry }: { text: string; onRetry?: () => void }): ReactElement {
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

export const LOAD_FAILED = "파일을 불러오지 못했습니다";

/** 한 번 받은 창 — 다음에 열 때는 기다리지 않는다 */
let loaded: typeof FileViewer | undefined;

/** 창의 조각을 받아 그린다. 받는 동안과 못 받았을 때(오프라인·옛 탭)는 같은 틀로 알린다 */
function LazyViewer(props: ViewerProps): ReactElement {
  const { source, onClose, trigger, onTriggerGone } = props;
  const [Viewer, setViewer] = useState(() => loaded);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const replaced = useRef(false);
  useEffect(() => {
    if (loaded) return;
    let live = true;
    import("./FileViewer").then(
      (m) => {
        loaded = m.FileViewer;
        if (!live) return;
        replaced.current = true;
        setViewer(() => m.FileViewer);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  if (Viewer) return <Viewer {...props} />;
  return (
    <ViewerFrame
      source={source}
      contentRef={contentRef}
      onClose={onClose}
      // 다 받아 진짜 창으로 바뀐 것은 닫힌 것이 아니다
      onClosed={() => replaced.current || returnFocus(trigger, onTriggerGone)}
    >
      {failed ? (
        <ViewerProblem
          text={LOAD_FAILED}
          onRetry={() => {
            contentRef.current?.focus();
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        />
      ) : (
        <ViewerLoading />
      )}
    </ViewerFrame>
  );
}

/**
 * 파일 보기 창의 상태 — 연 단추를 쥐고 있다가 닫을 때 돌려준다. 메시지 첨부·file 블록·파일함·작성기 칩이 같이 쓴다.
 * `onTriggerGone` 은 연 단추가 없어진 채 닫혀 초점을 잃었을 때
 */
export function useFileViewer(
  sources: readonly FileSource[],
  { onTriggerGone }: { onTriggerGone?: () => void } = {},
): {
  open: (id: string, trigger: HTMLElement) => void;
  viewer: ReactNode;
} {
  const [shown, setShown] = useState<string | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const open = useCallback((id: string, el: HTMLElement) => {
    trigger.current = el;
    setShown(id);
  }, []);
  const source = shown === null ? undefined : sources.find((s) => s.id === shown);
  // 보던 파일이 빠졌다 — 창만 걷고 상태를 남기면 그 파일이 돌아올 때 저절로 열린다
  if (shown !== null && !source) setShown(null);
  const viewer = source ? (
    <LazyViewer
      source={source}
      onClose={() => setShown(null)}
      trigger={trigger.current}
      onTriggerGone={onTriggerGone}
    />
  ) : null;
  return { open, viewer };
}
