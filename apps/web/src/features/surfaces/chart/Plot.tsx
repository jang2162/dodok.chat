import type { ChartView } from "@dodok/shared";
import { type KeyboardEvent, type PointerEvent, useLayoutEffect, useRef, useState } from "react";
import { extentOf, formatterFor, spreadLabels, stack, tickText, ticksOf } from "./scale";

export const seriesColor = (i: number) => `var(--chart-${i + 1})`;

const HEIGHT = 200;
const TOP = 8;
const BOTTOM = 24;
const RIGHT = 8;
const BAR_MAX = 24;
/** 11px 글자의 어림한 폭 — 한글은 전각이다 */
const textWidth = (s: string) => [...s].reduce((w, c) => w + (c.charCodeAt(0) > 0xff ? 11 : 6.5), 0);
const NAME_MAX = 12;
const short = (s: string) => ([...s].length > NAME_MAX ? `${[...s].slice(0, NAME_MAX - 1).join("")}…` : s);

/** 선의 점. 계열마다 모양이 달라 흑백으로도 가린다 */
export function Mark({ series, x, y, r = 4 }: { series: number; x: number; y: number; r?: number }) {
  const look = { fill: seriesColor(series), stroke: "var(--ui-card)", paintOrder: "stroke" as const };
  if (series === 1) return <rect x={x - r} y={y - r} width={2 * r} height={2 * r} {...look} />;
  if (series === 2)
    return <path d={`M${x} ${y - r * 1.3}L${x + r * 1.25} ${y + r}H${x - r * 1.25}Z`} {...look} />;
  if (series === 3) {
    const d = r * 1.4;
    return <path d={`M${x} ${y - d}L${x + d} ${y}L${x} ${y + d}L${x - d} ${y}Z`} {...look} />;
  }
  return <circle cx={x} cy={y} r={r} {...look} />;
}

/** `y0` 쪽은 각지고 `y1` 쪽 끝은 `round` 면 둥글다 */
function barPath(x: number, w: number, y0: number, y1: number, round: boolean): string {
  const r = round ? Math.min(4, w / 2, Math.abs(y1 - y0)) : 0;
  const inward = y1 < y0 ? r : -r;
  return `M${x} ${y0}V${y1 + inward}Q${x} ${y1} ${x + r} ${y1}H${x + w - r}Q${x + w} ${y1} ${x + w} ${y1 + inward}V${y0}Z`;
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/**
 * 세로 막대와 선. 값은 그림 위의 이름 옆에 적히므로(`Chart.tsx`) 여기는 고른 자리만 알린다. 마우스를 올리거나, 누르거나, 옆으로 밀거나,
 * 화살표 키로 고른다. 위아래로 미는 것은 대화의 것이다. 낭독기에는 값을 읽는 `slider` 이고 그림은 읽지 않는다
 */
export function Plot({
  view,
  picked,
  onPick,
}: {
  view: ChartView;
  picked: number | undefined;
  onPick: (index: number | undefined) => void;
}) {
  const [ref, width] = useWidth();
  // 손가락으로 같은 자리를 다시 누르면 고른 것을 푼다. 그 누름이 끝날 때까지 옮긴 것으로 보지 않는다
  const releasing = useRef(false);
  const { points, names, type, target } = view;
  const bars = type === "bar";
  const stacks = bars ? points.map((p) => stack(p.values)) : [];
  const drawn = [
    ...(bars ? stacks.flat().map((s) => s.to) : points.flatMap((p) => p.values)),
    target?.value ?? null,
  ].filter((v) => v !== null);
  const ticks = ticksOf(...extentOf(drawn, bars));
  const [low, high] = [ticks[0]!, ticks.at(-1)!];

  const left = Math.max(...ticks.map((t) => textWidth(tickText(t)))) + 12;
  const inner = Math.max(1, width - left - RIGHT);
  const band = inner / points.length;
  const y = (v: number) => TOP + (HEIGHT - TOP - BOTTOM) * (1 - (v - low) / (high - low));
  const [first, last] = [points[0]?.time, points.at(-1)?.time];
  const x = (i: number) => {
    const time = points[i]?.time;
    // 선은 날짜의 간격대로 놓는다. 점의 모양이 잘리지 않게 양 끝을 조금 비운다
    if (!bars && view.dated && points.length > 1 && time !== undefined)
      return left + 6 + ((inner - 12) * (time - first!)) / (last! - first!);
    return left + band * (i + 0.5);
  };
  const gap = band > 6 ? 3 : band > 3 ? 1 : 0.4;
  const bar = Math.min(BAR_MAX, Math.max(1, band - gap));

  const labels = points.map((p) => short(p.name));
  const labelAt = labels.map((s, i) => {
    const half = textWidth(s) / 2 + 1;
    return Math.min(Math.max(x(i), left - 6 + half), Math.max(width - half, half));
  });
  const shown = spreadLabels(labelAt, Math.max(0, ...labels.map(textWidth)) + 12);

  const nearest = (e: PointerEvent) => {
    const at = e.clientX - e.currentTarget.getBoundingClientRect().left;
    let best = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(x(i) - at) < Math.abs(x(best) - at)) best = i;
    return best;
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const end = points.length - 1;
    const next = {
      ArrowLeft: picked === undefined ? end : Math.max(0, picked - 1),
      ArrowDown: picked === undefined ? end : Math.max(0, picked - 1),
      ArrowRight: picked === undefined ? end : Math.min(end, picked + 1),
      ArrowUp: picked === undefined ? end : Math.min(end, picked + 1),
      Home: 0,
      End: end,
    }[e.key];
    if (next === undefined) {
      // 고른 것이 없으면 Esc 는 바깥(스레드, 창)의 것이다
      if (e.key !== "Escape" || picked === undefined) return;
      e.stopPropagation();
      onPick(undefined);
    } else onPick(next);
    e.preventDefault();
  };

  const now = picked ?? points.length - 1;
  const spoken = points[now];
  const every = points.length <= 12 ? 1 : Math.ceil(points.length / 6);
  return (
    <div ref={ref} className="min-w-0">
      <div
        role="slider"
        tabIndex={0}
        aria-label={`${view.label} 값 보기`}
        aria-valuemin={1}
        aria-valuemax={points.length}
        aria-valuenow={now + 1}
        aria-valuetext={
          spoken &&
          `${spoken.name}, ${names.map((name, i) => `${name} ${formatterFor([spoken.values[i]!])(spoken.values[i]!)}`).join(", ")}`
        }
        className="touch-pan-y rounded-ui-sm outline-none focus-visible:ring-2 focus-visible:ring-ui-focus"
        onPointerDown={(e) => {
          const at = nearest(e);
          releasing.current = e.pointerType !== "mouse" && at === picked;
          onPick(releasing.current ? undefined : at);
        }}
        onPointerMove={(e) => {
          if (!releasing.current) onPick(nearest(e));
        }}
        onPointerLeave={(e) => {
          releasing.current = false;
          if (e.pointerType === "mouse") onPick(undefined);
        }}
        onKeyDown={onKeyDown}
      >
        {width > 0 && (
          <svg aria-hidden width={width} height={HEIGHT} className="block text-[11px]">
            {picked !== undefined && bars && (
              <rect
                x={x(picked) - Math.max(band, 8) / 2}
                y={TOP}
                width={Math.max(band, 8)}
                height={HEIGHT - TOP - BOTTOM}
                fill="var(--ui-hover)"
              />
            )}
            {ticks.map((t) => (
              <g key={t}>
                <path
                  d={`M${left} ${Math.round(y(t)) + 0.5}H${width - RIGHT}`}
                  stroke={t === 0 && low < 0 ? "var(--ui-control)" : "var(--ui-border)"}
                />
                <text
                  x={left - 8}
                  y={y(t) + 4}
                  textAnchor="end"
                  fill="var(--ui-muted)"
                  className="tabular-nums"
                >
                  {tickText(t)}
                </text>
              </g>
            ))}
            {stacks.map((segments, i) =>
              segments.map(({ series, from, to, end }) => {
                const sign = Math.sign(to - from);
                const tall = Math.abs(y(to) - y(from));
                // 맞닿은 조각 사이에 바탕이 보이게. 아주 얇은 조각은 틈이 다 먹는다
                const seam = from !== 0 && tall > 3 ? 1.5 : 0;
                // 0 이 아닌 값은 아무리 작아도 남긴다
                const outer = from === 0 && tall < 2 ? y(0) - sign * 2 : y(to);
                return (
                  <path
                    key={`${i}-${series}`}
                    d={barPath(x(i) - bar / 2, bar, y(from) - sign * seam, outer, end)}
                    fill={seriesColor(series)}
                  />
                );
              }),
            )}
            {target && (
              <path
                d={`M${left} ${y(target.value)}H${width - RIGHT}`}
                stroke="var(--ui-muted)"
                strokeWidth="1.5"
                strokeDasharray="6 4"
              />
            )}
            {picked !== undefined && !bars && (
              <path
                d={`M${Math.round(x(picked)) + 0.5} ${TOP}V${HEIGHT - BOTTOM}`}
                stroke="var(--ui-control)"
              />
            )}
            {!bars &&
              names.map((_, series) => (
                <g key={series}>
                  <path
                    d={linePath(
                      points.map((p, i) => ({ x: x(i), v: p.values[series]! })),
                      y,
                    )}
                    fill="none"
                    stroke={seriesColor(series)}
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                  {points.map((p, i) => {
                    const v = p.values[series]!;
                    // 이웃이 없는 점은 선이 없어 점으로만 보인다
                    const alone =
                      (points[i - 1]?.values[series] ?? null) === null &&
                      (points[i + 1]?.values[series] ?? null) === null;
                    const marked = i === picked || alone || (points.length - 1 - i) % every === 0;
                    return v === null || !marked ? null : (
                      <Mark key={i} series={series} x={x(i)} y={y(v)} r={i === picked ? 5 : 4} />
                    );
                  })}
                </g>
              ))}
            {shown.map((i) => (
              <text
                key={i}
                x={labelAt[i]}
                y={HEIGHT - 6}
                textAnchor="middle"
                fill="var(--ui-muted)"
                data-slot="x-label"
              >
                {labels[i]}
              </text>
            ))}
          </svg>
        )}
      </div>
    </div>
  );
}

/** 값이 없는 자리에서 선을 끊는다 */
function linePath(points: readonly { x: number; v: number | null }[], y: (v: number) => number): string {
  let pen = "M";
  let d = "";
  for (const { x, v } of points) {
    if (v !== null) d += `${pen}${x.toFixed(1)} ${y(v).toFixed(1)}`;
    pen = v === null ? "M" : "L";
  }
  return d;
}
