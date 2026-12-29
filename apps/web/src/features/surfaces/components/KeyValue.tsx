import { DescriptionItem, DescriptionList } from "@develma/ui";
import { type SurfaceComponentOf, toText } from "@dodok/shared";
import type { ViewProps } from "../registry";
import { itemsOf } from "./Checklist";

/** 이름 칸은 가장 긴 이름만큼 넓어진다 — 이보다 길면 휴대폰에서 값의 자리가 없어 위아래로 놓는다 */
const LONG_LABEL = 12;

export function SurfaceKeyValue({ c, data }: ViewProps<SurfaceComponentOf<"KeyValue">>) {
  const items = itemsOf(c.items, data).map(({ label, value }) => ({
    label: toText(label),
    value: toText(value).trim() || "-",
  }));
  if (items.length === 0) return null;
  return (
    <DescriptionList
      size="sm"
      layout={items.some((i) => i.label.length > LONG_LABEL) ? "vertical" : "horizontal"}
    >
      {items.map(({ label, value }, i) => (
        <DescriptionItem key={i} term={label} className="wrap-anywhere">
          {value}
        </DescriptionItem>
      ))}
    </DescriptionList>
  );
}
