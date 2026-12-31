import { Button } from "@develma/ui";
import { type ChartView, chartView, type SurfaceComponentOf } from "@dodok/shared";
import { ChartColumnIcon, TableIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { Mark, Plot, seriesColor } from "../chart/Plot";
import { formatterFor, stack } from "../chart/scale";
import type { ViewProps } from "../registry";
import { SurfaceTable } from "./Table";

const totalOf = (values: readonly (number | null)[]) => values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
/** 순서가 있는 자리 — 시각은 이름처럼 눕히지 않는다 */
const CLOCK = /^\d{1,2}:\d{2}(:\d{2})?$/;
/** 이보다 줄이 많으면 이름이어도 세운다 */
const LYING_MAX = 12;

function Key({ series, line }: { series: number; line: boolean }) {
  if (!line)
    return (
      <span
        aria-hidden
        className="size-2.5 shrink-0 rounded-xs"
        style={{ background: seriesColor(series) }}
      />
    );
  return (
    <svg aria-hidden width="20" height="12" className="shrink-0">
      <path d="M0 6H20" stroke={seriesColor(series)} strokeWidth="2" />
      <Mark series={series} x={10} y={6} r={3.5} />
    </svg>
  );
}

/** 범례이자 값을 읽는 자리(`values` 가 없으면 이름만). 고른 자리를 옮겨도 줄 수가 바뀌지 않게 좁으면 두 칸씩 놓는다 */
function Legend({
  names,
  values,
  line,
}: {
  names: readonly string[];
  values: readonly string[];
  line: boolean;
}) {
  return (
    <ul role="list" className="grid grid-cols-2 gap-x-4 gap-y-1 sm:flex sm:flex-wrap">
      {names.map((name, i) => (
        <li key={i} className="flex min-w-0 items-center gap-1.5">
          <Key series={i} line={line} />
          <span className="truncate text-ui-muted" title={name}>
            {name}
          </span>
          <b className="font-semibold tabular-nums">{values[i]}</b>
        </li>
      ))}
    </ul>
  );
}

function Standing({ view }: { view: ChartView }) {
  const [at, setAt] = useState<number | undefined>();
  const { points, names, type, target } = view;
  // 줄이 줄었으면 고른 자리가 없을 수 있다
  const picked = at !== undefined && at < points.length ? at : undefined;
  const line = type === "line";
  const row = points[picked ?? (line ? points.length - 1 : -1)];
  const formats = names.map((_, i) => formatterFor(points.map((p) => p.values[i]!)));
  const values = names.map((_, i) => (row ? row.values[i]! : totalOf(points.map((p) => p.values[i]!))));
  const all = formatterFor(points.flatMap((p) => p.values));
  const when = row ? (picked === undefined ? `마지막(${row.name})` : row.name) : "합계";
  const single = names.length === 1;
  return (
    <>
      {/* 낭독기에는 아래 slider 가 같은 값을 읽는다 */}
      <div aria-hidden className="flex flex-col gap-1 text-xs">
        <p className="flex min-h-5 flex-wrap items-center gap-x-2">
          <span className="text-ui-muted">{when}</span>
          {(single || !line) && (
            <b className="font-semibold tabular-nums">
              {single ? formats[0]!(values[0]!) : all(totalOf(values))}
            </b>
          )}
          {target && (
            <span className="ml-auto flex items-center gap-1.5">
              <svg width="20" height="8">
                <path d="M0 4H20" stroke="var(--ui-muted)" strokeWidth="1.5" strokeDasharray="6 4" />
              </svg>
              <span className="text-ui-muted">{target.label}</span>
              <b className="font-semibold tabular-nums">{formatterFor([target.value])(target.value)}</b>
            </span>
          )}
        </p>
        {!single && <Legend names={names} values={values.map((v, i) => formats[i]!(v))} line={line} />}
      </div>
      <Plot view={view} picked={picked} onPick={setAt} />
      {target && (
        <p className="sr-only">
          기준선 {target.label} {formatterFor([target.value])(target.value)}
        </p>
      )}
    </>
  );
}

/** 눕힌 막대 — 이름이 길어도 잘리지 않고 값이 모두 적힌다. 기준선은 세운 막대에만 있다 */
function Lying({ view }: { view: ChartView }) {
  const { points, names } = view;
  const stacks = points.map((p) => stack(p.values));
  const ends = stacks.flat().map((s) => s.to);
  const [low, high] = [Math.min(0, ...ends), Math.max(0, ...ends)];
  const span = high - low || 1;
  const format = formatterFor(points.flatMap((p) => p.values));
  return (
    <>
      {names.length > 1 && (
        <div className="text-xs">
          <Legend
            names={names}
            values={names.map((_, i) => format(totalOf(points.map((p) => p.values[i]!))))}
            line={false}
          />
        </div>
      )}
      <ul role="list" className="flex flex-col gap-2.5 text-sm">
        {points.map((p, i) => (
          <li key={i} className="flex flex-col gap-1">
            <span className="flex items-baseline gap-3">
              <span className="min-w-0 flex-1 wrap-anywhere">{p.name}</span>
              <b className="font-semibold tabular-nums">
                {format(p.values.every((v) => v === null) ? null : totalOf(p.values))}
              </b>
            </span>
            <span aria-hidden className="relative h-3">
              {stacks[i]!.map(({ series, from, to, end }) => (
                <span
                  key={series}
                  className={cn("absolute inset-y-0", end && (to > from ? "rounded-r-sm" : "rounded-l-sm"))}
                  style={{
                    background: seriesColor(series),
                    left: `${((Math.min(from, to) - low) / span) * 100}%`,
                    width: `max(2px, ${(Math.abs(to - from) / span) * 100}% - ${end ? 0 : 2}px)`,
                  }}
                />
              ))}
            </span>
            {names.length > 1 && (
              <span className="sr-only">
                {names.map((name, s) => `${name} ${format(p.values[s]!)}`).join(", ")}
              </span>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

const PARTS = 4;
/** 비율 — 큰 것 넷과 「기타」. 모두는 표에 있다 */
function Share({ view }: { view: ChartView }) {
  const all = view.points.map((p) => ({ name: p.name, value: Math.max(0, p.values[0] ?? 0) }));
  const total = totalOf(all.map((p) => p.value));
  const format = formatterFor(all.map((p) => p.value));
  const sorted = [...all].sort((a, b) => b.value - a.value);
  // 하나만 묶으면 이름을 잃을 뿐이다
  const rest = sorted.length > PARTS + 1 ? sorted.splice(PARTS) : [];
  const parts = [
    ...sorted.map((p, i) => ({ ...p, color: i < PARTS ? seriesColor(i) : "var(--chart-rest)" })),
    ...(rest.length > 0
      ? [
          {
            name: `기타 ${rest.length}개`,
            value: totalOf(rest.map((p) => p.value)),
            color: "var(--chart-rest)",
          },
        ]
      : []),
  ];
  return (
    <>
      <div aria-hidden className="flex h-7 gap-0.5 overflow-hidden rounded-sm bg-ui-sunken">
        {parts.map((p, i) =>
          p.value > 0 ? (
            <span key={i} className="min-w-1" style={{ background: p.color, flex: `${p.value} 0 0` }} />
          ) : null,
        )}
      </div>
      <ul role="list" className="flex flex-col gap-1 text-sm">
        {parts.map((p, i) => (
          <li key={i} className="flex items-baseline gap-2">
            <span aria-hidden className="size-2.5 shrink-0 rounded-xs" style={{ background: p.color }} />
            <span className="min-w-0 flex-1 wrap-anywhere">{p.name}</span>
            <span className="tabular-nums">{format(p.value)}</span>
            <span className="w-14 text-right text-ui-muted tabular-nums">
              {(total > 0 ? (p.value / total) * 100 : 0).toFixed(1)}%
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Drawing({ view }: { view: ChartView }) {
  const { points, type, dated, target } = view;
  if (points.length === 0)
    return (
      <p className="flex h-[200px] items-center justify-center rounded-ui border border-dashed text-sm text-ui-muted">
        아직 내용이 없습니다
      </p>
    );
  if (type === "share") return <Share view={view} />;
  const lying =
    type === "bar" &&
    !dated &&
    !target &&
    points.length <= LYING_MAX &&
    !points.every((p) => CLOCK.test(p.name));
  return lying ? <Lying view={view} /> : <Standing view={view} />;
}

/** 카드의 차트 — 자료가 `Table` 과 같은 모양이라 「표로 보기」 는 같은 것을 표로 그린다 */
export function SurfaceChart(props: ViewProps<SurfaceComponentOf<"Chart">>) {
  const { c, data } = props;
  const [asTable, setAsTable] = useState(false);
  const view = useMemo(() => chartView(c, data), [c, data]);
  const table = useMemo(
    () => ({ id: c.id, component: "Table" as const, label: c.label, columns: c.columns, rows: c.rows }),
    [c],
  );
  return (
    <figure className="flex min-w-0 flex-col gap-2" data-slot="surface-chart">
      {asTable ? (
        <SurfaceTable {...props} c={table} />
      ) : (
        <>
          <figcaption className="text-sm font-semibold wrap-break-word">{view.label}</figcaption>
          <Drawing view={view} />
        </>
      )}
      {(view.points.length > 0 || asTable) && (
        <Button
          size="sm"
          color="neutral"
          buttonStyle="plain"
          sizing="compact"
          className="self-end"
          startIcon={asTable ? <ChartColumnIcon aria-hidden /> : <TableIcon aria-hidden />}
          onClick={() => setAsTable(!asTable)}
        >
          {asTable ? "차트로 보기" : "표로 보기"}
        </Button>
      )}
    </figure>
  );
}
