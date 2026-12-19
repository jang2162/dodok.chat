import { type ReactElement, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { CodeBlockCopyButton, type CustomRendererProps } from "streamdown";
import { Button } from "@/ui/button";
import { type MermaidImage, mermaidImage, type MermaidRenderer, renderMermaid } from "./mermaid";

const DARK = "(prefers-color-scheme: dark)";
const subscribeDark = (notify: () => void) => {
  const query = window.matchMedia(DARK);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};
const isDark = () => window.matchMedia(DARK).matches;

/** 그린 결과. 그림이 없으면 그리지 못한 것 */
type Drawn = { code: string; dark: boolean; image?: MermaidImage };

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

  useEffect(() => {
    const known = recall(render, code, dark);
    if (known) {
      setDrawn(known);
      return;
    }
    let live = true;
    void render(code, dark)
      .then((svg): Drawn => ({ code, dark, image: mermaidImage(svg) }))
      .catch((): Drawn => ({ code, dark }))
      .then((next) => {
        remember(render, next);
        if (live) setDrawn(next);
      });
    return () => {
      live = false;
    };
  }, [render, code, dark]);

  // 테마가 바뀌는 동안은 앞 그림을 두고, 고친 글에는 옛 글의 그림을 보이지 않는다
  const current = drawn?.code === code ? drawn : undefined;
  const image = current?.image;
  const url = useBlobUrl(image?.blob);

  return (
    <div
      data-slot="mermaid-block"
      className="my-4 flex w-full flex-col gap-2 rounded-xl border border-border bg-sidebar p-2"
    >
      <div className="flex h-8 items-center gap-2 text-xs text-muted-foreground [@media(hover:none)]:h-11">
        <span className="ml-1 font-mono">mermaid</span>
        {/* 왼쪽에 둔다 — 이 블록으로 시작하는 글이면 행에 뜨는 단추들이 오른쪽 위를 덮는다 */}
        {image && (
          <Button
            variant="ghost"
            size="xs"
            className="[@media(hover:none)]:h-11 [@media(hover:none)]:min-w-11"
            onClick={() => setShowCode((v) => !v)}
          >
            {showCode ? "그림" : "코드"}
          </Button>
        )}
        <div className="ml-auto flex">
          <CodeBlockCopyButton code={code} aria-label="코드 복사" title="코드 복사" />
        </div>
      </div>
      {image && url && !showCode ? (
        <div className="rounded-md border border-border bg-background p-4">
          <img
            src={url}
            alt="다이어그램"
            width={image.width}
            height={image.height}
            className="h-auto max-w-full"
            onError={() => {
              const failed = { code, dark };
              remember(render, failed);
              setDrawn(failed);
            }}
          />
        </div>
      ) : (
        <div
          data-streamdown="code-block-body"
          className="overflow-x-auto rounded-md border border-border bg-background p-4 text-sm"
        >
          <pre>
            <code>{code}</code>
          </pre>
        </div>
      )}
      {current && !image && (
        <p className="ml-1 text-xs text-muted-foreground">다이어그램을 그리지 못했습니다</p>
      )}
    </div>
  );
}
