import { Progress } from "@develma/ui";
import { resolveNumber, resolveText, type SurfaceComponentOf } from "@dodok/shared";
import { useEffect, useRef } from "react";
import { announce } from "@/ui/announce";
import type { ViewProps } from "../registry";

/** 최대가 1이나 100이면 비율로 보고 백분율로, 아니면 `3/8` 로 */
function valueText(value: number, max: number): string {
  if (max === 1 || max === 100) return `${Math.round((value / max) * 100)}%`;
  return `${value.toLocaleString("ko")}/${max.toLocaleString("ko")}`;
}

/**
 * 진행률. 바뀔 때마다 읽지 않고, 보고 있는 동안 다 차면 한 번만 알린다 — 처음부터 다 찬 카드는 알리지 않는다.
 * 최대가 0이거나 값이 아직 없으면 빈 막대다
 */
export function SurfaceProgress({ c, data }: ViewProps<SurfaceComponentOf<"Progress">>) {
  const label = resolveText(c.label, data).trim() || "진행률";
  const value = resolveNumber(c.value, data);
  const max = resolveNumber(c.max, data);
  const known = value !== undefined && max !== undefined && max > 0;
  const full = known && value >= max;

  const announced = useRef(full);
  useEffect(() => {
    if (!full || announced.current) return;
    announced.current = true;
    announce(`${label} 완료`);
  }, [full, label]);

  return (
    <Progress
      label={<span className="wrap-break-word">{label}</span>}
      value={known ? Math.min(Math.max(value, 0), max) : 0}
      maxValue={known ? max : 1}
      valueLabel={value !== undefined && max !== undefined ? valueText(value, max) : "-"}
      showValue
    />
  );
}
