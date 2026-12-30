import { Card, CardBody, Divider } from "@develma/ui";
import type { SurfaceComponentOf } from "@dodok/shared";
import { cn } from "@/lib/utils";
import type { ViewProps } from "../registry";

type Flex = SurfaceComponentOf<"Column"> | SurfaceComponentOf<"Row">;
const JUSTIFY: Record<NonNullable<Flex["justify"]>, string> = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  spaceBetween: "justify-between",
  spaceAround: "justify-around",
  spaceEvenly: "justify-evenly",
  stretch: "[&>*]:grow",
};
const ALIGN: Record<NonNullable<Flex["align"]>, string> = {
  start: "items-start",
  center: "items-center",
  end: "items-end",
  stretch: "items-stretch",
};

const flex = (c: Flex) => cn(c.justify && JUSTIFY[c.justify], c.align && ALIGN[c.align]);

export function SurfaceColumn({ c, children }: ViewProps<SurfaceComponentOf<"Column">>) {
  return <div className={cn("flex min-w-0 flex-col gap-3", flex(c))}>{children}</div>;
}

/** 좁으면 줄을 바꾼다. 너비를 채우는 부품은 남은 자리를 나눠 갖되 10rem 보다 좁아지지 않는다 */
export function SurfaceRow({ c, node, children }: ViewProps<SurfaceComponentOf<"Row">>) {
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2", flex(c))}>
      {node.children.map((child, i) => {
        if (children[i] === null) return null;
        const name = child.c?.component;
        const inline = name === "Text" || name === "Button" || name === undefined;
        // 세로 구분선은 줄의 높이를 따른다
        if (name === "Divider") return children[i];
        return (
          <div key={child.id} className={cn("max-w-full min-w-0", !inline && "flex-1 basis-40")}>
            {children[i]}
          </div>
        );
      })}
    </div>
  );
}

/** 카드의 테두리는 바깥(`Surface`)에 하나뿐이다 — 안의 묶음은 바탕색으로 가른다 */
export function SurfaceCard({ children, node }: ViewProps<SurfaceComponentOf<"Card">>) {
  if (node.id === "root") return children;
  return (
    <Card variant="filled">
      <CardBody>{children}</CardBody>
    </Card>
  );
}

export function SurfaceDivider({ c }: ViewProps<SurfaceComponentOf<"Divider">>) {
  return <Divider orientation={c.axis ?? "horizontal"} />;
}
