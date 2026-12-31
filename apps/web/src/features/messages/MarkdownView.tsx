import {
  type ReactNode,
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { createRoot } from "react-dom/client";
import { cn } from "@/lib/utils";
import { cjk } from "@streamdown/cjk";
import {
  CodeBlock,
  type Components,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  parseMarkdownIntoBlocks,
  Streamdown,
} from "streamdown";
import { codeHighlighter } from "./codeHighlight";
import { isRiskyToSplit, PLAIN_HREF, remarkGuard, wholeText } from "./markdownGuard";
import { markAutolinks, trimAutolinks } from "./autolinks";
import { MENTION_HREF_PREFIX } from "./mentionMarkdown";
import { MentionChip } from "./MentionChip";
import { MermaidBlock } from "./MermaidBlock";
import { MarkdownTable } from "./MarkdownTable";
import { remarkCellBreaks, remarkSoftBreaks } from "./softBreaks";

type Pluggable = (typeof cjk.remarkPluginsAfter)[number];
/** 설정이 붙어 있으면(`[플러그인, 설정]`) 플러그인만 */
const pluginOf = (p: Pluggable) =>
  (Array.isArray(p) ? p[0] : p) as Extract<Pluggable, (...a: never[]) => unknown>;

/**
 * 원시 HTML 을 끈다 — Streamdown 기본 rehype 목록의 `raw`(rehype-raw)를 빼면 HTML 은 글자 그대로 남는다.
 * sanitize(허용 목록)·harden(javascript: 등 위험한 링크 차단, 해시 링크는 통과)은 그대로 둔다
 */
const REHYPE = [defaultRehypePlugins.sanitize, defaultRehypePlugins.harden].filter(
  (p): p is NonNullable<typeof p> => p !== undefined,
);
/** hast 에서 쓰는 만큼만 */
type Node = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
};
const isRelative = (url: unknown) => typeof url === "string" && !/^([a-z][a-z\d+.-]*:|#)/i.test(url);
/**
 * 첨부한 글의 상대 주소는 파일 곁의 다른 파일이지 앱의 주소가 아니다 — 링크는 글자로, 그림은 이름으로 둔다.
 * 그냥 두면 harden 이 앱 안의 주소로 바꾸거나 「[blocked]」 를 붙인다
 */
function rehypeDropRelative() {
  const visit = (node: Node): void => {
    if (node.tagName === "a" && isRelative(node.properties?.href)) {
      node.tagName = "span";
      node.properties = {};
    } else if (node.tagName === "img" && isRelative(node.properties?.src)) {
      const { alt, src } = node.properties ?? {};
      node.type = "text";
      node.value = `이미지: ${String(alt || src)}`;
      delete node.tagName;
    }
    node.children?.forEach(visit);
  };
  return visit;
}
const REHYPE_FILE = [defaultRehypePlugins.sanitize, rehypeDropRelative, defaultRehypePlugins.harden].filter(
  (p): p is NonNullable<typeof p> => p !== undefined,
);
/** 물결표 하나는 글자다 — 「88~97초, 3.8~5.1%」 처럼 범위를 둘 적으면 사이가 취소선이 된다. 취소선은 `~~` 만이다 */
const TILDE = { singleTilde: false };
/** Streamdown 기본(gfm·코드 메타) 뒤에 단일 개행 → 줄바꿈, 저절로 걸린 주소 표시, 그리고 무거운 글 거르기 */
const { gfm, ...restRemarkPlugins } = defaultRemarkPlugins;
const REMARK = [
  [pluginOf(gfm!), TILDE] as Pluggable,
  ...Object.values(restRemarkPlugins),
  remarkSoftBreaks,
  remarkCellBreaks,
  markAutolinks,
  remarkGuard,
];
/**
 * 첫 코드 블록의 틀이 바뀌며 읽던 자리를 잃지 않게 화면 밖에서 한 번 그려 둔다 — Streamdown 은 코드 본체를 `lazy` 로 부르고,
 * 대체 화면을 한 번 보인 React 는 본체가 곧바로 와도 0.3초를 채운 뒤에 바꾼다
 */
createRoot(document.createElement("div")).render(<CodeBlock code="" language="" />);
/**
 * 한국어 강조(`**"인용"**은`)를 살린다 — CommonMark 의 좌우 플랭킹 규칙은 한글을 「구두점도 공백도 아닌 글자」로 보아
 * 닫는 `**` 뒤에 조사가 붙으면 강조를 풀어 버린다. remark-cjk-friendly 는 gfm 앞에, 취소선·자동 링크 보정은 gfm 뒤에
 * 와야 해서 remarkPlugins 배열에 직접 끼우지 않고 Streamdown 의 plugins 로 넘긴다 — 그쪽이 앞뒤를 갈라 끼운다.
 * 취소선 보정(뒤의 것 가운데 마지막)은 물결표 하나를 스스로 다시 취소선으로 보므로 같은 설정을 준다
 */
const CJK: typeof cjk = {
  ...cjk,
  remarkPluginsAfter: [
    ...cjk.remarkPluginsAfter.slice(0, -1),
    [pluginOf(cjk.remarkPluginsAfter.at(-1)!), TILDE],
    trimAutolinks,
  ],
};
const PLUGINS = { cjk: CJK };
const RENDERERS = [{ language: "mermaid", component: MermaidBlock }];
/**
 * 확정 본문만 코드를 칠한다(codeHighlight.ts). 스트리밍 버블은 칠하지 않는다 — 델타마다 코드가 바뀌어 블록마다 다시
 * 토큰화하고, 닫히지 않은 펜스·문자열이 뒤 줄 색을 통째로 바꿔 깜빡인다. 런이 끝나면 버블이 확정 메시지로 바뀌며 한 번 칠해진다.
 * 다이어그램(MermaidBlock)도 같은 까닭으로 확정 본문만 그린다
 */
function usePlugins(markdown: string, streaming: boolean, card = false) {
  const shown = useRef(false);
  // 글이 바뀌면 새로 연다 — 앞 글에서 맡긴 칠하기를 거두고 새 글을 맡긴다
  const view = useMemo(
    () => (streaming ? undefined : codeHighlighter.view(shown.current)),
    [markdown, streaming],
  );
  useEffect(() => {
    shown.current = true;
    return view?.close;
  }, [view]);
  return useMemo(
    () => (view ? { cjk: CJK, code: view.plugin, ...(card ? {} : { renderers: RENDERERS }) } : PLUGINS),
    [view, card],
  );
}
const CONTROLS = { code: { copy: true, download: false }, table: false, mermaid: false, image: false };
const TRANSLATIONS = { copyCode: "코드 복사", copied: "복사됨" };

/** 링크 안인가 — 링크 안 이미지(`[![배지](…)](…)`)가 `<a>` 안에 `<a>` 를 또 만들지 않게 */
const InLink = createContext(false);

/** 첨부한 파일의 글인가 */
export const InFile = createContext(false);

/** 꾸미지 않고 글자 그대로 두었을 때 부른다 — 첨부 파일 창만 준다(메시지에는 알리지 않는다) */
export const OnPlain = createContext<(() => void) | undefined>(undefined);

/** 멘션 토큰이 바뀐 링크(mentionsToMarkdown) */
const MENTION_LINK = new RegExp(`(\\[@[^[\\]\\n]{0,100}\\]\\(${MENTION_HREF_PREFIX}[au]-[^)]+\\))`);
const MENTION_TARGET = new RegExp(`\\(${MENTION_HREF_PREFIX}([au])-([^)]+)\\)$`);

/** 꾸미지 않은 글(remarkGuard) — 멘션만 칩으로 둔다 */
function PlainText({ text }: { text: string }) {
  const onPlain = useContext(OnPlain);
  useLayoutEffect(() => onPlain?.(), [onPlain]);
  return (
    <span className="whitespace-pre-wrap">
      {text.split(MENTION_LINK).map((part, i) => {
        const target = i % 2 ? MENTION_TARGET.exec(part) : null;
        return target ? <MentionChip key={i} kind={target[1] as "a" | "u"} id={target[2]!} /> : part;
      })}
    </span>
  );
}

/**
 * 마크다운 이미지는 불러오지 않는다(추적 픽셀·프라이버시. 첨부·이미지는 Phase 2 — web-t7 리뷰 m12). 대신 새 탭으로
 * 여는 링크 「이미지: <alt 또는 주소>」. 링크 안이면 바깥 링크가 있으니 글자만
 */
function MarkdownImage({ src, alt }: { src?: unknown; alt?: string }) {
  const inLink = useContext(InLink);
  const url = typeof src === "string" && src ? src : undefined;
  const label = `이미지: ${alt || url || "주소 없음"}`;
  if (!url || inLink) return <span className="text-ui-muted">{label}</span>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="text-ui-accent-text underline">
      {label}
    </a>
  );
}

/** 메시지나 첨부 파일(`data-file-view`) 한 덩어리 — 해시 링크는 이 안에서 대상을 찾는다(각주는 메시지마다 같은 id 를 쓴다) */
const MESSAGE_ROOT = "article, [role='note'], [data-run-id], [data-file-view]";

/** `#%E0%A4` 처럼 풀 수 없는 주소는 빈 글 — 가리키는 자리가 없다 */
function decodeHash(href: string): string {
  try {
    return decodeURIComponent(href.slice(1));
  } catch {
    return "";
  }
}

/**
 * 같은 메시지 안을 가리키는 해시 링크(각주 `#user-content-fn-1`·되돌아가기 `#…-fnref-1`).
 * 새 탭으로 열지 않고 그 자리로 옮긴다 — 주소(라우터 상태)는 건드리지 않는다. 대상이 없으면 브라우저에 맡긴다.
 * 첨부 파일이면 대상이 없어도(README 의 목차) 앱의 주소를 바꾸지 않는다
 */
function HashLink({ href, children }: { href: string; children: ReactNode }) {
  const inFile = useContext(InFile);
  return (
    <a
      href={href}
      className="text-ui-accent-text underline"
      onClick={(e) => {
        if (inFile) e.preventDefault();
        const id = decodeHash(href);
        const root = e.currentTarget.closest(MESSAGE_ROOT) ?? document;
        const target = [...root.querySelectorAll("[id]")].find((el) => el.id === id);
        if (!id || !target) return;
        e.preventDefault();
        target.scrollIntoView({ block: "center" });
      }}
    >
      <InLink.Provider value>{children}</InLink.Provider>
    </a>
  );
}

const COMPONENTS: Components = {
  a: ({ href, children }) => {
    if (href === PLAIN_HREF) return <PlainText text={String(children)} />;
    if (href?.startsWith(MENTION_HREF_PREFIX)) {
      return (
        <MentionChip
          kind={href.slice(MENTION_HREF_PREFIX.length, MENTION_HREF_PREFIX.length + 1) as "a" | "u"}
          id={href.slice(MENTION_HREF_PREFIX.length + 2)}
        />
      );
    }
    if (href?.startsWith("#")) return <HashLink href={href}>{children}</HashLink>;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className="text-ui-accent-text underline">
        <InLink.Provider value>{children}</InLink.Provider>
      </a>
    );
  },
  img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} />,
};
/** 버튼은 다 온 글의 표에만 단다 — 스트리밍 중에는 덜 온 표를 복사하게 된다 */
const SETTLED: Components = { ...COMPONENTS, table: MarkdownTable };

/**
 * A2UI 카드의 `Text` — 에이전트가 쓴 짧은 글이라 본문의 링크 가운데 `https://` 만 연다. 멘션, 해시 링크, 앱 안의 주소, 다이어그램은 없다:
 * 카드로 다른 에이전트를 부르거나 앱의 화면을 여는 길이 되지 않게(A2UI 스펙 5.5·7장)
 */
const CARD_COMPONENTS: Components = {
  a: ({ href, children }) => {
    if (href === PLAIN_HREF) return <span className="whitespace-pre-wrap">{String(children)}</span>;
    if (!href?.startsWith("https://")) return <span>{children}</span>;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className="text-ui-accent-text underline">
        <InLink.Provider value>{children}</InLink.Provider>
      </a>
    );
  },
  img: ({ src, alt }) => (
    <MarkdownImage src={typeof src === "string" && src.startsWith("https://") ? src : undefined} alt={alt} />
  ),
  table: MarkdownTable,
};

/**
 * 마크다운 한 덩어리 — 메시지 본문과 첨부한 마크다운 파일이 같이 쓴다. Streamdown 으로만 그린다.
 * 링크는 새 탭, 이미지는 불러오지 않고 링크로만, 단일 개행은 줄바꿈.
 * `streaming` 은 태스크 8 버블(미완성 마크다운 보정), 확정 메시지는 static.
 * 화면을 멈출 글은 꾸미지 않고 글자 그대로 둔다(markdownGuard.ts).
 * `caret` 이면 Streamdown 이 마지막 블록 끝에 커서 글자를 붙인다(코드·표가 마지막이면 스스로 끈다) — 한 줄을 더 차지하지 않는다
 */
export const MarkdownView = memo(function MarkdownView({
  markdown,
  streaming = false,
  caret = false,
  card,
}: {
  markdown: string;
  streaming?: boolean;
  caret?: boolean;
  /** A2UI 카드의 글 — 크기와 색은 바깥을 따른다 */
  card?: boolean;
}) {
  const inFile = useContext(InFile);
  const plugins = usePlugins(markdown, streaming, card);
  const risky = useMemo(() => streaming && isRiskyToSplit(markdown), [streaming, markdown]);
  return (
    <Streamdown
      className={cn(
        card ? "break-words" : "text-[15px] leading-normal break-words",
        // 커서는 Streamdown 이 마지막 블록의 ::after 로 그린다 — 색과 깜빡임(모션 허용일 때만)은 styles.css 가 얹는다
        caret && "markdown-caret",
        streaming && "markdown-streaming",
      )}
      mode={streaming ? "streaming" : "static"}
      parseIncompleteMarkdown={!risky}
      parseMarkdownIntoBlocksFn={streaming && !risky ? parseMarkdownIntoBlocks : wholeText}
      {...(caret ? { caret: "block" as const, isAnimating: true } : {})}
      remarkPlugins={REMARK}
      rehypePlugins={inFile || card ? REHYPE_FILE : REHYPE}
      plugins={plugins}
      components={card ? CARD_COMPONENTS : streaming ? COMPONENTS : SETTLED}
      controls={CONTROLS}
      translations={TRANSLATIONS}
      linkSafety={{ enabled: false }}
    >
      {markdown}
    </Streamdown>
  );
});
