import { Button } from "@develma/ui";
import {
  type ComponentProps,
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { CodeBlockCopyButton, type CustomRendererProps } from "streamdown";
import { IconTooltip } from "@/ui/icon-tooltip";
import {
  MermaidError,
  type MermaidFailure,
  type MermaidImage,
  mermaidImage,
  type MermaidRenderer,
  renderMermaid,
} from "./mermaid";

const DARK = "(prefers-color-scheme: dark)";
const subscribeDark = (notify: () => void) => {
  const query = window.matchMedia(DARK);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};
const isDark = () => window.matchMedia(DARK).matches;

/** 그린 결과 — 그림이거나 그리지 못한 까닭 */
type Drawn = { code: string; dark: boolean } & (
  | { image: MermaidImage; failure?: undefined }
  | { image?: undefined; failure: MermaidFailure }
);

/** 다시 그려 볼 만한 것에만 단추가 있다 — 문법이 틀린 원문은 다시 그려도 같다 */
const FAILURES: Record<MermaidFailure, { text: string; again?: string }> = {
  stuck: { text: "이전에 이 다이어그램을 표시하다가 화면이 멈췄습니다", again: "다이어그램 표시" },
  load: { text: "다이어그램을 불러오지 못했습니다", again: "다시 시도" },
  draw: { text: "다이어그램을 표시하지 못했습니다" },
};

/**
 * 그린 것을 기억한다 — 가상 목록은 화면 밖 행을 지우므로, 없으면 스크롤할 때마다 다시 그리며 코드에서 그림으로 높이가 튄다.
 * 렌더러마다 따로, 오래된 것부터 버린다
 */
const MAX_REMEMBERED = 50;
const remembered = new WeakMap<MermaidRenderer, Map<string, Drawn>>();
const keyOf = (code: string, dark: boolean) => `${dark ? "dark" : "light"}\n${code}`;
const recall = (render: MermaidRenderer, code: string, dark: boolean) =>
  remembered.get(render)?.get(keyOf(code, dark));
function remember(render: MermaidRenderer, drawn: Drawn) {
  let all = remembered.get(render);
  if (!all) remembered.set(render, (all = new Map()));
  all.set(keyOf(drawn.code, drawn.dark), drawn);
  if (all.size > MAX_REMEMBERED) all.delete(all.keys().next().value!);
}

/** 그림 파일의 blob 주소 — 칠하기 전에 정해지고, 바뀌거나 사라지면 거둔다 */
function useBlobUrl(blob: Blob | undefined) {
  const [url, setUrl] = useState<string>();
  useLayoutEffect(() => {
    if (!blob) return;
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => {
      setUrl(undefined);
      URL.revokeObjectURL(next);
    };
  }, [blob]);
  return url;
}

/** 복사 단추 — Streamdown 의 것은 받은 `onClick` 으로 제 복사를 덮어쓰므로 툴팁이 얹는 것을 뗀다 */
function CopyCode({ onClick: _onClick, ...props }: ComponentProps<typeof CodeBlockCopyButton>) {
  return <CodeBlockCopyButton {...props} />;
}

/**
 * ` ```mermaid ` 펜스 — 확정된 본문에서만 쓴다(MessageBody 의 plugins). 에이전트 글은 믿을 수 없는 입력이라 그린 SVG 를
 * 문서에 넣지 않고 `<img>` 로 보인다: 그 안에서는 스크립트와 외부 요청이 돌지 않는다. 그리기 전과 그리지 못한 것은 코드로 보인다
 */
export function MermaidBlock({
  code,
  render = renderMermaid,
}: CustomRendererProps & { render?: MermaidRenderer }): ReactElement {
  const dark = useSyncExternalStore(subscribeDark, isDark);
  const [drawn, setDrawn] = useState(() => recall(render, code, dark));
  const [showCode, setShowCode] = useState(false);
  /** 사람이 눌러 다시 그리는 중 */
  const [again, setAgain] = useState(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const againRef = useRef<HTMLButtonElement>(null);
  const keepFocus = useRef(false);

  const draw = useCallback(
    async (...anyway: [anyway?: boolean]) => {
      const next = await render(code, dark, ...anyway)
        .then((svg): Drawn => ({ code, dark, image: mermaidImage(svg) }))
        .catch((error: unknown): Drawn => ({
          code,
          dark,
          failure: error instanceof MermaidError ? error.kind : "draw",
        }));
      remember(render, next);
      return next;
    },
    [render, code, dark],
  );
  /** 지금 보이는 원문·테마의 그리기 — 늦게 끝난 옛 그리기의 결과를 보이지 않게 */
  const live = useRef<typeof draw>(undefined);

  useEffect(() => {
    live.current = draw;
    setAgain(false);
    const known = recall(render, code, dark);
    if (known) setDrawn(known);
    else void draw().then((next) => live.current === draw && setDrawn(next));
    return () => {
      live.current = undefined;
    };
  }, [draw, render, code, dark]);

  const drawAgain = async (failure: MermaidFailure) => {
    if (again) return;
    setAgain(true);
    const next = await draw(failure === "stuck");
    if (live.current !== draw) return;
    keepFocus.current = document.activeElement === againRef.current;
    setAgain(false);
    setDrawn(next);
  };
  // 누른 단추가 사라졌으면 이 블록의 첫 단추(「코드」, 없으면 「코드 복사」)로 — 두지 않으면 초점이 body 로 떨어진다
  useLayoutEffect(() => {
    if (!keepFocus.current) return;
    keepFocus.current = false;
    if (!againRef.current) blockRef.current?.querySelector("button")?.focus();
  }, [drawn]);

  // 테마가 바뀌는 동안은 앞 그림을 두고, 고친 글에는 옛 글의 그림을 보이지 않는다
  const current = drawn?.code === code ? drawn : undefined;
  const image = current?.image;
  const failure = current?.failure;
  const url = useBlobUrl(image?.blob);

  return (
    <div
      ref={blockRef}
      data-slot="mermaid-block"
      className="my-4 flex w-full flex-col gap-2 rounded-ui-lg border border-ui-border bg-ui-sunken p-2"
    >
      <div className="flex h-8 items-center gap-2 text-xs text-ui-muted [@media(hover:none)]:h-11">
        <span className="ml-1 font-mono">mermaid</span>
        {/* 왼쪽에 둔다 — 이 블록으로 시작하는 글이면 행에 뜨는 단추들이 오른쪽 위를 덮는다 */}
        {image && (
          <Button
            size="sm"
            color="neutral"
            buttonStyle="plain"
            className="[@media(hover:none)]:h-11 [@media(hover:none)]:min-w-11"
            onClick={() => setShowCode((v) => !v)}
          >
            {showCode ? "다이어그램" : "코드"}
          </Button>
        )}
        <div className="ml-auto flex">
          <IconTooltip label="코드 복사">
            <CopyCode code={code} aria-label="코드 복사" title={undefined} />
          </IconTooltip>
        </div>
      </div>
      {image && url && !showCode ? (
        <div className="rounded-ui border border-ui-border bg-ui-bg p-4">
          <img
            src={url}
            alt="다이어그램"
            width={image.width}
            height={image.height}
            className="h-auto max-w-full"
            onError={() => {
              const failed: Drawn = { code, dark, failure: "draw" };
              remember(render, failed);
              setDrawn(failed);
            }}
          />
        </div>
      ) : (
        <div
          data-streamdown="code-block-body"
          className="overflow-x-auto rounded-ui border border-ui-border bg-ui-bg p-4 text-sm"
        >
          <pre>
            <code>{code}</code>
          </pre>
        </div>
      )}
      {failure && (
        <div className="ml-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ui-muted">
          <p>{FAILURES[failure].text}</p>
          {FAILURES[failure].again && (
            // `disabled` 로 잠그면 브라우저가 초점을 버린다
            <Button
              size="sm"
              color="neutral"
              ref={againRef}
              className="[@media(hover:none)]:h-11 [@media(hover:none)]:min-w-11"
              onClick={() => void drawAgain(failure)}
              disabled={again}
              disabledMode="aria"
            >
              {FAILURES[failure].again}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
