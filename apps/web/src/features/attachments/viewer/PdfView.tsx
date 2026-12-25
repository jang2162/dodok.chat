import {
  memo,
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PdfDoc } from "./pdf";

const GAP = 8;
const PADDING = 16;

type Size = { width: number; height: number };
/** 쪽마다의 자리(px). `tops` 는 문서 꼭대기부터 */
type Layout = { width: number; heights: number[]; tops: number[]; total: number };

/** 쪽은 모두 같은 폭이고 높이는 자기 비율이다. 아직 모르는 쪽은 1쪽의 비율로 둔다 */
function layOut(count: number, width: number, sizes: ReadonlyMap<number, Size>): Layout {
  const first = sizes.get(1) ?? { width: 1, height: Math.SQRT2 };
  const heights: number[] = [];
  const tops: number[] = [];
  let top = PADDING;
  for (let n = 1; n <= count; n++) {
    const size = sizes.get(n) ?? first;
    const height = Math.max(1, Math.round((width * size.height) / size.width));
    tops.push(top);
    heights.push(height);
    top += height + GAP;
  }
  return { width, heights, tops, total: top - GAP + PADDING };
}

/** 높이 y 에 있는 쪽(1부터) — 쪽 사이의 틈은 앞쪽의 것이다 */
function pageAt({ tops }: Layout, y: number): number {
  let low = 0;
  let high = tops.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((tops[middle] ?? 0) <= y) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), Math.max(max, 0));

/**
 * PDF 의 쪽들 — 폭에 맞춰 세로로 잇고 화면 근처의 쪽만 그린다. 스크롤은 부모 요소가 한다.
 *
 * 「읽던 자리」는 내린 만큼 화면 아래로 옮겨 가는 선이다: 꼭대기에서는 화면 맨 위, 끝에서는 맨 아래. 그래서 처음은 늘 1쪽이고
 * 끝까지 내리면 마지막 쪽이며(한 화면에 여러 쪽이 들어도), 확대해도 이 선이 같은 쪽의 같은 자리에 남는다
 */
export function PdfView({
  doc,
  zoom,
  onPageChange,
}: {
  doc: PdfDoc;
  /** 1~3 */
  zoom: number;
  onPageChange: (page: number) => void;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(0);
  const [sizes, setSizes] = useState<ReadonlyMap<number, Size>>(() => new Map());
  const [near, setNear] = useState({ from: 1, to: 0 });
  const layout = useMemo(() => layOut(doc.pageCount, Math.round(fit * zoom), sizes), [doc, fit, zoom, sizes]);
  /** 읽던 자리 — 쪽과 그 안의 비율, 그때의 높이와 폭 */
  const reading = useRef({ page: 1, within: 0, y: 0, width: 0 });

  const track = () => {
    const scroller = root.current?.parentElement;
    if (!scroller || layout.width === 0) return;
    const { scrollTop, clientHeight } = scroller;
    const max = layout.total - clientHeight;
    const y = max > 0 ? (clamp(scrollTop, max) / max) * layout.total : 0;
    const page = pageAt(layout, y);
    const within = (y - (layout.tops[page - 1] ?? 0)) / (layout.heights[page - 1] ?? 1);
    reading.current = { page, within, y, width: layout.width };
    onPageChange(page);
    // 위아래로 한 화면씩 미리 그린다
    const from = pageAt(layout, scrollTop - clientHeight);
    const to = pageAt(layout, scrollTop + 2 * clientHeight);
    setNear((old) => (old.from === from && old.to === to ? old : { from, to }));
  };
  const latestTrack = useRef(track);
  latestTrack.current = track;

  useLayoutEffect(() => {
    const scroller = root.current?.parentElement;
    if (!scroller) return;
    const measure = () => setFit(Math.max(1, scroller.clientWidth - 2 * PADDING));
    const onScroll = () => latestTrack.current();
    measure();
    const observer = new ResizeObserver(() => {
      measure();
      latestTrack.current();
    });
    observer.observe(scroller);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", onScroll);
    };
  }, []);

  useLayoutEffect(() => {
    const scroller = root.current?.parentElement;
    const { page, within, y, width } = reading.current;
    if (scroller && width > 0) {
      const now = (layout.tops[page - 1] ?? 0) + within * (layout.heights[page - 1] ?? 0);
      // 옮길 것이 없으면 쓰지 않는다 — 같은 값을 써도 WebKit 은 End·PageDown 의 부드러운 스크롤을 끊는다
      if (width === layout.width) {
        if (Math.abs(now - y) >= 1) scroller.scrollTop += now - y;
      } else {
        scroller.scrollTop = (now / layout.total) * Math.max(0, layout.total - scroller.clientHeight);
        // 좌우는 화면 가운데를 지킨다
        const half = scroller.clientWidth / 2;
        const grown = (layout.width + 2 * PADDING) / (width + 2 * PADDING);
        scroller.scrollLeft = (scroller.scrollLeft + half) * grown - half;
      }
    }
    latestTrack.current();
  }, [layout]);

  const learn = useCallback((n: number, { width, height }: Size) => {
    setSizes((old) => {
      const known = old.get(n);
      if (known?.width === width && known.height === height) return old;
      return new Map(old).set(n, { width, height });
    });
  }, []);

  return (
    <div
      ref={root}
      className="mx-auto flex flex-col"
      style={{ width: layout.width + 2 * PADDING, padding: PADDING, gap: GAP }}
    >
      {layout.heights.map((height, i) => (
        <Slot
          key={i}
          doc={doc}
          n={i + 1}
          width={layout.width}
          height={height}
          near={i + 1 >= near.from && i + 1 <= near.to}
          learn={learn}
        />
      ))}
    </div>
  );
}

type SlotProps = {
  doc: PdfDoc;
  n: number;
  width: number;
  learn: (n: number, size: Size) => void;
};

/** 쪽 하나의 자리 — 그림이 없어도 높이를 지킨다 */
const Slot = memo(function Slot({ near, height, ...page }: SlotProps & { near: boolean; height: number }) {
  return (
    <div data-page={page.n} style={{ height }} className="relative shrink-0 bg-white shadow-sm">
      {near && <PageImage {...page} />}
    </div>
  );
});

/** 캔버스의 메모리는 요소를 떼는 것만으로는 바로 놓이지 않는다(iOS) */
function release(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
  canvas.remove();
}

/** 쪽의 그림 — 폭이 바뀌면 새로 그리고, 다 그릴 때까지 앞 그림을 늘려 둔다 */
function PageImage({ doc, n, width, learn }: SlotProps) {
  const holder = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const leaving = new AbortController();
    const canvas = document.createElement("canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${n}페이지`);
    canvas.className = "absolute inset-0 size-full";
    const replace = (...next: HTMLCanvasElement[]) => {
      holder.current?.querySelectorAll("canvas").forEach(release);
      holder.current?.append(...next);
    };
    const draw = async () => {
      const page = await doc.page(n);
      if (leaving.signal.aborted) return;
      learn(n, page);
      await page.draw(canvas, width, leaving.signal);
      if (leaving.signal.aborted) return release(canvas);
      replace(canvas);
      setFailed(false);
    };
    draw().catch(() => {
      release(canvas);
      if (leaving.signal.aborted) return;
      replace();
      setFailed(true);
    });
    return () => leaving.abort();
  }, [doc, n, width, learn]);

  useEffect(() => {
    const el = holder.current;
    return () => el?.querySelectorAll("canvas").forEach(release);
  }, []);

  return (
    <>
      <div ref={holder} />
      {failed && (
        // 쪽은 늘 흰 종이다 — 어두운 테마의 글자색을 쓰지 않는다
        <p className="absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-neutral-600">
          페이지를 표시하지 못했습니다
        </p>
      )}
    </>
  );
}
