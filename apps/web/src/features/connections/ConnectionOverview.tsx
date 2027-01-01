import { Badge, type BadgeProps } from "@develma/ui";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon, LaptopIcon, ServerIcon } from "lucide-react";
import { useAdapterStatus } from "@/api/queries";
import { cn } from "@/lib/utils";
import { HOVER_ROW } from "@/ui/selected";
import { useConnections } from "./context";
import { DetailPending } from "./NotFoundDetail";
import { type ConnectionLine, bridgesOf, connectionLines, overviewText } from "./overview";
import { type StateTone, stateChip } from "./tree";
import { updateKey, useUpdates } from "./updates";
import { useConnectionTree } from "./useConnectionTree";

const TONE: Record<StateTone, BadgeProps["color"]> = {
  success: "success",
  warning: "warn",
  muted: "default",
};

/** 모든 연결의 지금 상태. 연결마다의 자세한 상태는 여기 한 곳에만 둔다 — 「운영」 은 한 줄로 줄여 이리로 보낸다 */
export function useConnectionLines() {
  const tree = useConnectionTree();
  const adapter = useAdapterStatus();
  const lines = tree.tree && connectionLines(tree.tree, bridgesOf(adapter.data ?? undefined), tree.setup);
  return { ...tree, lines };
}

/** 좁은 화면은 트리가 첫 화면이라 줄마다의 상태를 따로 보이지 않는다 — 확인할 것이 있을 때만 그 수를 알린다 */
export function AttentionNote() {
  const { lines = [] } = useConnectionLines();
  const names = lines.filter((l) => l.attention).map((l) => `‘${nameOf(l)}’`);
  if (names.length === 0) return null;
  return (
    <p className="px-2 text-sm text-ui-warn-text">
      {overviewText(lines)}: {names.join(", ")}
    </p>
  );
}

const nameOf = ({ node }: ConnectionLine) => (node.kind === "gateway" ? node.name : node.label);

/** 넓은 화면에서 연결을 고르지 않았을 때의 오른쪽 */
export function ConnectionOverview() {
  const { lines, error, refetch } = useConnectionLines();
  const updates = useUpdates().data?.items ?? [];
  const waiting = new Set(updates.map(updateKey));
  if (!lines) return <DetailPending failed={error} retry={refetch} />;
  return (
    <section aria-labelledby="connection-overview" className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h2 id="connection-overview" className="text-xl font-semibold">
          연결 상태
        </h2>
        <p className="text-sm text-ui-muted">
          {lines.length > 0
            ? overviewText(lines)
            : "연결이 없습니다. ‘연결 추가’를 눌러 에이전트를 실행할 Gateway나 러너를 연결하세요."}
        </p>
      </header>
      {lines.length > 0 && (
        <ul className="flex flex-col divide-y overflow-hidden rounded-ui-lg border bg-ui-card">
          {lines.map((line) => (
            <li key={`${line.node.kind}:${line.node.id}`}>
              <Row line={line} updatable={waiting.has(updateKey(line.node))} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Row({ line, updatable }: { line: ConnectionLine; updatable: boolean }) {
  const { node, agents, problems } = line;
  const { focusDetail } = useConnections();
  const gateway = node.kind === "gateway";
  const Icon = gateway ? ServerIcon : LaptopIcon;
  const chip = node.state && stateChip(node.state);
  return (
    <Link
      {...(gateway
        ? { to: "/settings/connection/gateway/$gatewayId" as const, params: { gatewayId: node.id } }
        : { to: "/settings/connection/runner/$runnerId" as const, params: { runnerId: node.id } })}
      onClick={() => {
        focusDetail.current = true;
      }}
      className={cn(
        "flex items-center gap-3 px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:ring-inset",
        HOVER_ROW,
      )}
    >
      <Icon aria-hidden className="size-4 shrink-0 text-ui-muted" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{nameOf(line)}</span>
        <span className="block text-xs text-ui-muted">
          {gateway ? "Gateway" : "러너"} · 에이전트 {agents}
        </span>
      </span>
      <span className="flex flex-wrap items-center justify-end gap-2">
        {updatable && <Badge>업데이트 있음</Badge>}
        {problems.map((problem) => (
          <Badge key={problem} color="warn">
            {problem}
          </Badge>
        ))}
        <Badge color={TONE[chip?.tone ?? "muted"]}>{chip?.label ?? "상태 확인 불가"}</Badge>
      </span>
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-ui-muted" />
    </Link>
  );
}
